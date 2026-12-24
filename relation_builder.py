import asyncio
from collections import defaultdict
from collections.abc import Collection, Iterable, Sequence
from dataclasses import replace
from datetime import UTC, datetime
from itertools import chain, cycle, islice, zip_longest
from typing import NamedTuple

import xmltodict
from fastapi import HTTPException
from sklearn.neighbors import BallTree
from starlette import status

from bus_stop_creation import NewBusStop, NewStopPosition, build_new_stop_nodes, build_stop_position_way_elements
from config import BUS_COLLECTION_SEARCH_AREA, CHANGESET_ID_PLACEHOLDER, CREATED_BY
from cython_lib.geoutils import haversine_distance, radians_tuple
from models.element_id import ElementId, element_id, split_element_id
from models.fetch_relation import FetchRelationBusStopCollection, FetchRelationElement
from models.final_route import FinalRoute, FinalRouteWay
from models.osm_change import OsmChange
from models.relation_member import RelationMember
from models.stop_plan import StopPlanEntry, StopRole
from placeholder_ids import RelationPlaceholders
from naptan_tags import StopTagAddition, build_tag_addition_elements
from openstreetmap import OpenStreetMap
from overpass import Overpass, QueryParentsResult
from route_masters import (
    RouteMasterChange,
    build_new_route_master,
    build_route_master_modifications,
    check_new_route_master,
)
from stop_areas import (
    StopAreaChange,
    build_new_stop_area_relations,
    build_stop_area_modifications,
    check_new_stop_areas,
)
from stop_moves import StopMove, apply_stop_moves
from tag_editing import apply_tag_changes, normalize_tags
from utils import ensure_list


class SortedBusEntry(NamedTuple):
    bus_stop_collection: FetchRelationBusStopCollection
    sort_index: int
    neighbor_id: ElementId
    distance_from_neighbor: float
    # Whether a bus driving the way forwards has the stop on its kerb side: the right
    # where traffic keeps right, the left where it keeps left. None when it is not known.
    kerb_side_forward: bool | None


def is_right_hand_side(
    lat_lon_start: tuple[float, float],
    lat_lon_end: tuple[float, float],
    lat_lon_test: tuple[float, float],
) -> bool | None:
    if lat_lon_start == lat_lon_test or lat_lon_end == lat_lon_test:
        return None
    v1 = (lat_lon_end[0] - lat_lon_start[0], lat_lon_end[1] - lat_lon_start[1])
    v2 = (lat_lon_test[0] - lat_lon_end[0], lat_lon_test[1] - lat_lon_end[1])
    cross_product_z = v1[0] * v2[1] - v1[1] * v2[0]
    return cross_product_z > 0


def interpolate_latLng(
    lat_lon_start_rad: tuple[float, float],
    lat_lon_stop_rad: tuple[float, float],
    threshold: float,
) -> list[tuple[float, float]]:
    distance = haversine_distance(lat_lon_start_rad, lat_lon_stop_rad, unit_radians=True)
    result_size = int(distance / threshold) + 1
    if result_size == 1:
        return [lat_lon_start_rad]
    delta_lat_rad = (lat_lon_stop_rad[0] - lat_lon_start_rad[0]) / result_size
    delta_lon_rad = (lat_lon_stop_rad[1] - lat_lon_start_rad[1]) / result_size
    return [
        (lat_lon_start_rad[0] + delta_lat_rad * i, lat_lon_start_rad[1] + delta_lon_rad * i)  #
        for i in range(result_size)
    ]


