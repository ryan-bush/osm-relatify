"""merge_split_pieces(): a way is only split where the route gets on or off it."""

import asyncio

import xmltodict

from models.element_id import element_id
from models.fetch_relation import FetchRelationElement
from models.final_route import FinalRoute, FinalRouteWay
from models.relation_member import RelationMember
from overpass import QueryParentsResult
from relation_builder import build_osm_change, merge_split_pieces

WAY_ID = 116111922
SIDE_ROAD = 523926370


def piece(way_id: int, extra_num: int | None, max_num: int | None, nodes: list[int]) -> FetchRelationElement:
    return FetchRelationElement(
        id=element_id(way_id, extra_num=extra_num, max_num=max_num),
        member=True,
        oneway=False,
        roundabout=False,
        nodes=nodes,
        latLngs=[(51.0 + node / 1000, 0.0) for node in nodes],
        connectedTo=[],
        turn_in_place_start=False,
        turn_in_place_end=False,
    )


def route(ways: list[FetchRelationElement], extra: list[FetchRelationElement] = ()) -> FinalRoute:
    return FinalRoute(
        ways=tuple(FinalRouteWay(way=way, reversed_latLngs=False) for way in ways),
        latLngs=(),
        busStops=(),
        tags={'type': 'route', 'route': 'bus'},
        extraWaysToUpdate=tuple(extra),
        members=tuple(RelationMember(id=way.id, type='way', role='') for way in ways),
        warnings=(),
    )


def main_road(max_num: int = 6) -> dict[int, FetchRelationElement]:
    # cut at every junction: pieces 1-2-3-4-5-6, each two nodes apart
    return {n: piece(WAY_ID, n, max_num, [n * 10, n * 10 + 5, n * 10 + 10]) for n in range(1, max_num + 1)}


def test_detour_off_and_back_on_cuts_the_way_once():
    road = main_road()
    side = piece(SIDE_ROAD, None, None, [40, 99])
    side_back = piece(SIDE_ROAD, None, None, [99, 40])
    # along 1-3, up the side road at node 40 and back, then on along 4-6
    ways = [road[1], road[2], road[3], side, side_back, road[4], road[5], road[6]]

    merged = merge_split_pieces(route(ways))

    assert [m.id for m in merged.members] == [
        f'{WAY_ID}_1_2',
        str(SIDE_ROAD),
        str(SIDE_ROAD),
        f'{WAY_ID}_2_2',
    ]
    by_id = {w.way.id: w.way for w in merged.ways}
    assert by_id[f'{WAY_ID}_1_2'].nodes == [10, 15, 20, 25, 30, 35, 40]
    assert by_id[f'{WAY_ID}_2_2'].nodes == [40, 45, 50, 55, 60, 65, 70]
    assert merged.extraWaysToUpdate == ()


def test_pieces_off_the_route_are_joined_too():
    road = main_road()
    # gets on at the start of piece 3 and drives to the end
    merged = merge_split_pieces(route([road[3], road[4], road[5], road[6]], extra=[road[1], road[2]]))

    assert [m.id for m in merged.members] == [f'{WAY_ID}_2_2']
    assert [w.id for w in merged.extraWaysToUpdate] == [f'{WAY_ID}_1_2']
    assert merged.extraWaysToUpdate[0].nodes == [10, 15, 20, 25, 30]


def test_driven_backwards():
    road = main_road()
    merged = merge_split_pieces(route([road[4], road[3], road[2], road[1]], extra=[road[5], road[6]]))

    assert [m.id for m in merged.members] == [f'{WAY_ID}_1_2']
    assert [w.id for w in merged.extraWaysToUpdate] == [f'{WAY_ID}_2_2']


def test_turning_back_part_way_keeps_both_passes():
    road = main_road(4)
    # along 1-2, turns round at the end of 2 and comes back down 2-1
    merged = merge_split_pieces(route([road[1], road[2], road[2], road[1]], extra=[road[3], road[4]]))

    assert [m.id for m in merged.members] == [f'{WAY_ID}_1_2', f'{WAY_ID}_1_2']
    assert [w.id for w in merged.extraWaysToUpdate] == [f'{WAY_ID}_2_2']


def test_cut_where_another_pass_gets_on():
    road = main_road(4)
    side = piece(SIDE_ROAD, None, None, [30, 99])
    # 1-4 in full, then later back onto the way at node 30 for piece 3 only
    merged = merge_split_pieces(route([road[1], road[2], road[3], road[4], side, road[3]]))

    assert [m.id for m in merged.members] == [
        f'{WAY_ID}_1_3',
        f'{WAY_ID}_2_3',
        f'{WAY_ID}_3_3',
        str(SIDE_ROAD),
        f'{WAY_ID}_2_3',
    ]


def test_route_without_split_ways_is_unchanged():
    side = piece(SIDE_ROAD, None, None, [40, 99])
    original = route([side])

    assert merge_split_pieces(original) is original


def test_osm_change_creates_one_new_way_for_a_detour():
    road = main_road()
    side = piece(SIDE_ROAD, None, None, [40, 99])
    side_back = piece(SIDE_ROAD, None, None, [99, 40])
    whole = [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70]

    class FakeOpenStreetMap:
        async def get_ways(self, way_ids, *, json: bool = True) -> list[dict]:
            assert list(way_ids) == [str(WAY_ID)]
            nds = ''.join(f'<nd ref="{n}"/>' for n in whole)
            xml = f'<osm><way id="{WAY_ID}" version="20" changeset="1">{nds}<tag k="highway" v="primary"/></way></osm>'
            return [xmltodict.parse(xml, force_list=('nd',))['osm']['way']]

    class FakeOverpass:
        async def query_parents(self, way_ids) -> QueryParentsResult:
            return QueryParentsResult(id_relations_map={WAY_ID: []}, ways_map={})

    osm_change = asyncio.run(
        build_osm_change(
            None,
            route([road[1], road[2], road[3], side, side_back, road[4], road[5], road[6]]),
            include_changeset_id=False,
            overpass=FakeOverpass(),
            osm=FakeOpenStreetMap(),
            tags_edited={'type': 'route', 'route': 'bus'},
        )
    )
    change = xmltodict.parse(osm_change.xml, force_list=('way', 'nd', 'member'))['osmChange']

    modified = change['modify']['way']
    created = change['create']['way']
    assert [[int(nd['@ref']) for nd in way['nd']] for way in modified] == [[10, 15, 20, 25, 30, 35, 40]]
    assert [[int(nd['@ref']) for nd in way['nd']] for way in created] == [[40, 45, 50, 55, 60, 65, 70]]
