import asyncio
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace

import pytest

from cython_lib import route as route_module
from cython_lib.route import build_graph, calc_bus_route, follow_stop_plan, route_stop_visits
from models.element_id import ElementId
from models.fetch_relation import FetchRelationBusStop, FetchRelationBusStopCollection
from models.final_route import FinalRoute
from models.relation_member import RelationMember
from models.stop_plan import StopPlanEntry
from relation_builder import SortedBusEntry, sort_and_upgrade_members
from route_warnings import _check_for_bus_stop_not_reached
from tests.test_route_search import _assert_continuous, _junction_loops, _oneway_network


def _collection(stop_id, lat_lng=(51.0, 0.0)):
    platform = FetchRelationBusStop(
        id=ElementId(stop_id),
        type='node',
        member=True,
        latLng=lat_lng,
        tags={'name': f'Stop {stop_id}', 'highway': 'bus_stop', 'public_transport': 'platform'},
        name=f'Stop {stop_id}',
        groupName=f'stop {stop_id}',
        highway='bus_stop',
        public_transport='platform',
    )
    return FetchRelationBusStopCollection(platform=platform, stop=None)


# the loop a-b-c serves B, the loop d-e serves E; both leave the junction and come back to it
STOP_B = _collection('B', (51.0005, 0.00105))
STOP_E = _collection('E', (50.9994, -0.0007))
STOP_IN = _collection('I', (50.9995, 0.00005))


def _bus_map(*placements):
    return {
        ElementId(way_id): [
            SortedBusEntry(
                bus_stop_collection=collection,
                sort_index=0,
                neighbor_id=ElementId(way_id),
                distance_from_neighbor=5,
                kerb_side_forward=None,
            )
        ]
        for way_id, collection in placements
    }


def _path(way_ids):
    return tuple(route_module.GraphKey(ElementId(way_id), route_module.BOOL_START) for way_id in way_ids)


def _follow(way_ids, plan, bus_map):
    ways = _junction_loops()
    best_path = route_module.BestPath.zero()._replace(path=_path(way_ids))

    result = follow_stop_plan(best_path, build_graph(ways), ways, bus_map, [ElementId(p) for p in plan])

    _assert_continuous(result.path, ways)
    return [str(key.way_id) for key in result.path]


def test_a_loop_is_driven_on_the_pass_that_serves_the_stops_in_the_mapper_order():
    """Through Worton, the lane to Marston can be served on the way in or on the way out."""
    bus_map = _bus_map(('b', STOP_B), ('e', STOP_E))

    assert _follow(['in', 'a', 'b', 'c', 'd', 'e', 'out'], ['E', 'B'], bus_map) == [
        'in',
        'd',
        'e',
        'a',
        'b',
        'c',
        'out',
    ]


def test_a_route_already_in_the_mapper_order_is_left_alone():
    bus_map = _bus_map(('b', STOP_B), ('e', STOP_E))

    assert _follow(['in', 'a', 'b', 'c', 'd', 'e', 'out'], ['B', 'E'], bus_map) == [
        'in',
        'a',
        'b',
        'c',
        'd',
        'e',
        'out',
    ]


def test_an_order_the_ways_cannot_drive_keeps_the_route():
    # I is on the way in, so nothing can be moved in front of it
    bus_map = _bus_map(('in', STOP_IN), ('b', STOP_B))

    assert _follow(['in', 'a', 'b', 'c', 'out'], ['B', 'I'], bus_map) == ['in', 'a', 'b', 'c', 'out']


def test_a_stop_served_on_every_lap_is_listed_once_unless_the_mapper_asks_for_more():
    bus_map = _bus_map(('b', STOP_B))
    path = _path(['in', 'a', 'b', 'c', 'a', 'b', 'c', 'out'])

    assert route_stop_visits(path, bus_map, {}) == [ElementId('B')]
    assert route_stop_visits(path, bus_map, {ElementId('B'): 2}) == [ElementId('B'), ElementId('B')]
    # never more often than the route goes past it
    assert route_stop_visits(path, bus_map, {ElementId('B'): 3}) == [ElementId('B'), ElementId('B')]