def sort_bus_on_path(
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
    ways: Iterable[FetchRelationElement],
    driving_side: str = 'right',
) -> list[SortedBusEntry]:
    if not bus_stop_collections:
        return []

    interpolate_threshold = 60  # meters
    latLng_rad_idx_way_map: dict[tuple, tuple[int, FetchRelationElement]] = {}
    tree_coordinates_rad = []

    for way in ways:
        way_latLngs_rad = tuple(radians_tuple(latLng) for latLng in way.latLngs)
        for idx, (current_latLng_rad, next_latLng_rad) in enumerate(
            zip_longest(way_latLngs_rad, way_latLngs_rad[1:], fillvalue=way_latLngs_rad[-1])
        ):
            for latLng_rad in interpolate_latLng(current_latLng_rad, next_latLng_rad, interpolate_threshold):
                latLng_rad_idx_way_map[latLng_rad] = (idx, way)
                tree_coordinates_rad.append(latLng_rad)

    tree = BallTree(tree_coordinates_rad, metric='haversine')

    collections_latLng_rad = tuple(radians_tuple(collection.best.latLng) for collection in bus_stop_collections)
    distances, idxs = tree.query(collections_latLng_rad, k=1, return_distance=True, sort_results=False)

    result: list[SortedBusEntry] = []

    for collection, collection_latLng_rad, distance, idx in zip(
        bus_stop_collections, collections_latLng_rad, distances, idxs, strict=False
    ):
        distance = distance[0] * 6_371_000  # earth radius
        idx = idx[0]

        neighbor_latLng_rad = tree_coordinates_rad[idx]
        neighbor_latLngs_idx, neighbor_way = latLng_rad_idx_way_map[neighbor_latLng_rad]

        if neighbor_latLngs_idx > 0:
            right_hand_side = is_right_hand_side(
                radians_tuple(neighbor_way.latLngs[neighbor_latLngs_idx - 1]),
                neighbor_latLng_rad,
                collection_latLng_rad,
            )
        elif neighbor_latLngs_idx + 1 < len(neighbor_way.latLngs):
            right_hand_side = is_right_hand_side(
                neighbor_latLng_rad,
                radians_tuple(neighbor_way.latLngs[neighbor_latLngs_idx + 1]),
                collection_latLng_rad,
            )
        else:
            right_hand_side = None

        if right_hand_side is None:
            kerb_side_forward = None
        elif driving_side == 'left':
            kerb_side_forward = not right_hand_side
        else:
            kerb_side_forward = right_hand_side

        result.append(
            SortedBusEntry(
                bus_stop_collection=collection,
                sort_index=idx,
                neighbor_id=neighbor_way.id,
                distance_from_neighbor=distance,
                kerb_side_forward=kerb_side_forward,
            )
        )

    assert not any(e.sort_index == -1 for e in result)
    return sorted(result, key=lambda x: x.sort_index)  # TODO: sort stop, platform on the same sort_index


def _unsplit_way_ids(way_ids: list[ElementId]) -> list[ElementId]:
    way_ids_parts = tuple(map(split_element_id, way_ids))
    simplify_whitelist: set[int] = set()
    simplify_blacklist: list[int] = []

    # pass 1, create blacklist
    i = 0
    while i < len(way_ids_parts):
        way_id_parts = way_ids_parts[i]

        # skip: not-split way
        if way_id_parts.extra_num is None:
            i += 1
            continue
        assert way_id_parts.max_num is not None

        # skip and blacklist: mid-split way
        if 1 < way_id_parts.extra_num < way_id_parts.max_num:
            simplify_blacklist.append(way_id_parts.id)
            i += 1
            continue

        i_end = i + way_id_parts.max_num - 1

        # skip and blacklist: out-of-bounds way
        if i_end >= len(way_ids):
            simplify_blacklist.append(way_id_parts.id)
            i += 1
            continue

        # skip and blacklist: not every segment of the way, in order. A route that
        # turns around part way along a split way travels some segments twice and
        # others not at all; collapsing that back to the whole way would claim a
        # stretch the bus never drove, and lose one of the two passes.
        step = 1 if way_id_parts.extra_num == 1 else -1
        if not all(
            other_way_id_parts.id == way_id_parts.id
            and other_way_id_parts.extra_num == way_id_parts.extra_num + step * offset
            for offset, other_way_id_parts in enumerate(way_ids_parts[i : i_end + 1])
        ):
            simplify_blacklist.append(way_id_parts.id)
            i += 1
            continue

        # ok to simplify
        simplify_whitelist.add(way_id_parts.id)
        i += way_id_parts.max_num

    simplify_whitelist.difference_update(simplify_blacklist)
    result: list[ElementId] = []

    # pass 2, generate results
    i = 0
    while i < len(way_ids_parts):
        way_id_parts = way_ids_parts[i]

        if way_id_parts.id not in simplify_whitelist:
            way_id = way_ids[i]
            result.append(way_id)
            i += 1
            continue
        assert way_id_parts.max_num is not None

        # simplify
        result.append(element_id(way_id_parts.id))
        i += way_id_parts.max_num

    return result


class _PieceRun(NamedTuple):
    way_id: int
    extra_nums: list[int]
    members: list[RelationMember]


