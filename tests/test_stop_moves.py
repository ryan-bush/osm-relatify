import asyncio

import pytest
import xmltodict
from fastapi import HTTPException
from pydantic import ValidationError

from main import PostDownloadOsmChangeModel
from models.final_route import FinalRoute
from models.relation_member import RelationMember
from naptan_tags import StopTagAddition
from relation_builder import build_osm_change
from stop_moves import StopMove

ROUTE_TAGS = {'type': 'route', 'route': 'bus', 'public_transport:version': '2'}


class FakeOpenStreetMap:
    def __init__(self, *nodes):
        self.nodes = {n['@id']: n for n in nodes}

    async def get_nodes(self, ids, *, json=True):
        assert not json
        return [self.nodes[i] for i in ids]


def _node(**overrides):
    return {
        '@id': '42',
        '@version': '3',
        '@user': 'someone',
        '@lat': '51.5000000',
        '@lon': '-0.1000000',
        'tag': [{'@k': 'highway', '@v': 'bus_stop'}],
        **overrides,
    }


def _move(**overrides):
    return StopMove(**{'id': 42, 'lat': 51.50012345, 'lon': -0.1001, 'expectedLat': 51.5, 'expectedLon': -0.1, **overrides})


def _modified(node, moves, **kwargs):
    route = FinalRoute(
        ways=(),
        latLngs=(),
        busStops=(),
        tags=ROUTE_TAGS,
        extraWaysToUpdate=(),
        members=(RelationMember(id='42', type='node', role='platform'),),
        warnings=(),
    )
    xml = asyncio.run(
        build_osm_change(
            None,
            route,
            include_changeset_id=False,
            overpass=None,
            osm=FakeOpenStreetMap(node),
            tags_edited=ROUTE_TAGS,
            stop_moves=moves,
            **kwargs,
        )
    ).xml
    return (xmltodict.parse(xml)['osmChange'].get('modify') or {}).get('node')


def test_a_moved_stop_keeps_everything_but_its_position():
    node = _modified(_node(), [_move()])

    assert (node['@lat'], node['@lon']) == ('51.5001234', '-0.1001000')
    assert node['@version'] == '3'
    assert '@user' not in node
    assert node['tag'] == {'@k': 'highway', '@v': 'bus_stop'}


def test_a_stop_moved_and_tagged_is_modified_once():
    addition = StopTagAddition(type='node', id=42, tags={'naptan:AtcoCode': 'A'})
    node = _modified(_node(), [_move()], tag_additions=[addition])

    # a dict rather than a list: there is only the one
    assert node['@lon'] == '-0.1001000'
    assert {'@k': 'naptan:AtcoCode', '@v': 'A'} in node['tag']


def test_a_stop_someone_else_moved_is_a_conflict():
    with pytest.raises(HTTPException) as e:
        _modified(_node(**{'@lat': '51.6000000'}), [_move()])
    assert e.value.status_code == 409


def test_a_deleted_stop_is_a_conflict():
    node = _node()
    del node['@lat'], node['@lon']
    with pytest.raises(HTTPException) as e:
        _modified(node, [_move()])
    assert e.value.status_code == 409


def test_a_stop_already_there_is_not_modified():
    assert _modified(_node(**{'@lat': '51.5001234', '@lon': '-0.1001000'}), [_move(lat=51.5001234)]) is None


def test_the_same_stop_twice_is_rejected():
    with pytest.raises(HTTPException) as e:
        _modified(_node(), [_move(), _move()])
    assert e.value.status_code == 400


@pytest.mark.parametrize('overrides', [{'id': -1}, {'lat': 91}, {'lon': 181}])
def test_only_stops_in_osm_and_real_positions(overrides):
    with pytest.raises(ValidationError):
        _move(**overrides)


def test_the_comment_counts_moved_stops():
    model = PostDownloadOsmChangeModel(relationId=7, route={}, tags={'name': 'Bus 12'}, stopMoves=[_move()])
    assert model.make_comment() == 'Updated route: Bus 12, #7; moved 1 bus stop'
