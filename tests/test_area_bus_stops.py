"""Bus stops drawn as an area rather than a node, such as way/616643916 in Swansea."""

import asyncio

from models.bounding_box import BoundingBox
from models.fetch_relation import assign_none_members
from overpass import Overpass, build_query

TAGS = {'highway': 'bus_stop', 'public_transport': 'platform', 'bus': 'yes', 'name': 'Swansea Sainsbury'}
AREA_STOP = {'type': 'way', 'id': 616643916, 'center': {'lat': 51.6200074, 'lon': -3.9378033}, 'tags': TAGS}


class _Reply:
    def __init__(self, elements):
        self._elements = elements

    content = b''

    def json(self):
        return {'elements': self._elements}


def _download(monkeypatch):
    async def fake_post(query, query_timeout):  # noqa: ARG001
        if 'out ids bb qt' in query:  # the relation's own bounding box
            bounds = {'minlat': 51.619, 'minlon': -3.939, 'maxlat': 51.621, 'maxlon': -3.936}
            return _Reply([{'id': 1, 'bounds': bounds}])

        count = {'type': 'count'}
        # roads, their nodes, places to turn, then the stops, then the stop areas' three
        return _Reply([count, count, count, AREA_STOP, count, count, count, count, count])

    monkeypatch.setattr('overpass.overpass_post', fake_post)
    return asyncio.run(
        Overpass().query_relation(
            relation_id=616643916, download_hist=None, download_targets=None, route_type='bus'
        )
    )


def test_bus_stops_drawn_as_areas_are_downloaded():
    bb = BoundingBox(minlat=51.6, minlon=-4.0, maxlat=51.7, maxlon=-3.9)

    assert 'nw[highway=bus_stop]' in build_query([bb], [bb], 60, 'bus')


def test_an_area_is_a_platform_at_its_centre(monkeypatch):
    [collection] = _download(monkeypatch).bus_stop_collections

    assert collection.stop is None
    assert collection.platform.nice_id == 'way/616643916'
    assert collection.platform.latLng == (51.6200074, -3.9378033)


def test_an_area_already_in_the_route_is_selected(monkeypatch):
    collections = _download(monkeypatch).bus_stop_collections
    relation = {'members': [{'type': 'way', 'ref': 616643916, 'role': 'platform'}]}

    [collection] = assign_none_members(collections, relation)

    assert collection.platform.member