def _piece_runs(members: Sequence[RelationMember]) -> list[_PieceRun | RelationMember]:
    """The route's members, with each stretch it drives along one split way as one run."""
    result: list[_PieceRun | RelationMember] = []
    step: int | None = None

    for member in members:
        parts = split_element_id(member.id) if member.type == 'way' else None

        if parts is None or parts.extra_num is None:
            result.append(member)
            step = None
            continue

        last = result[-1] if result else None
        if isinstance(last, _PieceRun) and last.way_id == parts.id:
            offset = parts.extra_num - last.extra_nums[-1]
            if offset in (1, -1) and step in (None, offset):
                last.extra_nums.append(parts.extra_num)
                last.members.append(member)
                step = offset
                continue

        result.append(_PieceRun(parts.id, [parts.extra_num], [member]))
        step = None

    return result


def _join_pieces(pieces: Sequence[FetchRelationElement], new_id: ElementId) -> FetchRelationElement:
    first, last = pieces[0], pieces[-1]
    nodes = list(first.nodes)
    lat_lngs = list(first.latLngs)
    connected_to: list[ElementId] = []

    for piece in pieces[1:]:
        nodes.extend(piece.nodes[1:])
        lat_lngs.extend(piece.latLngs[1:])
    for piece in pieces:
        connected_to.extend(c for c in piece.connectedTo if c not in connected_to)

    return replace(
        first,
        id=new_id,
        member=any(piece.member for piece in pieces),
        nodes=nodes,
        latLngs=lat_lngs,
        connectedTo=connected_to,
        turn_in_place_end=last.turn_in_place_end,
        length=None,
        midpoint=None,
    )


def merge_split_pieces(route: FinalRoute) -> FinalRoute:
    """
    Split a way only where the route gets on or off it.

    A way is cut into pieces at every junction so the route can turn there. Most of those
    cuts are of no use once the route is known: a route that drives most of a way, leaves
    it for a detour, then comes back, needs the way cut in two, not at each side road.
    Neighbouring pieces the route drives straight through are joined back together here,
    and the pieces are numbered again.
    """
    runs = _piece_runs(route.members)
    run_way_ids = {run.way_id for run in runs if isinstance(run, _PieceRun)}
    if not run_way_ids:
        return route

    pieces: dict[int, dict[int, FetchRelationElement]] = defaultdict(dict)
    max_nums: dict[int, int] = {}
    for way in chain((route_way.way for route_way in route.ways), route.extraWaysToUpdate):
        parts = split_element_id(way.id)
        if parts.id in run_way_ids and parts.extra_num is not None:
            pieces[parts.id][parts.extra_num] = way
            max_nums[parts.id] = parts.max_num

    # a way whose pieces did not all come with the route is left as it is, for the
    # checks made on it later to report
    mergeable = {
        way_id for way_id, way_pieces in pieces.items() if set(way_pieces) == set(range(1, max_nums[way_id] + 1))
    }
    if not mergeable:
        return route

    # where each way must stay cut: after piece n, wherever the route gets on or off
    cuts: dict[int, set[int]] = defaultdict(set)
    for run in runs:
        if not isinstance(run, _PieceRun) or run.way_id not in mergeable:
            continue
        low, high = min(run.extra_nums), max(run.extra_nums)
        if low > 1:
            cuts[run.way_id].add(low - 1)
        if high < max_nums[run.way_id]:
            cuts[run.way_id].add(high)

    # old piece number to the piece it becomes part of, and those new pieces
    new_number: dict[int, dict[int, int]] = {}
    joined: dict[int, list[FetchRelationElement]] = {}
    for way_id in mergeable:
        max_num = max_nums[way_id]
        groups: list[list[int]] = [[]]
        for extra_num in range(1, max_num + 1):
            groups[-1].append(extra_num)
            if extra_num in cuts[way_id] and extra_num < max_num:
                groups.append([])

        new_number[way_id] = {extra_num: i for i, group in enumerate(groups, 1) for extra_num in group}
        joined[way_id] = [
            _join_pieces(
                [pieces[way_id][n] for n in group],
                element_id(way_id) if len(groups) == 1 else element_id(way_id, extra_num=i, max_num=len(groups)),
            )
            for i, group in enumerate(groups, 1)
        ]

    members: list[RelationMember] = []
    used: set[ElementId] = set()
    for run in runs:
        if not isinstance(run, _PieceRun):
            members.append(run)
            continue
        if run.way_id not in mergeable:
            members.extend(run.members)
            continue
        numbers = [new_number[run.way_id][n] for n in run.extra_nums]
        for number in dict.fromkeys(numbers):
            way = joined[run.way_id][number - 1]
            members.append(RelationMember(id=way.id, type='way', role=run.members[0].role))
            used.add(way.id)

    # the ways are only looked up by id from here on, so each new piece needs to be there once
    route_ways = [route_way for route_way in route.ways if split_element_id(route_way.way.id).id not in mergeable]
    route_ways.extend(
        FinalRouteWay(way=way, reversed_latLngs=False) for ways in joined.values() for way in ways if way.id in used
    )
    extra_ways = [way for way in route.extraWaysToUpdate if split_element_id(way.id).id not in mergeable]
    extra_ways.extend(way for ways in joined.values() for way in ways if way.id not in used)

    return replace(route, ways=tuple(route_ways), members=tuple(members), extraWaysToUpdate=tuple(extra_ways))


