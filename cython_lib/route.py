import asyncio
import time
from collections import Counter
from collections.abc import Collection, Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import replace
from functools import partial
from heapq import heappop, heappush
from itertools import chain, combinations, count
from typing import NamedTuple, Self

import cython
import networkx as nx

from config import BUS_COLLECTION_SEARCH_AREA
from cython_lib.geoutils import haversine_distance
from models.element_id import ElementId
from models.fetch_relation import FetchRelationBusStopCollection, FetchRelationElement
from models.final_route import FinalRoute, FinalRouteWay
from models.stop_plan import StopPlanEntry
from relation_builder import SortedBusEntry, sort_bus_on_path
from utils import print_run_time

if cython.compiled:
    from cython.cimports.libc.math import acos, pi

    print(f'{__name__}: 🐇 compiled')
else:
    from math import acos, pi

    print(f'{__name__}: 🐌 not compiled')


@cython.cfunc
def _degrees(x: cython.double) -> cython.double:
    return x * (180 / pi)


BOOL_START = True
BOOL_END = False

VISITED_LIMIT = 2
MAX_LOOP_LENGTH = 1000
MAX_AFTER_FINISH_LENGTH = 1000
MAX_EXTRA_DISTANCE_TO_CONVERT = 1000
MAX_PATH_LENGTH_FACTOR = 2.2

# The search is exhaustive, so anything that widens the graph - a U-turn most of
# all - can grow it beyond what is searchable. Past this budget, return the best
# route found so far instead of letting the request time out with nothing.
MAX_SEARCH_TIME = 2.0  # seconds, must stay below the request timeout in main.py


class GraphKey(NamedTuple):
    way_id: ElementId
    is_start: bool


class GraphValue(NamedTuple):
    intersection_id: int
    connected_to: tuple[GraphKey, ...]


class StackElement(NamedTuple):
    path: tuple[GraphKey, ...]
    visited_bus_stops: dict[ElementId, int]
    almost_visited_bus_stops: dict[ElementId, int]
    intersection_bus_stops_snapshot: dict[int, tuple[GraphKey, int]]
    length: float
    complete_path: set[ElementId]
    complete_length: float
    angle_sum: float = 0
    loop_length: float = 0
    after_finish_length: float = 0
    roundabout_enter: GraphKey | None = None


class BestPath(NamedTuple):
    path: tuple[GraphKey, ...]
    visited_bus_stops: dict[ElementId, int]
    bus_stops_count: int
    almost_bus_stops_count: int
    length: float
    complete_path: set[ElementId]
    complete_length: float
    angle_sum: float

    @classmethod
    def zero(cls) -> Self:
        return cls(
            path=(),
            visited_bus_stops={},
            bus_stops_count=0,
            almost_bus_stops_count=0,
            length=0,
            complete_path=set(),
            complete_length=0,
            angle_sum=0,
        )

    def select_best(self, other: Self) -> Self:
        complete_length_diff: cython.double = other.complete_length - self.complete_length
        if abs(complete_length_diff) < 0.1:  # avoid floating point errors
            complete_length_diff = 0

        # more complete
        if complete_length_diff > 0:
            return other
        if complete_length_diff < 0:
            return self

        length_diff: cython.double = other.length - self.length
        if abs(length_diff) < 0.1:  # avoid floating point errors
            length_diff = 0

        bus_stops_count_diff: cython.int = other.bus_stops_count - self.bus_stops_count
        almost_bus_stops_count_diff: cython.int = other.almost_bus_stops_count - self.almost_bus_stops_count

        if bus_stops_count_diff and bus_stops_count_diff + almost_bus_stops_count_diff == 0:
            max_convert_distance: cython.int = MAX_EXTRA_DISTANCE_TO_CONVERT * bus_stops_count_diff

            if length_diff < max_convert_distance < 0:
                return other
            if 0 < max_convert_distance < length_diff:
                return self

        # more bus stops
        if bus_stops_count_diff > 0:
            return other
        if bus_stops_count_diff < 0:
            return self

        if almost_bus_stops_count_diff > 0:
            return other
        if almost_bus_stops_count_diff < 0:
            return self

        # shorter path
        if length_diff < 0:
            return other
        if length_diff > 0:
            return self

        # simpler angles
        if self.angle_sum > other.angle_sum:
            return other
        if self.angle_sum < other.angle_sum:
            return self

        return self  # paths are equal


class BestPathCollection(NamedTuple):
    invalid: BestPath
    valid: BestPath

    def merge(self, other: Self, ways: dict[ElementId, FetchRelationElement]) -> 'BestPathCollection':
        return BestPathCollection(
            invalid=self.invalid.select_best(other.invalid),
            valid=self.valid.select_best(other.valid),
        )


# `travel` is the direction the mapper said the buses use a way in, where the data alone
# would let the route go either way round
def drivable_forward(way: FetchRelationElement) -> bool:
    return way.travel != 'backward'


def drivable_backward(way: FetchRelationElement) -> bool:
    return not way.oneway and way.travel != 'forward'


def build_graph(ways: dict[ElementId, FetchRelationElement]) -> dict[GraphKey, GraphValue]:
    convert_graph: dict[GraphKey, list[GraphKey]] = {}

    for way_id, way in ways.items():

        def find_connections_at(latlon: tuple[float, float]) -> list[GraphKey]:
            connections: list[GraphKey] = []
            for connected_way_id in way.connectedTo:  # noqa: B023
                connected_way = ways.get(connected_way_id)
                if not connected_way:  # skip non-member ways
                    continue
                connected_start = connected_way.latLngs[0]
                connected_end = connected_way.latLngs[-1]
                if latlon == connected_start and drivable_forward(connected_way):
                    connections.append(GraphKey(connected_way_id, BOOL_START))
                elif latlon == connected_end and drivable_backward(connected_way):
                    connections.append(GraphKey(connected_way_id, BOOL_END))
            return connections

        # A U-turn is turning around on the spot and driving back over the way
        # just travelled, so the edge it adds is the way itself, re-entered from
        # the end the turn happens at. Either way round, that means driving the
        # way in both directions, which a oneway does not allow.

        # Build neighbors for START
        start_neighbors = find_connections_at(way.latLngs[0])
        if way.turn_in_place_start and drivable_forward(way) and drivable_backward(way):
            start_neighbors.append(GraphKey(way_id, BOOL_START))

        # Build neighbors for END
        end_neighbors = find_connections_at(way.latLngs[-1])
        if way.turn_in_place_end and drivable_forward(way) and drivable_backward(way):
            end_neighbors.append(GraphKey(way_id, BOOL_END))

        convert_graph[GraphKey(way_id, BOOL_START)] = start_neighbors
        convert_graph[GraphKey(way_id, BOOL_END)] = end_neighbors

    intersection_num: cython.int = -1
    result: dict[GraphKey, GraphValue] = {}
    while convert_graph:
        intersection_num += 1
        key, neighbors = convert_graph.popitem()
        result[key] = GraphValue(intersection_num, tuple(neighbors))
        for neighbor in neighbors:
            if neighbor in convert_graph:
                # normal convert
                neighbor_neighbors = convert_graph.pop(neighbor)
                result[neighbor] = GraphValue(intersection_num, tuple(neighbor_neighbors))
            else:
                # merge convert (happens due to oneway)
                result[neighbor] = result[neighbor]._replace(intersection_id=intersection_num)
    return result


