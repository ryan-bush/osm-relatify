from collections import defaultdict
from dataclasses import dataclass, field, replace
from enum import Enum
from itertools import pairwise
from typing import Self

from config import STOP_AREA_SEARCH_AREA
from cython_lib.geoutils import haversine_distance
from models.bounding_box import BoundingBox
from models.download_history import Cell, DownloadHistory
from models.element_id import ElementId, element_id
from models.naptan_stop import NaptanStop, NaptanTagSuggestion
from models.route_master import RouteMaster
from models.stop_area import StopArea
from utils import normalize_name


def _interpolate_coords(
    latLng1: tuple[float, float],
    latLng2: tuple[float, float],
    ratio: float,
) -> tuple[float, float]:
    lat1, lon1 = latLng1
    lat2, lon2 = latLng2
    lat = lat1 + (lat2 - lat1) * ratio
    lon = lon1 + (lon2 - lon1) * ratio
    return lat, lon


def _calculate_length_and_midpoint(latLngs: list[tuple[float, float]]) -> tuple[float, tuple[float, float]]:
    segment_distances = tuple(haversine_distance(latLng1, latLng2) for latLng1, latLng2 in pairwise(latLngs))

    total_distance = sum(segment_distances)
    half_distance = total_distance / 2
    accumulated_distance = 0.0

    for (latLng1, latLng2), segment_distance in zip(pairwise(latLngs), segment_distances, strict=True):
        accumulated_distance += segment_distance

        if accumulated_distance >= half_distance:
            segment_ratio = 1 - (accumulated_distance - half_distance) / segment_distance
            midpoint = _interpolate_coords(latLng1, latLng2, segment_ratio)
            break

    return total_distance, midpoint


@dataclass(kw_only=True, slots=True)
class FetchRelationElement:  # more like FetchRelationWay
    id: ElementId
    member: bool
    oneway: bool
    roundabout: bool
    nodes: list[int]
    latLngs: list[tuple[float, float]]
    connectedTo: list[ElementId]
    turn_in_place_start: bool
    turn_in_place_end: bool
    # "forward" or "backward" when the mapper has said which way buses use the way,
    # relative to its own direction; None to let the route use it either way
    travel: str | None = None
    # the highway tag, which Find route uses to keep to the roads a bus would rather take
    highway: str | None = None

    # automatically calculated
    length: float = None
    midpoint: tuple[float, float] = None

    def __post_init__(self):
        if self.length is None or self.midpoint is None:
            self.length, self.midpoint = _calculate_length_and_midpoint(self.latLngs)


class PublicTransport(str, Enum):
    PLATFORM = 'platform'
    STOP_POSITION = 'stop_position'


@dataclass(frozen=True, kw_only=True, slots=True)
class FetchRelationBusStop:
    id: ElementId
    type: str
    member: bool | None
    latLng: tuple[float, float]
    tags: dict[str, str]
    name: str
    groupName: str
    highway: str | None
    public_transport: PublicTransport
    # what the place is called: the stop's own name, or its stop area's for one without.
    # Kept apart from the tags, which are only ever what OSM holds.
    placeName: str = ''  # noqa: N815

    @property
    def typed_id(self) -> tuple[str, ElementId]:
        return self.type, self.id

    @property
    def nice_id(self) -> str:
        return f'{self.type}/{self.id}'

    @classmethod
    def from_data(cls, data: dict, place=None) -> Self:
        """`place` is the StopAreaPlace the stop takes from its stop area, if any."""
        tags: dict[str, str] = data['tags']

        name = tags.get('name', '').strip() or (place.name if place is not None else '')
        place_name = name
        local_ref = tags.get('local_ref', '').strip()

        ref_parts: dict[str, None] = {}
        for k, v in sorted((k[4:], v) for k, v in tags.items() if k == 'ref' or k[:4] == 'ref:'):
            for part in v.split(';'):
                part = f'{k}{":" if k else ""}{part.strip()}'
                ref_parts[part] = None
        ref = ';'.join(ref_parts)

        # ignore local_ref if it's already part of the name
        if name and local_ref and name.endswith(local_ref):
            local_ref = ''

        # add parentheses to ref if it's not empty
        if ref:
            ref = f'({ref})'

        name = normalize_name(f'{name} {local_ref} {ref}', whitespace=True)
        group_name = normalize_name(name, lower=True, special=True, number=True)
        return cls(
            id=element_id(data['id']),
            type=data['type'],
            member=None,
            latLng=(data['lat'], data['lon']),
            tags=tags,
            name=name,
            groupName=group_name,
            highway=tags.get('highway'),
            public_transport=PublicTransport(_public_transport(tags, place)),
            placeName=place_name,
        )