def get_relation_members(relation: dict) -> list[RelationMember]:
    return [RelationMember(id=element_id(m['ref']), type=m['type'], role=m['role']) for m in relation['members']]


def _route_returns_to_first_stop(route: FinalRoute) -> bool:
    """Whether the ways come back to the stop the route sets off from."""
    if not route.latLngs or not route.busStops:
        return False

    first = route.busStops[0]

    # a stop position sits on the ways, so its coordinates are the route's own
    if first.stop is not None:
        return first.stop.latLng == route.latLngs[-1]

    # a platform sits beside them, so measure instead
    if first.platform is not None:
        return haversine_distance(first.platform.latLng, route.latLngs[-1]) <= BUS_COLLECTION_SEARCH_AREA

    return False


def requested_stop_roles(
    bus_stops: Sequence[FetchRelationBusStopCollection],
    stop_plan: Sequence[StopPlanEntry],
) -> list[StopRole]:
    """The role the mapper set for each of the route's stop visits, matched to the plan by stop and visit number."""
    planned: dict[ElementId, list[StopRole]] = defaultdict(list)
    for entry in stop_plan:
        planned[entry.id].append(entry.role)

    seen: dict[ElementId, int] = defaultdict(int)
    roles: list[StopRole] = []
    for collection in bus_stops:
        stop_id = collection.best.id
        visit = seen[stop_id]
        seen[stop_id] += 1
        roles.append(planned[stop_id][visit] if visit < len(planned[stop_id]) else 'auto')

    return roles


_ROLE_SUFFIXES: dict[StopRole, str] = {'both': '', 'entry_only': '_entry_only', 'exit_only': '_exit_only'}


def _member_role(
    base: str,
    suffix: str,
    requested: StopRole,
    member: RelationMember | None,
    roundtrip: bool,
) -> str:
    # what the mapper set here wins over everything worked out below
    if requested != 'auto':
        return base + _ROLE_SUFFIXES[requested]

    role = base + suffix
    if member is not None and member.role.startswith(role):
        role = member.role
    if roundtrip and role in {base + '_entry_only', base + '_exit_only'}:
        role = base
    return role


def _stop_role(role: str) -> StopRole:
    for stop_role, suffix in _ROLE_SUFFIXES.items():
        if suffix and role.endswith(suffix):
            return stop_role
    return 'both'


def sort_and_upgrade_members(
    route: FinalRoute,
    relation_members: list[RelationMember],
    stop_plan: Sequence[StopPlanEntry] = (),
) -> FinalRoute:
    id_relation_member_map = {member.id: member for member in relation_members}
    requested_roles = requested_stop_roles(route.busStops, stop_plan)

    members: list[RelationMember] = []
    stop_roles: list[StopRole] = []
    first_stop_member: RelationMember | None = None
    first_platform_member: RelationMember | None = None

    for i, collection in enumerate(route.busStops):
        is_first = i == 0
        is_last = i == len(route.busStops) - 1
        suffix = '_entry_only' if is_first else ('_exit_only' if is_last else '')
        stop_role: StopRole = 'both'

        if collection.stop is not None:
            role = _member_role(
                'stop', suffix, requested_roles[i], id_relation_member_map.get(collection.stop.id), route.roundtrip
            )
            stop_member = RelationMember(id=collection.stop.id, type=collection.stop.type, role=role)
            members.append(stop_member)
            stop_role = _stop_role(role)
            if is_first:
                first_stop_member = stop_member

        if collection.platform is not None:
            role = _member_role(
                'platform',
                suffix,
                requested_roles[i],
                id_relation_member_map.get(collection.platform.id),
                route.roundtrip,
            )
            platform_member = RelationMember(id=collection.platform.id, type=collection.platform.type, role=role)
            members.append(platform_member)
            stop_role = _stop_role(role)
            if is_first:
                first_platform_member = platform_member

        stop_roles.append(stop_role)

    # the mapper may have had the route serve its first stop again at the end already
    returns_listed = len(route.busStops) > 1 and route.busStops[-1].best.id == route.busStops[0].best.id

    if route.roundtrip and not returns_listed and _route_returns_to_first_stop(route):
        # a circular route lists its terminus twice: once where the vehicle sets off and
        # once where it comes back. Only repeat it when the ways really do return there;
        # a loop that closes short of the first stop serves that stop once, and repeating
        # it would leave a stop position out of order.
        # order: stop, platform
        if first_stop_member is not None:
            members.append(first_stop_member)
        if first_platform_member is not None:
            members.append(first_platform_member)

    way_ids = [route_way.way.id for route_way in route.ways]
    way_ids = _unsplit_way_ids(way_ids)

    for way_id in way_ids:
        role = ''

        member = id_relation_member_map.get(way_id)
        if member is not None and member.role not in {'route', 'forward', 'backward'}:
            role = member.role

        members.append(RelationMember(id=way_id, type='way', role=role))

    return replace(route, members=tuple(members), busStopRoles=tuple(stop_roles))