def _route(stops, tags=None):
    return FinalRoute(ways=(), latLngs=(), busStops=tuple(stops), tags=tags or {})


def _roles(route):
    return [member.role for member in route.members]


def test_ends_are_entry_and_exit_only_unless_the_mapper_says_otherwise():
    stops = [_collection('1'), _collection('2'), _collection('3')]

    automatic = sort_and_upgrade_members(_route(stops), [])
    assert _roles(automatic) == ['platform_entry_only', 'platform', 'platform_exit_only']
    assert automatic.busStopRoles == ('entry_only', 'both', 'exit_only')

    plan = [
        StopPlanEntry(id=ElementId('1'), role='both'),
        StopPlanEntry(id=ElementId('2'), role='exit_only'),
        StopPlanEntry(id=ElementId('3')),
    ]
    arranged = sort_and_upgrade_members(_route(stops), [], plan)
    assert _roles(arranged) == ['platform', 'platform_exit_only', 'platform_exit_only']
    assert arranged.busStopRoles == ('both', 'exit_only', 'exit_only')


def test_a_role_already_in_the_relation_is_kept_and_shown():
    stops = [_collection('1'), _collection('2'), _collection('3')]
    relation_members = [RelationMember(id=ElementId('2'), type='node', role='platform_entry_only')]

    route = sort_and_upgrade_members(_route(stops), relation_members)

    assert route.busStopRoles == ('entry_only', 'entry_only', 'exit_only')


def test_each_visit_to_a_stop_served_twice_has_its_own_role():
    stops = [_collection('1'), _collection('2'), _collection('1')]
    plan = [
        StopPlanEntry(id=ElementId('1'), role='entry_only'),
        StopPlanEntry(id=ElementId('2')),
        StopPlanEntry(id=ElementId('1'), role='exit_only'),
    ]

    route = sort_and_upgrade_members(_route(stops), [], plan)

    assert _roles(route) == ['platform_entry_only', 'platform', 'platform_exit_only']


def test_a_roundtrip_serving_its_terminus_again_does_not_list_it_a_third_time():
    stops = [_collection('1'), _collection('2'), _collection('1')]
    route = FinalRoute(ways=(), latLngs=((51.0, 0.0),), busStops=tuple(stops), tags={'roundtrip': 'yes'})

    route = sort_and_upgrade_members(route, [])

    assert [str(member.id) for member in route.members] == ['1', '2', '1']


def test_a_stop_served_twice_does_not_hide_one_never_reached():
    collections = [_collection('1'), _collection('2'), _collection('3')]
    route = _route([collections[0], collections[1], collections[0]])

    warning = _check_for_bus_stop_not_reached(route, collections)

    assert warning is not None
    assert warning.extra == (ElementId('3'),)


def test_the_route_follows_the_mapper_order_end_to_end():
    ways = _junction_loops()

    def run(stop_plan):
        async def calculate():
            with ProcessPoolExecutor(2) as executor:
                return await calc_bus_route(
                    ways,
                    ElementId('in'),
                    ElementId('out'),
                    [STOP_B, STOP_E],
                    {'type': 'route', 'route': 'bus'},
                    executor,
                    n_processes=2,
                    stop_plan=stop_plan,
                )

        route = asyncio.run(calculate())
        return [str(collection.best.id) for collection in route.busStops]

    automatic = run(())
    reversed_plan = [StopPlanEntry(id=ElementId(stop_id)) for stop_id in reversed(automatic)]

    assert sorted(automatic) == ['B', 'E']
    assert run(reversed_plan) == automatic[::-1]