def _public_transport(tags: dict[str, str], place) -> str:
    # anything else, such as public_transport=pole, says no more than an untagged stop
    if tags.get('public_transport') in PublicTransport._value2member_map_:
        return tags['public_transport']
    if place is not None:
        return place.public_transport
    # a highway=bus_stop mapped before PTv2 is the platform, tagged or not
    return 'platform'


@dataclass(frozen=True, kw_only=True, slots=True)
class FetchRelationBusStopCollection:
    platform: FetchRelationBusStop | None
    stop: FetchRelationBusStop | None
    # The stops sharing a name in one place, which is what a stop_area relation groups:
    # typically the two sides of a road. Only meaningful within one response, as the
    # groups are worked out afresh from whatever has been downloaded.
    groupId: int = -1

    @property
    def best(self) -> FetchRelationBusStop:
        return self.platform or self.stop

    @property
    def atco_codes(self) -> set[str]:
        """The NaPTAN codes the platform and stop position carry, if any."""
        return {
            code.strip()
            for stop in (self.platform, self.stop)
            if stop is not None
            for code in stop.tags.get('naptan:AtcoCode', '').split(';')
            if code.strip()
        }


@dataclass(frozen=True, kw_only=True, slots=True)
class RouteConversion:
    """What it takes to make a route mapped before PTv2 into one."""

    # the tags to change, for the mapper to see as edits of their own
    tags: dict[str, str]
    # every member the relation had, which the return route is later created from
    members: list[dict]
    # whether it looks to run one way only already, so there is no return to create from it
    oneWay: bool = False


@dataclass(frozen=True, kw_only=True, slots=True)
class FetchRelation:
    fetchMerge: bool
    nameOrRef: str
    bounds: BoundingBox
    downloadHistory: DownloadHistory
    downloadTriggers: dict[ElementId, tuple[Cell, ...]]
    tags: dict[str, str]
    # absent until the user picks them, which is the starting state of a new relation
    startWay: FetchRelationElement | None
    stopWay: FetchRelationElement | None
    ways: dict[ElementId, FetchRelationElement]
    busStops: list[FetchRelationBusStopCollection]
    # stops in NaPTAN that are missing from OSM, offered for adding
    naptanStops: list[NaptanStop] = field(default_factory=list)
    # stops in OSM that are missing tags NaPTAN has for them, offered for filling in
    naptanTags: list[NaptanTagSuggestion] = field(default_factory=list)
    # the OSM stops that stand for a NaPTAN stop, as "type,id", with the NaPTAN code
    naptanMatched: dict[str, str] = field(default_factory=dict)
    # stop_area relations the downloaded stops are already in, so none is duplicated.
    # None when the lookup failed, which is not the same as there being none of them.
    stopAreas: list[StopArea] | None = field(default_factory=list)
    # how far apart the stops of one place can be, which the page groups renamed stops by
    stopAreaSearchArea: float = STOP_AREA_SEARCH_AREA
    # which side of the road traffic keeps to where the route runs, for working out which
    # way round it goes; None when it could not be found out
    drivingSide: str | None = None
    # the route_master relations this route is already a member of. None when the lookup
    # failed: "not in one" is what invites linking it into one, and guessing that wrongly
    # would put the route in a second master beside the one it already belongs to.
    routeMasters: list[RouteMaster] | None = field(default_factory=list)
    # route masters that other routes with the same ref belong to, offered to link into.
    # None, again, when they could not be looked up.
    routeMasterCandidates: list[RouteMaster] | None = field(default_factory=list)
    # set when the route is not a PTv2 one yet
    conversion: RouteConversion | None = None