def loop_components(graph: dict[GraphKey, GraphValue]) -> dict[GraphKey, int]:
    """Number each way entry by the strongly connected component it belongs to.

    Two entries share a component when each can be driven to from the other, so a way
    in the same component as the one before it can bring the bus back again.
    """
    digraph = nx.DiGraph()
    digraph.add_nodes_from(graph)
    for key in graph:
        exit_at_key = key._replace(is_start=not key.is_start)
        digraph.add_edges_from((key, neighbor) for neighbor in graph[exit_at_key].connected_to)

    return {
        key: component_num
        for component_num, component in enumerate(nx.strongly_connected_components(digraph))
        for key in component
    }


def angle_between_ways(
    latlons1: Sequence[tuple[cython.double, cython.double]],
    latlons2: Sequence[tuple[cython.double, cython.double]],
) -> cython.double:
    start1 = latlons1[0]
    end1 = latlons1[-1]
    start2 = latlons2[0]
    end2 = latlons2[-1]

    # consider very end segments for angle calculation
    if end1 == start2:
        start1 = latlons1[-2]
        end2 = latlons2[1]

        d12: cython.double = haversine_distance(start1, end1)
        d23: cython.double = haversine_distance(end1, end2)
        d13: cython.double = haversine_distance(start1, end2)

    elif end1 == end2:
        start1 = latlons1[-2]
        start2 = latlons2[-2]

        d12: cython.double = haversine_distance(start1, end1)
        d23: cython.double = haversine_distance(end1, start2)
        d13: cython.double = haversine_distance(start1, start2)

    elif start1 == start2:
        end1 = latlons1[1]
        end2 = latlons2[1]

        d12: cython.double = haversine_distance(start1, end1)
        d23: cython.double = haversine_distance(end1, end2)
        d13: cython.double = haversine_distance(start1, end2)

    elif start1 == end2:
        end1 = latlons1[1]
        start2 = latlons2[-2]

        d12: cython.double = haversine_distance(start1, end1)
        d23: cython.double = haversine_distance(end1, start2)
        d13: cython.double = haversine_distance(start1, start2)

    else:
        raise Exception('Ways are not connected')

    # law of cosines
    cos_angle = (d12 * d12 + d23 * d23 - d13 * d13) / (2 * d12 * d23)
    angle = _degrees(acos(min(max(cos_angle, -1), 1)))
    return angle


# A U-turn doubles back on itself, so there is no angle between two ways to
# measure - angle_between_ways() would divide by zero. Charge it the most an
# ordinary turn can cost, so a route only turns around where it has to.
U_TURN_ANGLE_DIFFERENCE = 90


def select_neighbors(
    way: FetchRelationElement,
    neighbors: Sequence[GraphKey],
    ways: dict[ElementId, FetchRelationElement],
) -> Sequence[tuple[GraphKey, cython.double]]:
    if not neighbors:
        return ()
    elif len(neighbors) == 1 and neighbors[0].way_id != way.id:
        return ((neighbors[0], 0),)

    # the angle difference from the straight path
    # TODO: support 0-180 range by utilizing is_start
    angle_differences: list[tuple[GraphKey, cython.double]] = []

    for neighbor in neighbors:
        if neighbor.way_id == way.id:
            angle_differences.append((neighbor, U_TURN_ANGLE_DIFFERENCE))
            continue

        angle = angle_between_ways(way.latLngs, ways[neighbor.way_id].latLngs)
        angle_differences.append((neighbor, 90 - abs(90 - angle)))

    return tuple(angle_differences)