def _town_centre():
    """Stewarton: the block between The Cross (x), Rig Street and Avenue Street (j) is driven
    once in the middle of the route, and the route ends part way round it."""
    coords = {
        'x': (51.0000, 0.0000),
        'j': (51.0020, 0.0010),
        's': (51.0010, 0.0020),
        'w': (51.0000, -0.0020),
        'e': (50.9980, 0.0010),
        'n': (51.0040, 0.0020),
    }
    way_nodes = {
        'west_out': ['x', 'w'],
        'west_back': ['w', 'x'],
        'rig': ['x', 'j'],
        'avenue': ['j', 's'],
        'high': ['s', 'x'],
        'south': ['x', 'e'],
        'east': ['e', 'n'],
        'north': ['n', 'j'],
    }
    return _oneway_network(way_nodes, coords)


TOWN_STOPS = {
    'west_back': 'Cross',
    'rig': 'Rig',
    'avenue': 'Avenue',
    'south': 'Kersland',
    'north': 'Brown',
}
TOWN_LATE = ['high', 'west_out', 'west_back', 'south', 'east', 'north', 'avenue', 'high', 'rig', 'avenue']
TOWN_EARLY = ['high', 'west_out', 'west_back', 'rig', 'avenue', 'high', 'south', 'east', 'north', 'avenue']


def _follow_town(plan, moved):
    ways = _town_centre()
    bus_map = _bus_map(*((way_id, _collection(stop_id)) for way_id, stop_id in TOWN_STOPS.items()))
    best_path = route_module.BestPath.zero()._replace(path=_path(TOWN_LATE))

    result = follow_stop_plan(best_path, build_graph(ways), ways, bus_map, [ElementId(p) for p in plan], moved)

    _assert_continuous(result.path, ways)
    return [str(key.way_id) for key in result.path]


def test_a_loop_can_move_to_a_pass_through_another_point_on_it():
    plan = ['Cross', 'Rig', 'Avenue', 'Kersland', 'Brown', 'Avenue']

    assert _follow_town(plan, []) == TOWN_EARLY


def test_moving_one_stop_brings_the_others_on_its_loop_along():
    """Any one of them moved alone would otherwise put more stops out of the planned order."""
    # as listed before: Cross, Kersland, Brown, Avenue, Rig, Avenue
    assert _follow_town(['Cross', 'Avenue', 'Kersland', 'Brown', 'Rig', 'Avenue'], [1]) == TOWN_EARLY
    assert _follow_town(['Cross', 'Rig', 'Kersland', 'Brown', 'Avenue', 'Avenue'], [1]) == TOWN_EARLY


def test_a_move_the_ways_cannot_drive_keeps_the_route():
    # Brown is only ever reached by way of Kersland
    assert _follow_town(['Cross', 'Brown', 'Kersland', 'Avenue', 'Rig', 'Avenue'], [1]) == TOWN_LATE


def test_several_stops_moved_together_are_each_put_in_their_place():
    assert _follow_town(['Cross', 'Rig', 'Avenue', 'Kersland', 'Brown', 'Avenue'], [1, 2]) == TOWN_EARLY


def test_a_move_the_ways_cannot_drive_does_not_hold_back_the_others():
    # Rig can go before Kersland; Brown cannot
    assert _follow_town(['Cross', 'Brown', 'Rig', 'Kersland', 'Avenue', 'Avenue'], [1, 2]) == TOWN_EARLY


# Kirkwall Travel Centre: the stand is on a one-way bay lane, and a round trip comes back to
# the start of that lane without driving it again
STAND = _collection('Stand', (58.98305, -2.96228))
FAR_END = _collection('Far', (58.99305, -2.96228))


def _travel_centre():
    coords = {
        'bay_in': (58.98303, -2.96187),
        'bay_out': (58.98301, -2.96248),
        'far': (58.99300, -2.96240),
        'back': (58.98800, -2.95500),
    }
    way_nodes = {
        'bay': ['bay_in', 'bay_out'],
        'outward': ['bay_out', 'far'],
        'return': ['far', 'back'],
        'approach': ['back', 'bay_in'],
    }
    return _oneway_network(way_nodes, coords)


