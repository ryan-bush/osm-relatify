"""A route mapped before PTv2, converted into a relation for each direction."""

import asyncio

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
import overpass as overpass_module
from models.bounding_box import BoundingBox
from models.download_history import DownloadHistory
from overpass import Overpass, QueryRelationResult
from ptv2_conversion import conversion_tags, make_conversion, outbound_relation, return_relation, return_tags
from user_session import require_user_details

_CLIENT = TestClient(main.app)
main.app.dependency_overrides[require_user_details] = lambda: {'display_name': 'tester'}

OLD_TAGS = {'type': 'route', 'route': 'bus', 'ref': '9', 'name': 'Bus 9: A <=> B', 'from': 'A', 'to': 'B'}
NEW_TAGS = {**OLD_TAGS, 'name': 'Bus 9: A => B', 'public_transport:version': '2'}


def _members(*members):
    return [{'type': t, 'ref': r, 'role': role} for t, r, role in members]


def _refs(relation, type):
    return [m['ref'] for m in relation['members'] if m['type'] == type]


OLD_MEMBERS = _members(
    ('node', 1, 'forward_stop'),
    ('node', 2, 'backward_stop'),
    ('node', 3, 'stop'),
    ('way', 10, ''),
    ('way', 11, 'forward'),
    ('way', 12, 'backward'),
    ('way', 13, ''),
)


class TestConversion:
    def test_a_ptv2_route_needs_none(self):
        assert make_conversion({'tags': NEW_TAGS, 'members': []}) is None

    @pytest.mark.parametrize('version', [None, '1'])
    def test_any_other_does(self, version):
        tags = OLD_TAGS if version is None else {**OLD_TAGS, 'public_transport:version': version}
        conversion = make_conversion({'tags': tags, 'members': OLD_MEMBERS})
        assert conversion.members == OLD_MEMBERS
        assert conversion.tags == {'public_transport:version': '2', 'name': 'Bus 9: A => B'}

    @pytest.mark.parametrize('arrow', ['<=>', '<->', '↔', ' <==> '])
    def test_a_name_running_both_ways_is_made_to_run_one(self, arrow):
        assert conversion_tags({'name': f'A{arrow}B'})['name'] == 'A => B'

    def test_a_name_that_does_not_is_left_alone(self):
        assert 'name' not in conversion_tags({'name': 'Bus 9'})


class TestLooksOneWay:
    def _one_way(self, *members, **tags):
        return make_conversion({'tags': tags, 'members': _members(*members)}).oneWay

    @pytest.mark.parametrize('name', ['106 Slough → Chalfont', 'Bus 9: A => B', 'A->B', 'A --> B'])
    def test_by_a_name_with_one_arrow(self, name):
        assert self._one_way(('way', 1, 'forward'), ('way', 2, 'backward'), name=name)

    @pytest.mark.parametrize('name', ['A <=> B', 'A <-> B', 'A ↔ B', 'A - B', ''])
    def test_not_by_any_other_name(self, name):
        assert not self._one_way(('node', 1, 'platform'), name=name)

    def test_by_where_passengers_only_board(self):
        assert self._one_way(('node', 1, 'platform_entry_only'))

    def test_a_loop_is(self):
        assert self._one_way(roundtrip='yes')

    def test_not_with_stops_for_each_direction(self):
        assert not self._one_way(('node', 1, 'forward_stop'), ('node', 2, 'backward_stop'), name='A => B')


class TestOutbound:
    def test_stops_only_served_on_the_way_back_are_left_out(self):
        assert _refs(outbound_relation({'members': OLD_MEMBERS}), 'node') == [1, 3]

    @pytest.mark.parametrize('roles', [('forward', 'backward'), ('backward:stop', 'stop')])
    def test_a_stop_served_both_ways_is_kept(self, roles):
        members = _members(*(('node', 1, role) for role in roles))
        assert set(_refs(outbound_relation({'members': members}), 'node')) == {1}


class TestReturn:
    def _return(self, outbound_ways, members=OLD_MEMBERS):
        outbound = {'tags': NEW_TAGS, 'members': _members(*(('way', w, '') for w in outbound_ways))}
        return return_relation(outbound, members)

    def test_it_runs_from_the_far_end_back(self):
        ways = _refs(self._return([10, 11, 13]), 'way')
        assert (ways[0], ways[-1]) == (13, 10)

    def test_it_takes_the_ways_the_outbound_did_not(self):
        ways = _refs(self._return([10, 11, 13]), 'way')
        assert sorted(ways) == [10, 11, 12, 13]

    def test_the_rest_of_a_way_the_outbound_split_is_kept(self):
        assert 99 in _refs(self._return([10, 99, 11, 13]), 'way')

    def test_stops_only_served_on_the_way_out_are_left_out(self):
        assert _refs(self._return([10, 11, 13]), 'node') == [2, 3]