def get_bus_stops_at(
    neighbor: GraphKey,
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> tuple[list[SortedBusEntry], list[SortedBusEntry]]:
    neighbor_is_forward = neighbor.is_start

    visited = []
    almost_visited = []

    for sorted_bus in id_sorted_bus_map.get(neighbor.way_id, []):
        if sorted_bus.kerb_side_forward is None or neighbor_is_forward == sorted_bus.kerb_side_forward:
            visited.append(sorted_bus)
        else:
            almost_visited.append(sorted_bus)

    if not neighbor_is_forward:
        visited.reverse()
        almost_visited.reverse()

    return visited, almost_visited


def modified_dfs_worker(
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    end_way: ElementId,
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    stack: list[StackElement],
    best_path: BestPathCollection,
    max_length: cython.double,
    max_iter: cython.int,
    components: dict[GraphKey, int],
    deadline: cython.double = float('inf'),
) -> tuple[list[StackElement], BestPathCollection]:
    message_ref = [f'Worker with {len(stack)} stack size']
    current_iter = 0

    with print_run_time(message_ref):
        for current_iter in range(1, max_iter + 1):  # noqa: B007
            if not stack:
                break

            # On a long route a single iteration can take a fraction of a millisecond, so
            # max_iter alone let a batch run for seconds past the budget. The monotonic
            # clock is system-wide, so the deadline set in the parent process holds here.
            if not current_iter & 63 and time.monotonic() >= deadline:
                break

            s = stack.pop()

            current_key = s.path[-1]
            exit_at_key = current_key._replace(is_start=not current_key.is_start)

            current_best_path = BestPath(
                s.path,
                visited_bus_stops=s.visited_bus_stops | s.almost_visited_bus_stops,
                bus_stops_count=len(s.visited_bus_stops),
                almost_bus_stops_count=len(s.almost_visited_bus_stops),
                length=s.length,
                complete_path=s.complete_path,
                complete_length=s.complete_length,
                angle_sum=s.angle_sum,
            )

            if current_key.way_id == end_way:
                if (replace := best_path.valid.select_best(current_best_path)) == current_best_path:
                    best_path = best_path._replace(valid=replace)
            else:
                if (replace := best_path.invalid.select_best(current_best_path)) == current_best_path:
                    best_path = best_path._replace(invalid=replace)

            current_way = ways[current_key.way_id]
            neighbors = graph[exit_at_key].connected_to
            valid_neighbors = select_neighbors(current_way, neighbors, ways)

            # A long route runs out of search time long before the search is exhaustive,
            # so whatever is tried first is what gets returned. The stack pops the last
            # neighbor pushed, so order the likeliest continuation last: a member way not
            # driven yet over one already driven, then a way that can lead back here - a
            # detour off the main road to serve a stop - over one that leaves it behind
            # for good. Taken the other way round, the bus skips the detour and the rest
            # of the budget goes on refining the route beyond it.
            current_component = components[current_key]
            valid_neighbors = sorted(
                valid_neighbors,
                key=lambda n: (
                    n[0].way_id not in s.complete_path,
                    components[n[0]] == current_component,
                ),
            )

            intersection_id = graph[exit_at_key].intersection_id

            if (t := s.intersection_bus_stops_snapshot.get(intersection_id, None)) is not None:
                intersection_bus_stops_count, intersection_visit_count = t
            else:
                intersection_bus_stops_count = None
                intersection_visit_count = 0

            new_intersection_bus_stops_snapshot = s.intersection_bus_stops_snapshot.copy()

            if (intersection_bus_stops_count is None) or (
                intersection_bus_stops_count < len(s.visited_bus_stops) + len(s.almost_visited_bus_stops)
            ):
                new_intersection_visit_count = 1
                new_intersection_bus_stops_snapshot[intersection_id] = (
                    len(s.visited_bus_stops) + len(s.almost_visited_bus_stops),
                    new_intersection_visit_count,
                )
            elif intersection_visit_count < VISITED_LIMIT:
                new_intersection_visit_count = intersection_visit_count + 1
                new_intersection_bus_stops_snapshot[intersection_id] = (
                    intersection_bus_stops_count,
                    new_intersection_visit_count,
                )
            else:
                continue

            for neighbor, neighbor_angle in valid_neighbors:
                neighbor_way = ways[neighbor.way_id]

                new_path = (*s.path, neighbor)

                visited_bus_stops, almost_visited_bus_stops = get_bus_stops_at(neighbor, id_sorted_bus_map)

                if visited_bus_stops or almost_visited_bus_stops:
                    new_visited_bus_stops = s.visited_bus_stops.copy()
                    new_almost_visited_bus_stops = s.almost_visited_bus_stops.copy()

                    for b in visited_bus_stops:
                        new_visited_bus_stops.setdefault(b.bus_stop_collection.best.id, len(new_path))

                    for b in almost_visited_bus_stops:
                        new_almost_visited_bus_stops.setdefault(b.bus_stop_collection.best.id, len(new_path))

                    new_almost_visited_bus_stops = {
                        k: v for k, v in new_almost_visited_bus_stops.items() if k not in new_visited_bus_stops
                    }
                else:
                    new_visited_bus_stops = s.visited_bus_stops
                    new_almost_visited_bus_stops = s.almost_visited_bus_stops

                new_length = s.length + neighbor_way.length

                if new_length > max_length:
                    continue

                if neighbor_way.id not in s.complete_path:
                    new_complete_path = s.complete_path.copy()
                    new_complete_path.add(neighbor_way.id)
                    new_complete_length = s.complete_length + neighbor_way.length
                else:
                    new_complete_path = s.complete_path
                    new_complete_length = s.complete_length

                # roundabout looping and exits are free
                if current_way.roundabout:  # noqa: SIM108
                    new_angle_sum = s.angle_sum
                else:
                    new_angle_sum = s.angle_sum + neighbor_angle

                if new_intersection_visit_count > 1:  # noqa: SIM108
                    new_loop_length = s.loop_length + neighbor_way.length
                else:
                    new_loop_length = 0

                # stop path if too long loop
                if new_loop_length > MAX_LOOP_LENGTH:
                    continue

                if s.after_finish_length > 0 or neighbor.way_id == end_way:
                    new_after_finish_length = s.after_finish_length + neighbor_way.length
                else:
                    new_after_finish_length = 0

                # stop path if too long after finish
                if new_after_finish_length > MAX_AFTER_FINISH_LENGTH:
                    continue

                if neighbor_way.roundabout:
                    if s.roundabout_enter:
                        # stop path if looping in roundabout
                        if s.roundabout_enter == neighbor:
                            continue
                        else:
                            new_roundabout_enter = s.roundabout_enter
                    else:
                        new_roundabout_enter = neighbor
                else:
                    new_roundabout_enter = None

                stack.append(
                    StackElement(
                        path=new_path,
                        visited_bus_stops=new_visited_bus_stops,
                        almost_visited_bus_stops=new_almost_visited_bus_stops,
                        intersection_bus_stops_snapshot=new_intersection_bus_stops_snapshot,
                        length=new_length,
                        complete_path=new_complete_path,
                        complete_length=new_complete_length,
                        angle_sum=new_angle_sum,
                        loop_length=new_loop_length,
                        after_finish_length=new_after_finish_length,
                        roundabout_enter=new_roundabout_enter,
                    )
                )

        message_ref[0] += f' and {current_iter} iterations'

    return stack, best_path


async def modified_dfs(
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    start_way: ElementId,
    end_way: ElementId,
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    executor: ProcessPoolExecutor,
    n_processes: cython.int,
) -> BestPath:
    max_length = MAX_PATH_LENGTH_FACTOR * sum(w.length for w in ways.values())
    components = loop_components(graph)

    start_start_key = GraphKey(start_way, BOOL_START)
    start_end_key = GraphKey(start_way, BOOL_END)

    def init_stack_element(key: GraphKey) -> StackElement:
        intersection_id = graph[key].intersection_id
        visited_bus_stops, almost_visited_bus_stops = get_bus_stops_at(key, id_sorted_bus_map)

        return StackElement(
            path=(key,),
            visited_bus_stops={b.bus_stop_collection.best.id: 1 for b in visited_bus_stops},
            almost_visited_bus_stops={b.bus_stop_collection.best.id: 1 for b in almost_visited_bus_stops},
            intersection_bus_stops_snapshot={
                intersection_id: (len(visited_bus_stops) + len(almost_visited_bus_stops), 1)
            },
            length=ways[start_way].length,
            complete_path={key.way_id},
            complete_length=ways[start_way].length,
        )

    # entered at its start is driven forwards, and at its end backwards. A oneway, or a
    # direction the mapper set, rules one out: starting a round trip against the oneway
    # passes its first stop on the far side, so the route can only serve it at the end.
    stack: list[StackElement] = []
    if drivable_forward(ways[start_way]):
        stack.append(init_stack_element(start_start_key))
    if drivable_backward(ways[start_way]):
        stack.append(init_stack_element(start_end_key))
    if not stack:
        # a way marked to be driven against its oneway: the mapper's say is all there is
        stack.append(init_stack_element(start_end_key))

    best_path = BestPathCollection(valid=BestPath.zero(), invalid=BestPath.zero())

    # the head start below counts against the budget, but always runs in full
    deadline = time.monotonic() + MAX_SEARCH_TIME

    # for reference:
    # AMD Ryzen 9 5950X: 10,000 iterations in ~ 0.1s
    sync_max_iter = 3000  # .03s
    async_max_iter = 10000  # .10s

    # run a few iterations synchronously to get a head start
    stack, best_path = modified_dfs_worker(
        graph,
        ways,
        end_way,
        id_sorted_bus_map,
        stack,
        best_path,
        max_length=max_length,
        max_iter=sync_max_iter,
        components=components,
    )

    async def worker(
        stack_slice: list[StackElement],
        best_path: BestPathCollection,
        max_iter: cython.int,
    ) -> tuple[list[StackElement], BestPathCollection]:
        loop = asyncio.get_running_loop()

        return await loop.run_in_executor(
            executor,
            partial(
                modified_dfs_worker,
                graph,
                ways,
                end_way,
                id_sorted_bus_map,
                stack_slice,
                best_path,
                max_length=max_length,
                max_iter=max_iter,
                components=components,
                deadline=deadline,
            ),
        )

    tasks: list[asyncio.Task] = []
    while stack or tasks:
        if time.monotonic() >= deadline:
            # in-flight workers stop at the deadline too, so they land promptly
            if tasks:
                done, _ = await asyncio.wait(tasks)
                for task in done:
                    _, best_path_slice = task.result()
                    best_path = best_path.merge(best_path_slice, ways)

            print(f'[⏱️] Route search hit its {MAX_SEARCH_TIME}s budget, returning the best route found so far')
            return _best_when_out_of_time(best_path, graph, ways, end_way, id_sorted_bus_map)

        stack_slices_len_target = n_processes - len(tasks)
        stack_slice_size_target, remainder = divmod(len(stack), stack_slices_len_target)
        stack_slices: list[list[StackElement]] = []

        for i in range(stack_slices_len_target):
            current_slice_size = stack_slice_size_target + (1 if i < remainder else 0)
            if current_slice_size == 0:
                break

            stack_slices.append(stack[:current_slice_size])
            stack = stack[current_slice_size:]

        assert not stack, 'Stack must be empty after slicing'

        tasks.extend(
            asyncio.create_task(
                worker(
                    stack_slice,
                    best_path,
                    async_max_iter,
                )
            )
            for stack_slice in stack_slices
        )

        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)

        for task in done:
            stack_slice, best_path_slice = task.result()
            stack += stack_slice
            best_path = best_path.merge(best_path_slice, ways)

        tasks = list(pending)

    return best_path.valid if best_path.valid.path else best_path.invalid