def _travel_centre_route(end_way, stop_plan, collections=(STAND, FAR_END)):
    async def calculate():
        with ProcessPoolExecutor(2) as executor:
            return await calc_bus_route(
                _travel_centre(),
                ElementId('bay'),
                ElementId(end_way),
                list(collections),
                {'type': 'route', 'route': 'bus'},
                executor,
                n_processes=2,
                driving_side='left',
                stop_plan=[StopPlanEntry(id=ElementId(i), role=role, moved=moved) for i, role, moved in stop_plan],
            )

    return asyncio.run(calculate())


def _stops_of(route):
    return [str(collection.best.id) for collection in route.busStops]


SERVED_AT_BOTH_ENDS = [('Stand', 'entry_only', False), ('Far', 'auto', False), ('Stand', 'exit_only', True)]


@pytest.mark.parametrize('end_way', ['approach', 'bay'])
def test_a_round_trip_can_serve_its_first_stop_again_at_the_end(end_way):
    route = _travel_centre_route(end_way, SERVED_AT_BOTH_ENDS)

    assert _stops_of(route) == ['Stand', 'Far', 'Stand']

    plan = [StopPlanEntry(id=ElementId(i), role=role) for i, role, _ in SERVED_AT_BOTH_ENDS]
    assert _roles(sort_and_upgrade_members(replace(route, ways=()), [], plan)) == [
        'platform_entry_only',
        'platform',
        'platform_exit_only',
    ]


def test_a_round_trip_lists_its_first_stop_once_unless_the_mapper_asks_for_more():
    assert _stops_of(_travel_centre_route('approach', [])) == ['Stand', 'Far']
    # and never more often than the bus is there
    thrice = [*SERVED_AT_BOTH_ENDS, ('Stand', 'auto', False)]
    assert _stops_of(_travel_centre_route('approach', thrice)) == ['Stand', 'Far', 'Stand']


def test_a_route_that_ends_elsewhere_does_not_serve_its_first_stop_again():
    assert _stops_of(_travel_centre_route('return', SERVED_AT_BOTH_ENDS)) == ['Stand', 'Far']


# Kirkwall Airport: a one-way loop off the main road, which the route passes on its way out
# and again on its way back
AIRPORT_COORDS = {
    'town': (58.9600, -2.9200),
    'loop_in': (58.9526, -2.9035),
    'terminal_near': (58.9536, -2.9030),
    'terminal_far': (58.9535, -2.9010),
    'loop_out': (58.9529, -2.9014),
    'toab': (58.9500, -2.8900),
    'turn_a': (58.9490, -2.8850),
    'turn_b': (58.9510, -2.8850),
}
AIRPORT_WAYS = {
    'road_w': ['town', 'loop_in'],
    'road_mid': ['loop_in', 'loop_out'],
    'road_e': ['loop_out', 'toab'],
    'enter': ['loop_in', 'terminal_near'],
    'terminal': ['terminal_near', 'terminal_far'],
    'leave': ['terminal_far', 'loop_out'],
    'turn_1': ['toab', 'turn_a'],
    'turn_2': ['turn_a', 'turn_b'],
    'turn_3': ['turn_b', 'toab'],
}
AIRPORT_ONCE = [
    ('road_w', True),
    ('enter', True),
    ('terminal', True),
    ('leave', True),
    ('road_e', True),
    ('turn_1', True),
    ('turn_2', True),
    ('turn_3', True),
    ('road_e', False),
    ('road_mid', False),
    ('road_w', False),
]