def _initialize_osm_change_structure() -> dict:
    return {
        'osmChange': {
            '@version': 0.6,
            '@generator': CREATED_BY,
            # in this order: an element must be created before anything refers to it
            'create': {'node': [], 'way': [], 'relation': []},
            'modify': {'node': [], 'way': [], 'relation': []},
        }
    }


def _set_changeset_placeholder(data: dict, include_changeset_id: bool) -> None:
    if include_changeset_id:
        data['@changeset'] = CHANGESET_ID_PLACEHOLDER
    else:
        data.pop('@changeset', None)


# TODO: support restriction-type relations
def _update_relations_after_split(
    ignore_relation_id: int,
    split_ways: frozenset[int],
    parents: QueryParentsResult,
    native_id_element_ids_map: dict[int, dict[int, ElementId]],
    id_way_map: dict[ElementId, FetchRelationElement],
    element_id_unique_map: dict[ElementId, int],
    unique_native_id_map: dict[int, int],
) -> Collection[dict]:
    result: dict[int, dict] = {}

    # iterate over the split ways
    for way_id in split_ways:
        element_ids = native_id_element_ids_map[way_id]

        # assert unique relations
        assert len(parents.id_relations_map[way_id]) == len({r['@id'] for r in parents.id_relations_map[way_id]})

        # iterate over each related relation
        for relation in parents.id_relations_map[way_id]:
            if relation['@id'] == ignore_relation_id:
                continue

            result[relation['@id']] = relation

            member_index = 0
            while member_index < len(relation['member']):
                member = relation['member'][member_index]

                if not (member['@ref'] == way_id and member['@type'] == 'way'):
                    member_index += 1
                    continue

                way_role = relation['member'][member_index]['@role']

                split_ways_in_order = sorted(element_ids.items(), key=lambda x: x[0])
                first_way_nd = id_way_map[split_ways_in_order[0][1]].nodes[0]
                last_way_nd = id_way_map[split_ways_in_order[-1][1]].nodes[-1]
                is_reversed = False

                if (
                    member_index > 0
                    and (before_entry := relation['member'][member_index - 1])
                    and before_entry['@type'] == 'way'
                ):
                    before_way_id = before_entry['@ref']
                    before_way_id = unique_native_id_map.get(before_way_id, before_way_id)
                    before_way = parents.ways_map.get(before_way_id)
                    if before_way and not before_way.get('nd'):
                        before_way = None
                else:
                    before_way = None

                if (
                    member_index + 1 < len(relation['member'])
                    and (after_entry := relation['member'][member_index + 1])
                    and after_entry['@type'] == 'way'
                ):
                    after_way_id = after_entry['@ref']
                    after_way_id = unique_native_id_map.get(after_way_id, after_way_id)
                    after_way = parents.ways_map.get(after_way_id)
                    if after_way and not after_way.get('nd'):
                        after_way = None
                else:
                    after_way = None

                if first_way_nd != last_way_nd:
                    # reverse is only valid for non-circular ways, e.g. roundabouts

                    if before_way is not None:
                        if any(before_way['nd'][check]['@ref'] == last_way_nd for check in (0, -1)):
                            split_ways_in_order.reverse()
                            first_way_nd, last_way_nd = last_way_nd, first_way_nd
                            is_reversed = True

                    elif after_way is not None:
                        if any(after_way['nd'][check]['@ref'] == first_way_nd for check in (0, -1)):
                            split_ways_in_order.reverse()
                            first_way_nd, last_way_nd = last_way_nd, first_way_nd
                            is_reversed = True

                # remove the original way from the relation member list
                relation['member'].pop(member_index)

                # replace the original way in the relation member list with the split ways
                safe_to_insert = before_way is None
                insert_count = 0

                for _, element_id in islice(cycle(split_ways_in_order), len(split_ways_in_order) * 2):
                    element = id_way_map[element_id]

                    if not is_reversed:
                        first_element_nd, last_element_nd = element.nodes[0], element.nodes[-1]
                    else:
                        first_element_nd, last_element_nd = element.nodes[-1], element.nodes[0]

                    if not safe_to_insert:
                        assert before_way is not None
                        safe_to_insert = any(before_way['nd'][check]['@ref'] == first_element_nd for check in (0, -1))

                    if not safe_to_insert:
                        continue

                    relation['member'].insert(
                        member_index,
                        {
                            '@type': 'way',
                            '@ref': element_id_unique_map.get(element_id, element_id),
                            '@role': way_role,
                        },
                    )

                    member_index += 1
                    insert_count += 1

                    # stop inserting if exhausted the split ways
                    if insert_count == len(split_ways_in_order):
                        break

                    # stop inserting if the next way is the after way
                    if (after_way is not None) and any(
                        after_way['nd'][check]['@ref'] == last_element_nd for check in (0, -1)
                    ):
                        break

                # fallback to dummy insert if none were inserted
                if insert_count == 0:
                    print(f'🚧 Warning: Could not insert split ways into relation {relation["@id"]} (way {way_id})')
                    for _, element_id in split_ways_in_order:
                        relation['member'].insert(
                            member_index,
                            {
                                '@type': 'way',
                                '@ref': element_id_unique_map.get(element_id, element_id),
                                '@role': way_role,
                            },
                        )

                        member_index += 1
                        insert_count += 1

    return result.values()