def _bus_stop_visits(
    path: Sequence[GraphKey],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> tuple[dict[ElementId, int], dict[ElementId, int]]:
    """The stops a path serves, and those it only passes on the wrong side, counted as the search counts them."""
    visited: dict[ElementId, int] = {}
    almost_visited: dict[ElementId, int] = {}

    for index, key in enumerate(path, 1):
        visited_bus_stops, almost_visited_bus_stops = get_bus_stops_at(key, id_sorted_bus_map)
        for b in visited_bus_stops:
            visited.setdefault(b.bus_stop_collection.best.id, index)
        for b in almost_visited_bus_stops:
            almost_visited.setdefault(b.bus_stop_collection.best.id, index)

    almost_visited = {k: v for k, v in almost_visited.items() if k not in visited}
    return visited, almost_visited


def drop_redundant_loops(
    best_path: BestPath,
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> BestPath:
    """Cut out any loop the route drives for nothing.

    A search stopped by its time budget can return a route that leaves a point and comes
    back to it without driving a way or serving a stop that it does not also get to
    elsewhere - a lap of a roundabout to reach a turning loop it went straight past the
    first time. The search already ranks the route without that loop as better, it just
    ran out of time before finding it; cutting the loop out gets there regardless.
    """

    path = best_path.path
    way_ids = {key.way_id for key in path}
    visited, almost_visited = _bus_stop_visits(path, id_sorted_bus_map)

    dropped = True
    while dropped:
        dropped = False
        # the index of the way that last brought the route to each point
        last_arrival: dict[tuple[float, float], int] = {}

        for index, key in enumerate(path[:-1]):
            point = _exit_point(key, ways)
            loop_start = last_arrival.get(point)
            last_arrival[point] = index
            if loop_start is None:
                continue

            # without the loop, the way after it has to follow straight on from the way before it
            before, after = path[loop_start], path[index + 1]
            if after not in graph[before._replace(is_start=not before.is_start)].connected_to:
                continue

            candidate = path[: loop_start + 1] + path[index + 1 :]
            if {k.way_id for k in candidate} != way_ids:
                continue

            candidate_visited, candidate_almost_visited = _bus_stop_visits(candidate, id_sorted_bus_map)
            if candidate_visited.keys() != visited.keys() or candidate_almost_visited.keys() != almost_visited.keys():
                continue

            path, visited, almost_visited = candidate, candidate_visited, candidate_almost_visited
            dropped = True
            break

    if path is best_path.path:
        return best_path

    return _with_path(best_path, path, ways, id_sorted_bus_map)


def _with_path(
    best_path: BestPath,
    path: tuple[GraphKey, ...],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> BestPath:
    """best_path driven along another path, with what it serves and covers counted afresh."""
    visited, almost_visited = _bus_stop_visits(path, id_sorted_bus_map)
    complete_path = {key.way_id for key in path}

    return best_path._replace(
        path=path,
        visited_bus_stops=visited | almost_visited,
        bus_stops_count=len(visited),
        almost_bus_stops_count=len(almost_visited),
        length=sum(ways[key.way_id].length for key in path),
        complete_path=complete_path,
        complete_length=sum(ways[way_id].length for way_id in complete_path),
    )


# The furthest a skipped member way is driven to from the route, and the furthest back.
MAX_DETOUR_LENGTH = 5000  # meters


def _shortest_drives(
    start: GraphKey,
    edges,
    ways: dict[ElementId, FetchRelationElement],
    max_length: cython.double = MAX_DETOUR_LENGTH,
) -> tuple[dict[GraphKey, float], dict[GraphKey, GraphKey]]:
    """Distances from start over way entries, each charged the length of its way, and the step back towards start."""
    distances: dict[GraphKey, float] = {start: 0.0}
    steps_back: dict[GraphKey, GraphKey] = {}
    tie_breaker = count()
    heap = [(0.0, next(tie_breaker), start)]

    while heap:
        distance, _, key = heappop(heap)
        if distance > distances[key]:
            continue

        for neighbor in edges(key):
            neighbor_distance = distance + ways[neighbor.way_id].length
            if neighbor_distance > max_length:
                continue
            if neighbor in distances and distances[neighbor] <= neighbor_distance:
                continue
            distances[neighbor] = neighbor_distance
            steps_back[neighbor] = key
            heappush(heap, (neighbor_distance, next(tie_breaker), neighbor))

    return distances, steps_back


class DetourFinder:
    """Finds the drives that leave a route, go in through a way entry and come back to where they left."""

    def __init__(self, graph: dict[GraphKey, GraphValue], ways: dict[ElementId, FetchRelationElement]) -> None:
        self._graph = graph
        self._ways = ways
        # a plain dict: compiled, Cython rejects a defaultdict for a `dict` annotation
        self._predecessors: dict[GraphKey, list[GraphKey]] = {}
        for key in graph:
            for neighbor in self._successors(key):
                self._predecessors.setdefault(neighbor, []).append(key)
        self._drives: dict[GraphKey, tuple] = {}

    def _successors(self, key: GraphKey) -> tuple[GraphKey, ...]:
        return self._graph[key._replace(is_start=not key.is_start)].connected_to

    def _preceding(self, key: GraphKey) -> list[GraphKey]:
        return self._predecessors.get(key, [])

    def _drives_of(self, entry: GraphKey) -> tuple:
        if entry not in self._drives:
            self._drives[entry] = (
                *_shortest_drives(entry, self._preceding, self._ways),
                *_shortest_drives(entry, self._successors, self._ways),
            )
        return self._drives[entry]

    def places(
        self,
        path: Sequence[GraphKey],
        entry: GraphKey,
        rejoin_by: Sequence[int] | None = None,
    ) -> list[tuple[float, int, int, GraphKey, GraphKey]]:
        """Where in the path a detour fits, as (length added, start, end, first way, last way).

        The detour goes between path[start] and path[end + 1]. It comes back to the point it
        left at, so that end is start, unless rejoin_by has the furthest end for each start:
        the ways in between are then left out.
        """
        to_entry, _, from_entry, _ = self._drives_of(entry)
        entry_length = self._ways[entry.way_id].length
        result = []

        for start in range(len(path) - 1):
            leaves = [key for key in self._successors(path[start]) if key in to_entry]
            if not leaves:
                continue
            leave = min(leaves, key=to_entry.__getitem__)
            left_out = 0.0

            for end in range(start, (start if rejoin_by is None else rejoin_by[start]) + 1):
                if end > start:
                    left_out += self._ways[path[end].way_id].length
                rejoins = [key for key in self._preceding(path[end + 1]) if key in from_entry]
                if not rejoins:
                    continue
                rejoin = min(rejoins, key=from_entry.__getitem__)
                length = to_entry[leave] + entry_length + from_entry[rejoin] - left_out
                result.append((length, start, end, leave, rejoin))

        return result

    def detour(self, entry: GraphKey, leave: GraphKey, rejoin: GraphKey) -> tuple[GraphKey, ...]:
        """The ways driven from leave through entry to rejoin."""
        _, towards_entry, _, back_to_entry = self._drives_of(entry)

        detour = [leave]
        while detour[-1] != entry:
            detour.append(towards_entry[detour[-1]])
        tail = []
        key = rejoin
        while key != entry:
            tail.append(key)
            key = back_to_entry[key]

        return (*detour, *reversed(tail))


def insert_skipped_detours(
    best_path: BestPath,
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> BestPath:
    """Drive the member ways the route skipped, each on a detour back to where it left.

    A search stopped by its time budget returns the best route it found, and which
    detours made it in comes down to the order it happened to try things in - on the
    Falcon, the loop round Bristol Airport's bus bays or the turning loop at the end of
    Blackbrook Park Avenue, but never both. select_best() ranks a route that drives more
    of the member ways as better, and a detour only adds to a route, so each way still
    missing is put back on the shortest drive that leaves the route and returns to the
    same point. Laps this adds are for drop_redundant_loops() to cut out.
    """

    finder = DetourFinder(graph, ways)
    path = best_path.path
    unreachable: set[ElementId] = set()

    while True:
        driven = {key.way_id for key in path}
        missing = sorted((way_id for way_id in ways if way_id not in driven and way_id not in unreachable), key=str)
        if not missing:
            break

        way_id = missing[0]
        places = [
            (length, start, entry, leave, rejoin)
            for entry in (GraphKey(way_id, BOOL_START), GraphKey(way_id, BOOL_END))
            for length, start, _, leave, rejoin in finder.places(path, entry)
        ]
        if not places:
            unreachable.add(way_id)
            continue

        _, start, entry, leave, rejoin = min(places, key=lambda place: place[0])
        path = (*path[: start + 1], *finder.detour(entry, leave, rejoin), *path[start + 1 :])

    if path is best_path.path:
        return best_path

    return _with_path(best_path, path, ways, id_sorted_bus_map)


def drive_to_end(
    best_path: BestPath,
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    end_way: ElementId,
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> BestPath | None:
    """The route driven on to the end way by the shortest drive there, or None if it cannot get there."""
    if not best_path.path or best_path.path[-1].way_id == end_way:
        return None

    def successors(key: GraphKey) -> tuple[GraphKey, ...]:
        return graph[key._replace(is_start=not key.is_start)].connected_to

    last = best_path.path[-1]
    distances, steps_back = _shortest_drives(last, successors, ways, float('inf'))
    ends = [key for key in (GraphKey(end_way, BOOL_START), GraphKey(end_way, BOOL_END)) if key in distances]
    if not ends:
        return None

    key = min(ends, key=distances.__getitem__)
    drive = []
    while key != last:
        drive.append(key)
        key = steps_back[key]

    return _with_path(best_path, (*best_path.path, *reversed(drive)), ways, id_sorted_bus_map)


def _best_when_out_of_time(
    best_path: BestPathCollection,
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    end_way: ElementId,
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> BestPath:
    """The best route a search stopped by its time budget can offer.

    Only routes that reach the end way count as valid, and on a round trip the ones found
    first can turn back long before the far end: on the Orkney 8S, the search had a route
    round all 83 km of it, not yet back at the hospital, and returned one of 58 km that was.
    So the best unfinished route is driven on to the end way, and is used if it is better
    than the best finished one once both have had their skipped ways put in.
    """
    finished = drive_to_end(best_path.invalid, graph, ways, end_way, id_sorted_bus_map)
    if finished is None:
        return best_path.valid if best_path.valid.path else best_path.invalid
    if not best_path.valid.path:
        return finished

    def refined(path: BestPath) -> BestPath:
        path = insert_skipped_detours(path, graph, ways, id_sorted_bus_map)
        return drop_redundant_loops(path, graph, ways, id_sorted_bus_map)

    return refined(best_path.valid).select_best(refined(finished))


def route_stop_visits(
    path: Sequence[GraphKey],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    repeats: dict[ElementId, int],
) -> list[ElementId]:
    """The stops the route lists, in the order it reaches them.

    A stop is listed where the route first serves it, or where it first passes it if it
    only ever passes on the wrong side. A stop the mapper has the bus serve more than once
    is listed again at as many of the later times it is served as they asked for.
    """
    served_at: dict[ElementId, list[int]] = {}
    passed_at: dict[ElementId, int] = {}
    position = 0

    for key in path:
        visited_bus_stops, almost_visited_bus_stops = get_bus_stops_at(key, id_sorted_bus_map)
        for b in visited_bus_stops:
            served_at.setdefault(b.bus_stop_collection.best.id, []).append(position)
            position += 1
        for b in almost_visited_bus_stops:
            passed_at.setdefault(b.bus_stop_collection.best.id, position)
            position += 1

    positions = {position: stop_id for stop_id, position in passed_at.items() if stop_id not in served_at}
    for stop_id, served_positions in served_at.items():
        for position in served_positions[: max(repeats.get(stop_id, 1), 1)]:
            positions[position] = stop_id

    return [positions[position] for position in sorted(positions)]


def _exit_point(key: GraphKey, ways: dict[ElementId, FetchRelationElement]) -> tuple[float, float]:
    lat_lngs = ways[key.way_id].latLngs
    return lat_lngs[-1] if key.is_start else lat_lngs[0]


def planned_stop_visits(
    path: Sequence[GraphKey],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    repeats: dict[ElementId, int],
) -> list[ElementId]:
    """The stops the route lists, with its first again at the end where the mapper has the bus return to it.

    A round trip can come back to its first stop without passing it twice: into a bus
    station, the ways end where the lane of the stand it left from begins, and that lane is
    only driven once. The stop is served there all the same.
    """
    visits = route_stop_visits(path, id_sorted_bus_map, repeats)
    if len(visits) < 2 or visits[-1] == visits[0] or visits.count(visits[0]) >= repeats.get(visits[0], 1):
        return visits

    first = next(
        b.bus_stop_collection.best
        for entries in id_sorted_bus_map.values()
        for b in entries
        if b.bus_stop_collection.best.id == visits[0]
    )
    if haversine_distance(first.latLng, _exit_point(path[-1], ways)) <= BUS_COLLECTION_SEARCH_AREA:
        visits.append(visits[0])

    return visits


def _in_order_count(plan: Sequence[ElementId], visits: Sequence[ElementId]) -> int:
    """How many of the planned visits the route makes in the planned order: their longest common subsequence."""
    row = [0] * (len(plan) + 1)

    for visit in visits:
        diagonal = 0
        for j, planned in enumerate(plan, 1):
            above = row[j]
            if planned == visit:
                row[j] = diagonal + 1
            elif row[j - 1] > above:
                row[j] = row[j - 1]
            diagonal = above

    return row[-1]


def stops_out_of_order(plan: Sequence[ElementId], visits: Sequence[ElementId]) -> int:
    """How many of the planned visits the route does not make where the plan has them."""
    return len(plan) - _in_order_count(plan, visits)


def moves_not_met(plan: Sequence[ElementId], moved: Collection[int], visits: Sequence[ElementId]) -> int:
    """How many of the moved visits the route does not make where they were moved to.

    That is between the nearest visits either side in the plan that were left alone, so one
    move the ways cannot drive does not count against another beside it. The nth time the
    plan has a stop is the nth time the route visits it.
    """
    if not moved:
        return 0

    visited_at: dict[ElementId, list[int]] = {}
    for position, visit in enumerate(visits):
        visited_at.setdefault(visit, []).append(position)

    seen: dict[ElementId, int] = {}
    positions: list[int | None] = []
    for stop_id in plan:
        nth = seen.get(stop_id, 0)
        seen[stop_id] = nth + 1
        stop_positions = visited_at.get(stop_id, [])
        positions.append(stop_positions[nth] if nth < len(stop_positions) else None)

    anchors = [i for i, position in enumerate(positions) if i not in moved and position is not None]

    not_met = 0
    for index in moved:
        position = positions[index]
        before = max((i for i in anchors if i < index), default=None)
        after = min((i for i in anchors if i > index), default=None)
        if (
            position is None
            or (before is not None and positions[before] > position)
            or (after is not None and positions[after] < position)
        ):
            not_met += 1

    return not_met


def visits_to_add(plan: Sequence[ElementId], visits: Sequence[ElementId]) -> list[ElementId]:
    """The stops the plan has the bus come back to later on, more often than the route does.

    A stop planned twice in a row does not count: there is nothing in between to come back from.
    """
    asked: dict[ElementId, int] = {}
    for i, stop_id in enumerate(plan):
        if i == 0 or plan[i - 1] != stop_id:
            asked[stop_id] = asked.get(stop_id, 0) + 1

    return [stop_id for stop_id, times in asked.items() if times > 1 and times > visits.count(stop_id) > 0]


def _visits_added(
    visits: Sequence[ElementId],
    more: Sequence[ElementId],
    to_add: Collection[ElementId],
) -> list[ElementId]:
    """The visits more makes on top of visits, or none if it changes anything else.

    A loop brings all of its stops with it, so there can be several, but each has to be a
    stop still to add, and every other visit still in its place.
    """
    added: list[ElementId] = []
    matched = 0

    for visit in more:
        if matched < len(visits) and visits[matched] == visit:
            matched += 1
        elif visit in to_add:
            added.append(visit)
        else:
            return []

    return added if matched == len(visits) else []


# The most main road a detour back to a stop can be driven instead of.
MAX_LEFT_OUT_LENGTH = 1000  # meters


def _rejoin_by(
    path: Sequence[GraphKey],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
) -> list[int]:
    """For each index, how far on a detour can rejoin the path and only leave out ways it can do without.

    Those have no stop, and are driven at another time too, so each member way is still driven.
    """
    times_driven: dict[ElementId, int] = {}
    for key in path:
        times_driven[key.way_id] = times_driven.get(key.way_id, 0) + 1

    result = []
    for start in range(len(path) - 1):
        end = start
        length = 0.0
        left_out: dict[ElementId, int] = {}
        while end + 2 < len(path):
            way_id = path[end + 1].way_id
            length += ways[way_id].length
            left_out[way_id] = left_out.get(way_id, 0) + 1
            if length > MAX_LEFT_OUT_LENGTH or way_id in id_sorted_bus_map or left_out[way_id] >= times_driven[way_id]:
                break
            end += 1
        result.append(end)

    return result


# The most time spent rearranging the route to follow the mapper's stop order.
FOLLOW_STOP_PLAN_TIME = 0.5  # seconds; with MAX_SEARCH_TIME, must stay below the request timeout in main.py


def follow_stop_plan(
    best_path: BestPath,
    graph: dict[GraphKey, GraphValue],
    ways: dict[ElementId, FetchRelationElement],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    plan: Sequence[ElementId],
    moved: Collection[int] = (),
) -> BestPath:
    """Drive the loops of the route on the passes that serve the stops in the mapper's order.

    A route often goes through one point more than once - into a village and out again -
    and a loop off that point, like a lane the bus runs up and back down, can be driven on
    any of those passes. The search has no reason to prefer one: through Worton, the lane
    to Marston can be served on the way in or on the way out. Moving a loop to another pass
    drives the same ways and serves the same stops; only the order they come in changes,
    and the order is what the mapper set.

    A loop can be joined at any point on it: through Stewarton, the block that is lapped
    from Avenue Street at the end of the route can be lapped from The Cross instead, half
    way along it.

    A loop brings all of its stops with it, and the mapper may have moved only some of them.
    So `moved`, the indexes in the plan of the visits they moved, are put in their places
    first, even where the rest of a loop then ends up away from where the plan still has it.

    The mapper can also have the bus serve a stop again later on. The search drives a loop to
    a stop once, as a second time gains it nothing: into Kirkwall Airport on the way out, and
    past it on the way back. Where the plan has the stop again, the bus is sent round again.
    """
    if not plan:
        return best_path

    deadline = time.monotonic() + FOLLOW_STOP_PLAN_TIME
    # a plain dict: compiled, Cython rejects a Counter for a `dict` annotation
    repeats = dict(Counter(plan))

    def joins(before: GraphKey, after: GraphKey) -> bool:
        return after in graph[before._replace(is_start=not before.is_start)].connected_to

    def cost_of(path: Sequence[GraphKey]) -> tuple[int, int]:
        visits = planned_stop_visits(path, ways, id_sorted_bus_map, repeats)
        return moves_not_met(plan, moved, visits), stops_out_of_order(plan, visits)

    path = best_path.path
    current = cost_of(path)

    def with_visit_added(path: tuple[GraphKey, ...]) -> tuple[tuple[int, int], tuple[GraphKey, ...]] | None:
        """The path sent back to a stop where the plan has it again, by the shortest way there is, and its cost.

        The detour can serve other stops the plan has again. One that has them all where the
        plan does comes first, however much longer it is than one that only has some.
        """
        visits = planned_stop_visits(path, ways, id_sorted_bus_map, repeats)
        to_add = visits_to_add(plan, visits)
        if not to_add:
            return None

        cost = cost_of(path)
        rejoin_by = _rejoin_by(path, ways, id_sorted_bus_map)
        partly: tuple[tuple[int, int], tuple[GraphKey, ...]] | None = None

        for stop_id in to_add:
            places = [
                (*place, entry)
                for entry in graph
                if any(b.bus_stop_collection.best.id == stop_id for b in get_bus_stops_at(entry, id_sorted_bus_map)[0])
                for place in finder.places(path, entry, rejoin_by)
            ]
            for _, start, end, leave, rejoin, entry in sorted(places, key=lambda place: place[0]):
                if time.monotonic() >= deadline:
                    return partly
                candidate = (*path[: start + 1], *finder.detour(entry, leave, rejoin), *path[end + 1 :])
                candidate_visits = planned_stop_visits(candidate, ways, id_sorted_bus_map, repeats)
                added = _visits_added(visits, candidate_visits, to_add)
                if not added:
                    continue
                candidate_cost = cost_of(candidate)
                if candidate_cost[0] > cost[0] or candidate_cost[1] >= cost[1]:
                    continue
                if candidate_cost[1] == cost[1] - len(added):
                    return candidate_cost, candidate
                if partly is None or candidate_cost < partly[0]:
                    partly = candidate_cost, candidate

        return partly

    finder = DetourFinder(graph, ways)

    while any(current) and time.monotonic() < deadline:
        if (added := with_visit_added(path)) is not None:
            current, path = added
            continue

        # how many ways with a stop come before each index; a loop without one cannot change the order
        stop_ways_before = [0]
        for key in path:
            stop_ways_before.append(stop_ways_before[-1] + (key.way_id in id_sorted_bus_map))

        # the indexes of the ways the route leaves each point by
        passes: dict[tuple[float, float], list[int]] = {}
        for index, key in enumerate(path[:-1]):
            passes.setdefault(_exit_point(key, ways), []).append(index)

        best: tuple[tuple[int, int], tuple[GraphKey, ...]] | None = None
        # a loop sharing a stretch with the route makes the same route from each point along it
        tried: set[tuple[GraphKey, ...]] = {path}

        for start, end in chain.from_iterable(combinations(indexes, 2) for indexes in passes.values()):
            if time.monotonic() >= deadline:
                break
            # the loop is path[start + 1 : end + 1], leaving the point and coming back to it
            if stop_ways_before[end + 1] == stop_ways_before[start + 1]:
                continue
            # without it, the way after it has to follow straight on from the way before it
            if not joins(path[start], path[end + 1]):
                continue

            # driven from another point on it, the loop runs on from its last way to its first
            closes = joins(path[end], path[start + 1])

            for last in range(start + 1, end + 1):
                if last != end and not closes:
                    continue

                loop = (*path[last + 1 : end + 1], *path[start + 1 : last + 1])

                for other in passes[_exit_point(path[last], ways)]:
                    if start <= other <= end:
                        continue
                    if not (joins(path[other], loop[0]) and joins(loop[-1], path[other + 1])):
                        continue

                    if other < start:
                        candidate = (*path[: other + 1], *loop, *path[other + 1 : start + 1], *path[end + 1 :])
                    else:
                        candidate = (*path[: start + 1], *path[end + 1 : other + 1], *loop, *path[other + 1 :])

                    if candidate in tried:
                        continue
                    tried.add(candidate)

                    cost = cost_of(candidate)
                    if cost < current and (best is None or cost < best[0]):
                        best = (cost, candidate)

        if best is None:
            break

        current, path = best

    if path is best_path.path:
        return best_path

    return _with_path(best_path, path, ways, id_sorted_bus_map)


def finalize_route(
    best_path: BestPath,
    ways: dict[ElementId, FetchRelationElement],
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
    tags: dict[str, str],
    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]],
    stop_plan: Sequence[StopPlanEntry] = (),
) -> FinalRoute:
    route_ways = tuple(
        FinalRouteWay(
            way=ways[key.way_id],
            reversed_latLngs=not key.is_start,
        )
        for key in best_path.path
    )

    route_latlons_gen = (
        route_way.way.latLngs[::-1] if route_way.reversed_latLngs else route_way.way.latLngs for route_way in route_ways
    )

    route_latlons = tuple(
        chain.from_iterable(latlons if i == 0 else latlons[1:] for i, latlons in enumerate(route_latlons_gen))
    )

    route_latlons_set = set(route_latlons)

    id_collection_map = {collection.best.id: collection for collection in bus_stop_collections}

    route_bus_stops = []

    # a plain dict: compiled, Cython rejects a Counter for a `dict` annotation
    repeats = dict(Counter(entry.id for entry in stop_plan))

    for stop_id in planned_stop_visits(best_path.path, ways, id_sorted_bus_map, repeats):
        collection = id_collection_map[stop_id]

        if collection.stop is not None and collection.stop.latLng not in route_latlons_set:
            collection = replace(collection, stop=None)

        if collection.platform is None and collection.stop is None:
            continue

        route_bus_stops.append(collection)

    return FinalRoute(
        ways=route_ways,
        latLngs=route_latlons,
        busStops=tuple(route_bus_stops),
        tags=tags,
    )


async def calc_bus_route(
    ways_members: dict[ElementId, FetchRelationElement],
    start_way: ElementId,
    end_way: ElementId,
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
    tags: dict[str, str],
    executor: ProcessPoolExecutor,
    n_processes: cython.int,
    driving_side: str = 'right',
    stop_plan: Sequence[StopPlanEntry] = (),
) -> FinalRoute:
    with print_run_time('Sorting bus stops'):
        sorted_buses = sort_bus_on_path(bus_stop_collections, ways_members.values(), driving_side)

    id_sorted_bus_map: dict[ElementId, list[SortedBusEntry]] = {}

    for sorted_bus in sorted_buses:
        id_sorted_bus_map.setdefault(sorted_bus.neighbor_id, []).append(sorted_bus)

    with print_run_time('Building graph'):
        graph = build_graph(ways_members)

    with print_run_time('Calculating route'):
        best_path = await modified_dfs(
            graph,
            ways_members,
            start_way,
            end_way,
            id_sorted_bus_map,
            executor,
            n_processes,
        )

    with print_run_time('Inserting skipped detours'):
        best_path = insert_skipped_detours(best_path, graph, ways_members, id_sorted_bus_map)

    with print_run_time('Dropping redundant loops'):
        best_path = drop_redundant_loops(best_path, graph, ways_members, id_sorted_bus_map)

    if stop_plan:
        with print_run_time('Following the stop order'):
            # a stop taken off the route since the mapper arranged them has no place to be put in
            member_ids = {collection.best.id for collection in bus_stop_collections}
            entries = [entry for entry in stop_plan if entry.id in member_ids]
            plan = [entry.id for entry in entries]
            moved = [i for i, entry in enumerate(entries) if entry.moved]
            best_path = follow_stop_plan(best_path, graph, ways_members, id_sorted_bus_map, plan, moved)

    return finalize_route(best_path, ways_members, bus_stop_collections, tags, id_sorted_bus_map, stop_plan)