def _follow_airport(plan, driven=AIRPORT_ONCE, loop_stops=(('terminal', 'Air'),)):
    ways = _oneway_network(AIRPORT_WAYS, AIRPORT_COORDS)
    for way_id in ('road_w', 'road_mid', 'road_e'):
        ways[ElementId(way_id)] = replace(ways[ElementId(way_id)], oneway=False)

    def stop(way_id, stop_id, forward):
        return ElementId(way_id), [
            entry._replace(kerb_side_forward=forward)
            for entry in _bus_map((way_id, _collection(stop_id)))[ElementId(way_id)]
        ]

    bus_map = dict([*(stop(way_id, stop_id, True) for way_id, stop_id in loop_stops), stop('turn_2', 'Toab', True)])
    west, east = (_bus_map(('road_w', _collection(i)))[ElementId('road_w')][0] for i in ('Out', 'Back'))
    bus_map[ElementId('road_w')] = [west._replace(kerb_side_forward=True), east._replace(kerb_side_forward=False)]

    path = tuple(route_module.GraphKey(ElementId(way_id), forward) for way_id, forward in driven)
    best_path = route_module.BestPath.zero()._replace(path=path)
    plan = [ElementId(p) for p in plan]
    result = follow_stop_plan(best_path, build_graph(ways), ways, bus_map, plan)

    _assert_continuous(result.path, ways)
    visits = route_stop_visits(result.path, bus_map, {stop_id: plan.count(stop_id) for stop_id in plan})
    return [str(key.way_id) for key in result.path], [str(visit) for visit in visits]


def test_a_loop_is_driven_again_where_the_mapper_has_its_stop_served_again():
    way_ids, visits = _follow_airport(['Out', 'Air', 'Toab', 'Air', 'Back'])

    assert visits == ['Out', 'Air', 'Toab', 'Air', 'Back']
    # out of the terminal the loop only leads back east, so the main road past it is driven twice
    assert way_ids[8:] == ['road_e', 'road_mid', 'enter', 'terminal', 'leave', 'road_mid', 'road_w']


def test_a_loop_is_driven_instead_of_the_road_beside_it():
    """Served only on the way back, the airport is added on the way out without a lap: the loop leads on east."""
    lap_on_the_way_back = [
        ('road_w', True),
        ('road_mid', True),
        *AIRPORT_ONCE[4:10],
        *AIRPORT_ONCE[1:4],
        *AIRPORT_ONCE[9:],
    ]
    way_ids, visits = _follow_airport(['Out', 'Air', 'Toab', 'Air', 'Back'], lap_on_the_way_back)

    assert visits == ['Out', 'Air', 'Toab', 'Air', 'Back']
    assert way_ids[:5] == ['road_w', 'enter', 'terminal', 'leave', 'road_e']


# the two stops on the loop round Kirkwall Travel Centre, which the 8S serves on its way out and back
LOOP_OF_TWO = (('terminal', 'Air'), ('leave', 'Bay'))


@pytest.mark.parametrize(
    ('again', 'served'),
    [
        (['Air', 'Bay'], ['Air', 'Bay']),
        (['Bay'], ['Bay']),
        # the loop only runs one way, so this is as near as it gets
        (['Bay', 'Air'], ['Air', 'Bay']),
    ],
)
def test_a_loop_driven_again_serves_each_stop_on_it_the_mapper_has_again(again, served):
    way_ids, visits = _follow_airport(['Out', 'Air', 'Bay', 'Toab', *again, 'Back'], loop_stops=LOOP_OF_TWO)

    assert visits == ['Out', 'Air', 'Bay', 'Toab', *served, 'Back']
    assert way_ids[8:] == ['road_e', 'road_mid', 'enter', 'terminal', 'leave', 'road_mid', 'road_w']


@pytest.mark.parametrize(
    'plan',
    [
        # nothing in between to come back from
        ['Out', 'Air', 'Air', 'Toab', 'Back'],
        # the bus never gets to the airport after its last stop
        ['Out', 'Air', 'Toab', 'Back', 'Air'],
        ['Out', 'Air', 'Toab', 'Back'],
    ],
)
def test_a_loop_is_not_driven_again_otherwise(plan):
    way_ids, visits = _follow_airport(plan)

    assert way_ids == [way_id for way_id, _ in AIRPORT_ONCE]
    assert visits == ['Out', 'Air', 'Toab', 'Back']