def relation_member_way_ids(relation: dict) -> list[int]:
    """The ways a route relation is made of, in the order the bus drives them."""
    return [
        way['ref']
        for way in relation['members']
        if way['type'] == 'way' and way['role'] in {'', 'forward', 'backward', 'route'}
    ]


def find_start_stop_ways(
    ways: dict[ElementId, FetchRelationElement],
    id_map: dict[int, list[ElementId]],
    relation: dict,
) -> tuple[FetchRelationElement | None, FetchRelationElement | None]:
    member_ids = relation_member_way_ids(relation)

    # a relation being created has no members yet; the user picks both endpoints
    if not member_ids:
        return None, None

    def get_endpoint_id(way_id: int) -> ElementId | None:
        all_way_ids = id_map[way_id]

        if not all_way_ids:
            return None

        if len(all_way_ids) == 1:
            return all_way_ids[0]

        for endpoint_way_id in [all_way_ids[0], all_way_ids[-1]]:
            endpoint_way = ways[endpoint_way_id]

            if sum(1 for connected_way_id in endpoint_way.connectedTo if ways[connected_way_id].member) <= 1:
                return endpoint_way_id

        return all_way_ids[len(all_way_ids) // 2]

    for i in range(len(member_ids)):
        start_way_id = get_endpoint_id(member_ids[i])

        if start_way_id is not None:
            break
    else:
        start_way_id = None

    for i in range(len(member_ids) - 1, -1, -1):
        stop_way_id = get_endpoint_id(member_ids[i])

        if stop_way_id is not None:
            break
    else:
        stop_way_id = None

    if start_way_id is None and stop_way_id is not None:
        start_way_id = stop_way_id
    elif start_way_id is not None and stop_way_id is None:
        stop_way_id = start_way_id
    elif start_way_id is None and stop_way_id is None:
        start_way_id = stop_way_id = next(iter(ways))

    return ways[start_way_id], ways[stop_way_id]


def assign_none_members(
    bus_stop_collections: list[FetchRelationBusStopCollection],
    relation: dict,
) -> list[FetchRelationBusStopCollection]:
    collection_platform_use_counter = defaultdict(int)
    collection_stop_use_counter = defaultdict(int)
    result = []

    for collection in bus_stop_collections:
        if collection.platform is not None:
            collection_platform_use_counter[collection.platform.typed_id] += 1

            if collection_platform_use_counter[collection.platform.typed_id] > 1:
                print(f'🚧 Warning: Platform {collection.platform.id} is used by multiple collections')

        if collection.stop is not None:
            collection_stop_use_counter[collection.stop.typed_id] += 1

        result.append(collection)

    # 1 pass: assign platform as a member for any platform
    for member in relation['members']:
        typed_id = (member['type'], element_id(member['ref']))

        # != 1 because a platform standing for two collections says nothing about which
        # of them the relation calls at; build_bus_stop_collections should never make one
        if collection_platform_use_counter[typed_id] != 1:
            continue

        for i, collection in enumerate(result):
            if collection.platform is not None and collection.platform.typed_id == typed_id:
                result[i] = replace(
                    collection,
                    platform=replace(collection.platform, member=True),
                    stop=replace(collection.stop, member=True) if collection.stop else None,
                )
                break

    # 2 pass: assign stop as a member for stop w/o platform
    # reason: platform and stop may be miss-matched and belong to different collections
    for member in relation['members']:
        typed_id = (member['type'], element_id(member['ref']))

        # collections may share the same stop
        # it's safe to use stop as a member indicator
        # only if it's used by a single collection
        if collection_stop_use_counter[typed_id] != 1:
            continue

        for i, collection in enumerate(result):
            if collection.platform is None and collection.stop is not None and collection.stop.typed_id == typed_id:
                result[i] = replace(collection, stop=replace(collection.stop, member=True))
                break

    return result