# kept as a name of its own, RelationPlaceholders being where the numbering now lives
NEW_RELATION_PLACEHOLDER_ID = RelationPlaceholders.ROUTE


async def build_route_master_only_change(
    change: RouteMasterChange,
    include_changeset_id: bool,
    osm: OpenStreetMap,
) -> str:
    """
    A changeset that edits a route master's own tags and nothing else.

    What the master holds is not in question here: this is the tags of one relation, asked
    for from the list of a line's variants rather than from inside one of them.
    """
    result = _initialize_osm_change_structure()

    for relation_data in await build_route_master_modifications(change, (), None, osm):
        _set_changeset_placeholder(relation_data, include_changeset_id)
        result['osmChange']['modify']['relation'].append(relation_data)

    return xmltodict.unparse(result, pretty=not include_changeset_id)


async def build_osm_change(
    relation_id: int | None,
    route: FinalRoute,
    include_changeset_id: bool,
    overpass: Overpass,
    osm: OpenStreetMap,
    tags_original: dict[str, str] | None = None,
    tags_edited: dict[str, str] | None = None,
    new_stops: Sequence[NewBusStop] = (),
    new_stop_positions: Sequence[NewStopPosition] = (),
    tag_additions: Sequence[StopTagAddition] = (),
    stop_moves: Sequence[StopMove] = (),
    stop_areas: Sequence[StopAreaChange] = (),
    route_master: RouteMasterChange | None = None,
    route_master_detach: Sequence[int] = (),
) -> OsmChange:
    route = merge_split_pieces(route)

    split_ways_mutable: set[int] = set()
    native_id_element_ids_map: dict[int, dict[int, ElementId]] = defaultdict(dict)
    element_id_unique_map: dict[ElementId, int] = {}
    unique_native_id_map: dict[int, int] = {}
    next_unique_id: int = -1

    # iterate over route members and check if they are split
    for obj in chain(route.members, route.extraWaysToUpdate):
        element_id = obj.id
        element_id_parts = split_element_id(element_id)
        if element_id_parts.extra_num is None:
            continue

        split_ways_mutable.add(element_id_parts.id)
        native_id_element_ids_map[element_id_parts.id][element_id_parts.extra_num] = element_id

        if element_id in element_id_unique_map:
            continue
        if element_id_parts.extra_num == 1:
            element_id_unique_map[element_id] = element_id_parts.id
        else:
            element_id_unique_map[element_id] = next_unique_id
            unique_native_id_map[next_unique_id] = element_id_parts.id
            next_unique_id -= 1

    for group in native_id_element_ids_map.values():
        if (1 not in group) or len(group) != split_element_id(group[1]).max_num:
            raise AssertionError(f'Split ways are not complete: {", ".join(f"{k}={v}" for k, v in group.items())}')

    split_ways = frozenset(split_ways_mutable)
    relation_task = None
    if relation_id is not None:
        relation_task = asyncio.create_task(osm.get_relation(relation_id, json=False))

    result = _initialize_osm_change_structure()

    # route is a protected tag, so the edited copy cannot disagree with the loaded one
    route_type = (tags_edited or route.tags).get('route')

    new_nodes = build_new_stop_nodes(new_stops, new_stop_positions, route_type, route.members)

    for node in new_nodes:
        _set_changeset_placeholder(node, include_changeset_id)
        result['osmChange']['create']['node'].append(node)

    # a stop area may group stops this very changeset is creating
    created_node_ids = {node['@id'] for node in new_nodes}

    # every relation this changeset creates is numbered from here, so no two of them can
    # be given the same placeholder and refer to each other's members by mistake
    placeholders = RelationPlaceholders()

    # asked of OSM rather than of the download, which may have come from an instance that
    # does not know about a stop area, or a route master, created since it last caught up
    await check_new_stop_areas(stop_areas, osm)
    await check_new_route_master(route_master, relation_id, osm)

    new_stop_area_plans = build_new_stop_area_relations(stop_areas, created_node_ids, placeholders)

    for plan in new_stop_area_plans:
        _set_changeset_placeholder(plan.element, include_changeset_id)
        result['osmChange']['create']['relation'].append(plan.element)

    for relation_data in await build_stop_area_modifications(stop_areas, created_node_ids, osm):
        _set_changeset_placeholder(relation_data, include_changeset_id)
        result['osmChange']['modify']['relation'].append(relation_data)

    # A route being created is referred to by its placeholder, by the master that holds it
    # and by any master it is added to, exactly as the route relation itself is written.
    route_ref = relation_id if relation_id is not None else RelationPlaceholders.ROUTE

    # taken now so the master keeps its place in the numbering, though it is only written
    # at the end, after the route it refers to
    new_master = build_new_route_master(route_master, tags_edited or route.tags, route_ref, placeholders)

    for relation_data in await build_route_master_modifications(route_master, route_master_detach, route_ref, osm):
        _set_changeset_placeholder(relation_data, include_changeset_id)
        result['osmChange']['modify']['relation'].append(relation_data)

    # a split way is already rewritten below, and cannot be modified twice
    if any(addition.type == 'way' and addition.id in split_ways for addition in tag_additions):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, 'NaPTAN tags cannot be added to a way the route splits')

    for way_data in await build_stop_position_way_elements(new_stop_positions, split_ways, osm):
        _set_changeset_placeholder(way_data, include_changeset_id)
        result['osmChange']['modify']['way'].append(way_data)

    # a stop can be given tags and moved at once, which is one change to one element
    stop_elements = await build_tag_addition_elements(tag_additions, osm)
    for element_type, element in await apply_stop_moves(stop_moves, stop_elements, osm):
        element.pop('@timestamp', None)
        element.pop('@user', None)
        element.pop('@uid', None)
        _set_changeset_placeholder(element, include_changeset_id)
        result['osmChange']['modify'][element_type].append(element)

    if split_ways:
        parents_task = asyncio.create_task(overpass.query_parents(split_ways))
        ways_task = asyncio.create_task(osm.get_ways(map(str, split_ways), json=False))
        ways = await ways_task

        id_way_map = dict(
            chain(
                ((route_way.way.id, route_way.way) for route_way in route.ways),
                ((way.id, way) for way in route.extraWaysToUpdate),
            )
        )

        # process fetched ways (split ways)
        for way_data in ways:
            way_id = int(way_data['@id'])
            way_data.pop('@timestamp', None)
            way_data.pop('@user', None)
            way_data.pop('@uid', None)
            _set_changeset_placeholder(way_data, include_changeset_id)

            # Split conflict check: the pieces join end to start, so put back together they
            # must be the way as it is now. Comparing only the ends is not enough, as a way
            # that passes through one of its own nodes twice is split there too, and its
            # first piece can then end where the whole way does.
            pieces = native_id_element_ids_map[way_id]
            loaded_nodes = list(id_way_map[pieces[1]].nodes)
            for extra_num in range(2, len(pieces) + 1):
                loaded_nodes.extend(id_way_map[pieces[extra_num]].nodes[1:])

            if [int(nd['@ref']) for nd in ensure_list(way_data.get('nd') or [])] != loaded_nodes:
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    f'Conflict: Way {way_id} was modified. Go back and click the relation reload button.',
                )

            # perform splits
            for extra_num, element_id in pieces.items():
                element_way = id_way_map[element_id]

                new_data = way_data.copy()
                new_data['nd'] = [{'@ref': node_id} for node_id in element_way.nodes]

                if extra_num == 1:
                    action = 'modify'
                else:
                    action = 'create'
                    new_data['@id'] = element_id_unique_map[element_id]
                    new_data.pop('@version', None)

                result['osmChange'][action]['way'].append(new_data)

        parents: QueryParentsResult = await parents_task

        # update relations
        parent_relations = _update_relations_after_split(
            ignore_relation_id=relation_id,
            split_ways=split_ways,
            parents=parents,
            native_id_element_ids_map=native_id_element_ids_map,
            id_way_map=id_way_map,
            element_id_unique_map=element_id_unique_map,
            unique_native_id_map=unique_native_id_map,
        )

        for parent_relation in parent_relations:
            # strip unnecessary data
            parent_relation.pop('@timestamp', None)
            parent_relation.pop('@user', None)
            parent_relation.pop('@uid', None)

            # update relation data
            _set_changeset_placeholder(parent_relation, include_changeset_id)

            result['osmChange']['modify']['relation'].append(parent_relation)

    relation_as_fetched: dict | None = None

    if relation_task is not None:
        relation_data = await relation_task
        relation_action = 'modify'

        # what the relation looked like before any of this, to spot a no-op below
        relation_as_fetched = {
            'tag': _relation_tags(relation_data),
            'member': _member_signature(relation_data.get('member')),
        }

        # strip unnecessary data
        relation_data.pop('@timestamp', None)
        relation_data.pop('@user', None)
        relation_data.pop('@uid', None)

        # merge the user's tag edits onto the freshly fetched relation
        if tags_original is not None and tags_edited is not None:
            apply_tag_changes(relation_data, tags_original, tags_edited)
    else:
        # nothing on the server to merge with, so the edited tags are the whole relation
        relation_data = {
            '@id': RelationPlaceholders.ROUTE,
            'tag': [{'@k': k, '@v': v} for k, v in normalize_tags(tags_edited or {}).items()],
        }
        relation_action = 'create'

    _set_changeset_placeholder(relation_data, include_changeset_id)

    relation_data['member'] = [
        {'@type': member.type, '@ref': element_id_unique_map.get(member.id, member.id), '@role': member.role}
        for member in route.members
    ]

    # A changeset that only touches stops would otherwise carry the route relation along
    # unchanged, giving it a new version that says nothing. Only what really changed is
    # uploaded; a relation being created is always sent, as there is nothing to compare.
    unchanged = relation_as_fetched is not None and (
        relation_as_fetched['tag'] == _relation_tags(relation_data)
        and relation_as_fetched['member'] == _member_signature(relation_data['member'])
    )

    if not unchanged:
        # Decided after the no-op check, or every upload would count as a change. The
        # date says when the route was last checked, so it replaces any older one.
        _set_check_date(relation_data)
        result['osmChange'][relation_action]['relation'].append(relation_data)

    # Last, because the API resolves placeholders strictly in document order: a master
    # written before the route it holds refers to an id that does not exist yet, and the
    # upload is rejected rather than reordered.
    if new_master is not None:
        _set_changeset_placeholder(new_master, include_changeset_id)
        result['osmChange']['create']['relation'].append(new_master)

    return OsmChange(
        xml=xmltodict.unparse(result, pretty=not include_changeset_id),
        new_stop_areas=tuple(new_stop_area_plans),
    )


def _relation_tags(relation_data: dict) -> dict[str, str]:
    return {tag['@k']: tag['@v'] for tag in ensure_list(relation_data.get('tag') or [])}


def _set_check_date(relation_data: dict) -> None:
    tags = _relation_tags(relation_data)
    tags['check_date'] = datetime.now(UTC).date().isoformat()
    relation_data['tag'] = [{'@k': k, '@v': v} for k, v in tags.items()]


def _member_signature(members) -> list[tuple[str, str, str]]:
    """Members as plain values, so a ref fetched as text matches one built as a number."""
    return [
        (member['@type'], str(member['@ref']), member.get('@role') or '')
        for member in ensure_list(members or [])
    ]