class TestReturnTags:
    def test_the_ends_are_swapped(self):
        tags = return_tags({**NEW_TAGS, 'via': 'C; D'})
        assert (tags['from'], tags['to'], tags['via'], tags['name']) == ('B', 'A', 'D;C', 'Bus 9: B => A')

    def test_one_place_can_be_named_after_the_other(self):
        tags = return_tags({'from': 'Swindon', 'to': 'Swindon Hospital', 'name': '1: Swindon => Swindon Hospital'})
        assert tags['name'] == '1: Swindon Hospital => Swindon'

    def test_a_name_without_both_ends_is_left_alone(self):
        assert return_tags({'from': 'A', 'to': 'B', 'name': 'Line A'})['name'] == 'Line A'

    def test_an_end_that_is_not_known_is_not_made_up(self):
        assert return_tags({'from': 'A'}) == {'to': 'A'}


class FakeOsm:
    def __init__(self, tags):
        self.relation = {'type': 'relation', 'id': 1, 'tags': tags, 'members': OLD_MEMBERS, 'timestamp': 'T'}

    async def get_relation(self, relation_id, json=True, fresh=False):  # noqa: ARG002
        self.fresh = fresh
        return self.relation

    async def get_relations(self, relation_ids, json=True):  # noqa: ARG002
        return []

    async def get_parent_relations(self, type, id):  # noqa: ARG002
        return [{'type': 'relation', 'id': 100, 'tags': {'type': 'route_master', 'ref': '9'}, 'members': []}]


class FakeOverpass:
    async def query_relation(self, **kwargs):
        self.asked = kwargs
        return QueryRelationResult(
            bounds=BoundingBox(minlat=51.5, minlon=-1.9, maxlat=51.6, maxlon=-1.8),
            download_hist=DownloadHistory(session='s', history=((),)),
            download_triggers={},
            ways={},
            id_map={},
            bus_stop_collections=(),
            stop_areas=[],
            driving_side='left',
            route_master_candidates=[],
        )


@pytest.fixture
def query(monkeypatch):
    def run(tags, **body):
        overpass = FakeOverpass()
        overpass.osm = FakeOsm(tags)
        monkeypatch.setattr(main, '_OSM', overpass.osm)
        monkeypatch.setattr(main, '_OVERPASS', overpass)
        monkeypatch.setattr(main, 'NAPTAN_ENABLED', False)
        monkeypatch.setattr(main, 'find_start_stop_ways', lambda *_: (None, None))
        return _CLIENT.post('/query', json=body), overpass

    return run


class TestQuery:
    def test_an_older_route_loads_with_what_converting_it_takes(self, query):
        response, _ = query(OLD_TAGS, relationId=1)
        body = response.json()
        # as OSM has them, being what the edits are compared with when uploading
        assert body['tags'] == OLD_TAGS
        assert body['conversion']['tags']['public_transport:version'] == '2'
        assert body['conversion']['members'] == OLD_MEMBERS

    def test_a_ptv2_route_loads_without(self, query):
        assert query(NEW_TAGS, relationId=1)[0].json()['conversion'] is None

    def test_an_older_route_is_converted_before_it_is_duplicated(self, query):
        response, _ = query(OLD_TAGS, duplicateFrom=1)
        assert response.status_code == 400
        assert 'not PTv2' in response.json()['detail']

    def test_the_return_is_downloaded_by_its_own_ways(self, query):
        response, overpass = query(NEW_TAGS, duplicateFrom=1, returnMembers=OLD_MEMBERS)
        body = response.json()
        assert (body['tags']['from'], body['tags']['to']) == ('B', 'A')
        assert body['conversion'] is None
        assert overpass.asked['way_ids'] == (13, 12, 11, 10)
        assert overpass.asked['data_since'] == 'T'
        # the relation was uploaded a moment ago, and a copy cached before that is not PTv2
        assert overpass.osm.fresh is True

    def test_the_return_is_offered_the_outbounds_route_master(self, query):
        body = query(NEW_TAGS, duplicateFrom=1, returnMembers=OLD_MEMBERS)[0].json()
        assert body['routeMasters'] == []
        assert [master['id'] for master in body['routeMasterCandidates']] == [100]


def test_map_data_older_than_the_last_upload_is_refused(monkeypatch):
    async def post(query, timeout):  # noqa: ARG001
        return httpx.Response(200, json={'osm3s': {'timestamp_osm_base': '2026-01-01T00:00:00Z'}, 'elements': [{'id': 1}]})

    monkeypatch.setattr(overpass_module, 'overpass_post', post)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            Overpass().query_relation(1, None, None, 'bus', way_ids=(1,), data_since='2026-01-01T00:05:00Z')
        )

    assert exc_info.value.status_code == 503
