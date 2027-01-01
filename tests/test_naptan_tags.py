import asyncio

import pytest
import xmltodict
from fastapi import HTTPException
from pydantic import ValidationError

from main import PostDownloadOsmChangeModel
from models.element_id import ElementId
from models.fetch_relation import FetchRelationBusStop, FetchRelationBusStopCollection, PublicTransport
from models.final_route import FinalRoute
from models.naptan_stop import NaptanStop
from models.relation_member import RelationMember
from naptan import match_stops
from naptan_tags import (
    StopTagAddition,
    apply_stop_tags,
    build_tag_addition_elements,
    differing_tags,
    missing_tags,
)
from relation_builder import build_osm_change

NAPTAN_TAGS = {
    'name': 'Union Grove',
    'ref': '23234375',
    'local_ref': 'A',
    'naptan:AtcoCode': '639000011',
    'naptan:NaptanCode': '23234375',
    'naptan:CommonName': 'Union Grove',
    'naptan:Indicator': 'Stop A',
    'naptan:Street': 'Union Grove',
    'naptan:Bearing': 'SW',
    'naptan:verified': 'no',
}


def test_only_missing_tags_are_offered():
    osm_tags = {'name': 'Union Grove Road', 'ref': '999', 'naptan:Street': ' '}

    assert missing_tags(osm_tags, NAPTAN_TAGS) == {
        'local_ref': 'A',
        'naptan:AtcoCode': '639000011',
        'naptan:NaptanCode': '23234375',
        'naptan:CommonName': 'Union Grove',
        'naptan:Indicator': 'Stop A',
        'naptan:Street': 'Union Grove',
        'naptan:Bearing': 'SW',
    }


def test_a_stop_without_a_name_is_offered_naptans():
    offered = missing_tags({}, NAPTAN_TAGS)

    assert offered['name'] == 'Union Grove'


def test_verified_is_never_offered():
    assert 'naptan:verified' not in missing_tags({}, NAPTAN_TAGS)


def test_an_unmarked_stop_is_offered_its_stop_type():
    assert missing_tags({}, {'naptan:BusStopType': 'CUS'}) == {'naptan:BusStopType': 'CUS'}


POLELESS = {'physically_present': 'no', 'flag': 'no'}


def test_poleless_tags_are_not_among_those_offered_together():
    assert missing_tags({}, POLELESS) == {}
    assert differing_tags({'flag': 'yes'}, POLELESS) == {}


# about 25 m apart, either side of a road
NORTH_SIDE = (57.14120, -2.11750)
SOUTH_SIDE = (57.14098, -2.11750)


def _naptan(code, lat_lng, local_ref=None):
    tags = {**NAPTAN_TAGS, 'naptan:AtcoCode': code}
    if local_ref:
        tags['local_ref'] = local_ref
    else:
        tags.pop('local_ref')
    return NaptanStop(atcoCode=code, name='Union Grove', indicator='', latLng=lat_lng, tags=tags)


def _osm_stop(id, lat_lng, tags, public_transport=PublicTransport.PLATFORM):
    return FetchRelationBusStop(
        id=ElementId(id),
        type='node',
        member=True,
        latLng=lat_lng,
        tags={'name': 'Union Grove', **tags},
        name='Union Grove',
        groupName='',
        highway='bus_stop',
        public_transport=public_transport,
    )


def _platform(id, lat_lng, tags):
    return FetchRelationBusStopCollection(platform=_osm_stop(id, lat_lng, tags), stop=None)


def _suggestions(naptan_stops, collections):
    return {s.id: (s.atcoCode, s.tags) for s in match_stops(naptan_stops, collections).tag_suggestions}


def test_a_stop_matched_by_code_is_offered_what_it_lacks():
    suggestions = _suggestions(
        [_naptan('A', NORTH_SIDE)],
        [_platform('1', NORTH_SIDE, {'naptan:AtcoCode': 'A', 'naptan:Bearing': 'SW'})],
    )

    atco_code, tags = suggestions['1']
    assert atco_code == 'A'
    assert 'naptan:AtcoCode' not in tags
    assert 'naptan:Bearing' not in tags
    assert tags['naptan:NaptanCode'] == '23234375'


def test_a_fully_tagged_stop_gets_no_suggestion():
    complete = {key: value for key, value in NAPTAN_TAGS.items() if key != 'local_ref'} | {'naptan:AtcoCode': 'A'}

    assert _suggestions([_naptan('A', NORTH_SIDE)], [_platform('1', NORTH_SIDE, complete)]) == {}


def test_an_unambiguous_name_match_is_offered_the_code():
    suggestions = _suggestions([_naptan('A', NORTH_SIDE)], [_platform('1', (57.14125, -2.11750), {})])

    assert suggestions['1'][1]['naptan:AtcoCode'] == 'A'


def test_an_unnamed_stop_beside_a_naptan_stop_is_offered_its_name():
    collection = _platform('1', (57.14125, -2.11750), {})
    collection.platform.tags.pop('name')

    matches = match_stops([_naptan('A', NORTH_SIDE)], [collection])

    assert matches.unmapped == []
    [suggestion] = matches.tag_suggestions
    assert suggestion.tags['name'] == 'Union Grove'
    assert suggestion.tags['naptan:AtcoCode'] == 'A'


def test_a_wrongly_named_stop_beside_a_naptan_stop_is_offered_the_right_name():
    collection = _platform('1', (57.14125, -2.11750), {})
    collection.platform.tags['name'] = 'Capel Hebron'

    matches = match_stops([_naptan('A', NORTH_SIDE)], [collection])

    assert matches.unmapped == []
    [suggestion] = matches.tag_suggestions
    assert suggestion.differing == {'name': 'Union Grove'}
    assert suggestion.tags['naptan:AtcoCode'] == 'A'


def test_twins_across_the_road_without_letters_get_no_codes():
    suggestions = _suggestions(
        [_naptan('A', NORTH_SIDE), _naptan('B', SOUTH_SIDE)],
        [_platform('1', NORTH_SIDE, {}), _platform('2', SOUTH_SIDE, {})],
    )

    assert suggestions == {}


def test_twins_told_apart_by_their_letters_get_their_own_codes():
    suggestions = _suggestions(
        [_naptan('A', NORTH_SIDE, 'A'), _naptan('B', SOUTH_SIDE, 'B')],
        [_platform('1', SOUTH_SIDE, {'local_ref': 'A'}), _platform('2', NORTH_SIDE, {'local_ref': 'B'})],
    )

    assert suggestions['1'][0] == 'A'
    assert suggestions['2'][0] == 'B'


def test_a_stop_with_an_old_code_is_not_given_a_new_one():
    suggestions = _suggestions(
        [_naptan('NEW', NORTH_SIDE, 'A')], [_platform('1', NORTH_SIDE, {'naptan:AtcoCode': 'OLD', 'local_ref': 'A'})]
    )

    assert suggestions == {}


def test_a_stop_carrying_two_codes_is_left_alone():
    suggestions = _suggestions(
        [_naptan('A', NORTH_SIDE), _naptan('B', SOUTH_SIDE)],
        [_platform('1', NORTH_SIDE, {'naptan:AtcoCode': 'A;B'})],
    )

    assert suggestions == {}


def test_a_lone_stop_position_is_not_tagged():
    collection = FetchRelationBusStopCollection(
        platform=None,
        stop=_osm_stop('1', NORTH_SIDE, {'naptan:AtcoCode': 'A'}, PublicTransport.STOP_POSITION),
    )

    assert _suggestions([_naptan('A', NORTH_SIDE)], [collection]) == {}


def _element(tags, id='42'):
    return {
        '@id': id,
        '@version': '3',
        '@lat': '57.1',
        '@lon': '-2.1',
        'tag': [{'@k': k, '@v': v} for k, v in tags.items()],
    }


def _tags_of(element):
    tag = element['tag']
    return {t['@k']: t['@v'] for t in (tag if isinstance(tag, list) else [tag])}


def test_missing_tags_are_added_and_existing_ones_kept():
    element = _element({'highway': 'bus_stop', 'name': 'Union Grove'})

    assert apply_stop_tags(element, 'node/42', {'naptan:AtcoCode': 'A', 'naptan:Bearing': 'SW'}, {})
    assert _tags_of(element) == {
        'highway': 'bus_stop',
        'name': 'Union Grove',
        'naptan:AtcoCode': 'A',
        'naptan:Bearing': 'SW',
    }


def test_tags_someone_already_added_are_skipped():
    element = _element({'naptan:AtcoCode': 'A'})

    assert not apply_stop_tags(element, 'node/42', {'naptan:AtcoCode': 'A'}, {})


def test_a_tag_given_another_value_since_loading_is_a_conflict():
    element = _element({'naptan:Bearing': 'NE'})

    with pytest.raises(HTTPException) as e:
        apply_stop_tags(element, 'node/42', {'naptan:Bearing': 'SW', 'naptan:AtcoCode': 'A'}, {})

    assert e.value.status_code == 409
    assert 'naptan:Bearing' in e.value.detail
    assert _tags_of(element) == {'naptan:Bearing': 'NE'}


class FakeOpenStreetMap:
    def __init__(self, nodes=(), ways=()):
        self.nodes = {n['@id']: n for n in nodes}
        self.ways = {w['@id']: w for w in ways}
        self.requested = []

    async def get_nodes(self, ids, *, json=True):
        assert not json
        self.requested.append(('node', tuple(ids)))
        return [self.nodes[i] for i in ids]

    async def get_ways(self, ids, *, json=True):
        assert not json
        self.requested.append(('way', tuple(ids)))
        return [self.ways[i] for i in ids]


def _build_elements(additions, osm):
    return asyncio.run(build_tag_addition_elements(additions, osm))


def test_elements_are_fetched_per_type_and_only_changed_ones_returned():
    osm = FakeOpenStreetMap(
        nodes=[_element({}, '1'), _element({'naptan:AtcoCode': 'B'}, '2')],
        ways=[_element({}, '3')],
    )

    elements = _build_elements(
        [
            StopTagAddition(type='node', id=1, tags={'naptan:AtcoCode': 'A'}),
            StopTagAddition(type='node', id=2, tags={'naptan:AtcoCode': 'B'}),
            StopTagAddition(type='way', id=3, tags={'naptan:AtcoCode': 'C'}),
        ],
        osm,
    )

    assert [(element_type, element['@id']) for element_type, element in elements] == [('node', '1'), ('way', '3')]
    assert sorted(osm.requested) == [('node', ('1', '2')), ('way', ('3',))]


def test_nothing_is_fetched_without_additions():
    assert _build_elements([], None) == []


def test_only_naptan_keys_can_be_added():
    with pytest.raises(HTTPException) as e:
        _build_elements(
            [StopTagAddition(type='node', id=1, tags={'shelter': 'yes', 'highway': 'no'})], FakeOpenStreetMap()
        )

    assert e.value.status_code == 400
    assert 'highway, shelter' in e.value.detail


def test_the_same_stop_twice_is_rejected():
    addition = StopTagAddition(type='node', id=1, tags={'naptan:AtcoCode': 'A'})

    with pytest.raises(HTTPException):
        _build_elements([addition, addition], FakeOpenStreetMap(nodes=[_element({}, '1')]))


@pytest.mark.parametrize('overrides', [{'type': 'relation'}, {'id': 0}, {'id': -1}])
def test_relations_and_new_elements_cannot_be_tagged_this_way(overrides):
    with pytest.raises(ValidationError):
        StopTagAddition(**{'type': 'node', 'id': 1, 'tags': {}, **overrides})


def _route(members):
    return FinalRoute(
        ways=(),
        latLngs=(),
        busStops=(),
        tags={'type': 'route', 'route': 'bus', 'public_transport:version': '2'},
        extraWaysToUpdate=(),
        members=tuple(members),
        warnings=(),
    )


def test_tagged_stops_are_modified_in_the_changeset():
    osm = FakeOpenStreetMap(nodes=[{**_element({'highway': 'bus_stop'}, '42'), '@user': 'someone', '@uid': '1'}])

    xml = asyncio.run(
        build_osm_change(
            None,
            _route([RelationMember(id='42', type='node', role='platform')]),
            include_changeset_id=False,
            overpass=None,
            osm=osm,
            tags_edited={'type': 'route', 'route': 'bus', 'public_transport:version': '2'},
            tag_additions=[StopTagAddition(type='node', id=42, tags={'naptan:AtcoCode': 'A'})],
        )
    ).xml
    node = xmltodict.parse(xml)['osmChange']['modify']['node']

    assert node['@id'] == '42'
    assert node['@version'] == '3'
    assert '@user' not in node
    assert _tags_of(node) == {'highway': 'bus_stop', 'naptan:AtcoCode': 'A'}


def test_a_split_way_cannot_also_be_tagged():
    route = _route([RelationMember(id='7_1_2', type='way', role=''), RelationMember(id='7_2_2', type='way', role='')])

    with pytest.raises(HTTPException) as e:
        asyncio.run(
            build_osm_change(
                None,
                route,
                include_changeset_id=False,
                overpass=None,
                osm=None,
                tag_additions=[StopTagAddition(type='way', id=7, tags={'naptan:AtcoCode': 'A'})],
            )
        )

    assert e.value.status_code == 400


def _model(**kwargs):
    return PostDownloadOsmChangeModel(relationId=7, route={}, tags={'name': 'Bus 12'}, **kwargs)


def test_comment_and_source_mention_tagged_stops():
    model = _model(
        naptanTagAdditions=[StopTagAddition(type='node', id=1, tags={}), StopTagAddition(type='node', id=2, tags={})]
    )

    tags = model.make_changeset_tags()

    assert tags['comment'] == 'Updated route: Bus 12, #7; added NaPTAN tags to 2 bus stops'
    assert tags['source'] == 'NaPTAN'


class TestDifferingTags:
    def test_reports_a_value_naptan_disagrees_with(self):
        osm = {'name': 'High Street', 'naptan:Bearing': 'NE'}
        naptan = {'name': 'High Street (Market Square)', 'naptan:Bearing': 'NE'}

        assert differing_tags(osm, naptan) == {'name': 'High Street (Market Square)'}

    def test_a_tag_the_stop_lacks_is_a_fill_not_a_disagreement(self):
        assert differing_tags({}, {'naptan:Bearing': 'NE'}) == {}

    def test_a_tag_naptan_lacks_is_not_a_disagreement(self):
        assert differing_tags({'naptan:Bearing': 'NE'}, {}) == {}

    def test_matching_values_are_not_reported(self):
        assert differing_tags({'ref': 'brimjdg'}, {'ref': 'brimjdg'}) == {}

    def test_whitespace_alone_is_not_a_disagreement(self):
        assert differing_tags({'ref': ' brimjdg '}, {'ref': 'brimjdg'}) == {}

    def test_keys_naptan_has_no_say_over_are_ignored(self):
        # the mapper's own survey, which NaPTAN has no say over
        assert differing_tags({'shelter': 'yes'}, {'shelter': 'no'}) == {}

    def test_reports_several_at_once(self):
        osm = {'name': 'High St', 'local_ref': 'A', 'naptan:Street': 'High Street'}
        naptan = {'name': 'High Street', 'local_ref': 'B', 'naptan:Street': 'High Street'}

        assert differing_tags(osm, naptan) == {'name': 'High Street', 'local_ref': 'B'}

    def test_a_letter_spelled_out_is_not_a_difference(self):
        osm = {'name': 'Public Transport Interchange', 'local_ref': 'Bay 1'}
        naptan = {'name': 'Public Transport Interchange', 'local_ref': '1'}

        assert differing_tags(osm, naptan) == {}

    def test_a_name_in_other_capitals_is_not_a_difference(self):
        osm = {'name': 'Police HQ', 'naptan:CommonName': 'POLICE HQ', 'naptan:Street': 'High Street'}
        naptan = {'name': 'Police Hq', 'naptan:CommonName': 'Police Hq', 'naptan:Street': 'HIGH STREET'}

        assert differing_tags(osm, naptan) == {}

    def test_a_code_in_other_capitals_is_still_a_difference(self):
        assert differing_tags({'naptan:NaptanCode': 'BSTJADA'}, {'naptan:NaptanCode': 'bstjada'}) == {
            'naptan:NaptanCode': 'bstjada'
        }


class TestWritableKeys:
    def _addition(self, tags, expected=None):
        return StopTagAddition(type='node', id=42, tags=tags, expected=expected or {})

    def test_a_fillable_key_can_always_be_written(self):
        assert self._addition({'naptan:Bearing': 'NE'}).writable_keys() == {'naptan:Bearing'}

    def test_name_can_be_filled_in(self):
        assert self._addition({'name': 'High Street'}).writable_keys() == {'name'}

    def test_other_keys_cannot_be_written(self):
        assert self._addition({'highway': 'no'}).writable_keys() == set()

    def test_a_poleless_stop_can_only_be_marked_as_such(self):
        assert self._addition(POLELESS).writable_keys() == set(POLELESS)
        assert self._addition({'physically_present': 'yes', 'flag': 'yes'}).writable_keys() == set()

    def test_name_can_be_written_as_an_accepted_replacement(self):
        addition = self._addition({'name': 'High Street'}, {'name': 'High St'})
        assert addition.writable_keys() == {'name'}


class TestApplyStopTags:
    def _element(self, tags):
        return {'tag': [{'@k': k, '@v': v} for k, v in tags.items()]}

    def test_replaces_a_value_the_mapper_accepted(self):
        element = self._element({'name': 'High St'})

        assert apply_stop_tags(element, 'node/42', {'name': 'High Street'}, {'name': 'High St'})
        assert {t['@k']: t['@v'] for t in element['tag']} == {'name': 'High Street'}

    def test_a_value_changed_since_is_a_conflict(self):
        # someone renamed the stop while the mapper was deciding
        element = self._element({'name': 'Market Square'})

        with pytest.raises(HTTPException) as e:
            apply_stop_tags(element, 'node/42', {'name': 'High Street'}, {'name': 'High St'})

        assert e.value.status_code == 409
        assert 'name' in e.value.detail

    def test_a_value_already_changed_to_what_we_want_is_not_a_conflict(self):
        element = self._element({'name': 'High Street'})

        assert not apply_stop_tags(element, 'node/42', {'name': 'High Street'}, {'name': 'High St'})

    def test_a_fill_and_a_replacement_together(self):
        element = self._element({'name': 'High St'})
        written = apply_stop_tags(
            element,
            'node/42',
            {'name': 'High Street', 'naptan:Bearing': 'NE'},
            {'name': 'High St'},
        )

        assert written
        assert {t['@k']: t['@v'] for t in element['tag']} == {'name': 'High Street', 'naptan:Bearing': 'NE'}

    def test_the_stop_keeps_the_tags_nobody_touched(self):
        element = self._element({'name': 'High St', 'shelter': 'yes'})
        apply_stop_tags(element, 'node/42', {'name': 'High Street'}, {'name': 'High St'})

        assert {t['@k']: t['@v'] for t in element['tag']}['shelter'] == 'yes'


def test_an_accepted_replacement_reaches_the_element():
    osm = FakeOpenStreetMap(nodes=[_element({'name': 'High St'}, '1')])
    addition = StopTagAddition(type='node', id=1, tags={'name': 'High Street'}, expected={'name': 'High St'})

    [(element_type, element)] = _build_elements([addition], osm)

    assert element_type == 'node'
    assert _tags_of(element)['name'] == 'High Street'


def test_a_name_filled_into_an_unnamed_stop_reaches_the_element():
    osm = FakeOpenStreetMap(nodes=[_element({}, '1')])
    addition = StopTagAddition(type='node', id=1, tags={'name': 'High Street'})

    [(_, element)] = _build_elements([addition], osm)

    assert _tags_of(element)['name'] == 'High Street'


def test_a_name_filled_into_a_stop_named_since_is_a_conflict():
    osm = FakeOpenStreetMap(nodes=[_element({'name': 'Market Square'}, '1')])
    addition = StopTagAddition(type='node', id=1, tags={'name': 'High Street'})

    with pytest.raises(HTTPException) as e:
        _build_elements([addition], osm)

    assert e.value.status_code == 409


def test_a_replacement_the_stop_has_since_changed_is_a_conflict():
    osm = FakeOpenStreetMap(nodes=[_element({'name': 'Market Square'}, '1')])
    addition = StopTagAddition(type='node', id=1, tags={'name': 'High Street'}, expected={'name': 'High St'})

    with pytest.raises(HTTPException) as e:
        _build_elements([addition], osm)

    assert e.value.status_code == 409


class TestEditedByHand:
    """
    What the mapper types into the stop form, as against what NaPTAN offers them.

    The two write different things and arrive by the same route, so the payload says
    which it is. Everything the mapper writes is still checked against the value the
    form was showing them.
    """

    def _addition(self, tags, expected=None):
        return StopTagAddition(type='node', id=42, tags=tags, expected=expected or {}, byHand=set(tags))

    def _element(self, tags):
        return {'tag': [{'@k': k, '@v': v} for k, v in tags.items()]}

    def _tags(self, element):
        return {tag['@k']: tag['@v'] for tag in element['tag']}

    def test_the_form_fields_can_be_written(self):
        addition = self._addition({'name': 'High Street', 'shelter': 'yes', 'bench': 'no', 'local_ref': 'A'})

        assert addition.writable_keys() == {'name', 'shelter', 'bench', 'local_ref'}

    def test_a_name_can_be_filled_in_by_hand(self):
        # unlike NaPTAN, which never fills an empty name in
        assert self._addition({'name': 'High Street'}).writable_keys() == {'name'}

    def test_any_tag_can_be_written_by_hand(self):
        tags = {'highway': 'bus_stop', 'naptan:Bearing': 'NE', 'tactile_paving': 'yes'}

        assert self._addition(tags).writable_keys() == set(tags)

    def test_a_hand_typed_tag_beyond_the_form_is_written(self):
        osm = FakeOpenStreetMap(nodes=[_element({'naptan:verified': 'no'}, '1')])

        [(_, element)] = _build_elements(
            [
                StopTagAddition(
                    type='node',
                    id=1,
                    tags={'naptan:verified': '', 'tactile_paving': 'yes'},
                    expected={'naptan:verified': 'no'},
                    byHand={'naptan:verified', 'tactile_paving'},
                )
            ],
            osm,
        )

        assert self._tags(element) == {'tactile_paving': 'yes'}

    def test_one_stop_can_carry_a_hand_edit_and_a_naptan_fill_at_once(self):
        addition = StopTagAddition(
            type='node',
            id=42,
            tags={'name': 'High Street', 'naptan:Bearing': 'NE'},
            byHand={'name'},
        )

        assert addition.writable_keys() == {'name', 'naptan:Bearing'}

    def test_a_naptan_key_the_mapper_did_not_type_keeps_its_own_rule(self):
        # marked as NaPTAN's, so a shelter is not its to fill in
        addition = StopTagAddition(type='node', id=42, tags={'shelter': 'yes'}, byHand=set())

        assert addition.writable_keys() == set()

    def test_an_emptied_field_takes_the_tag_away(self):
        element = self._element({'name': 'High Street', 'shelter': 'yes'})

        assert apply_stop_tags(element, 'node/42', {'shelter': ''}, {'shelter': 'yes'})
        assert self._tags(element) == {'name': 'High Street'}

    def test_emptying_a_tag_that_is_already_gone_changes_nothing(self):
        element = self._element({'name': 'High Street'})

        assert not apply_stop_tags(element, 'node/42', {'shelter': ''}, {})
        assert self._tags(element) == {'name': 'High Street'}

    def test_taking_away_a_value_that_changed_since_is_a_conflict(self):
        element = self._element({'shelter': 'no'})

        with pytest.raises(HTTPException) as e:
            apply_stop_tags(element, 'node/42', {'shelter': ''}, {'shelter': 'yes'})

        assert e.value.status_code == 409
        assert 'shelter' in e.value.detail

    def test_a_write_and_a_removal_travel_together(self):
        element = self._element({'name': 'High St', 'bench': 'yes'})

        assert apply_stop_tags(element, 'node/42', {'name': 'High Street', 'bench': ''}, {'name': 'High St', 'bench': 'yes'})
        assert self._tags(element) == {'name': 'High Street'}


class TestPlatformTags:
    """highway=bus_stop, public_transport=platform and bus=yes, for a bus stop lacking any."""

    def test_each_platform_tag_can_be_written(self):
        tags = {'highway': 'bus_stop', 'public_transport': 'platform', 'bus': 'yes'}
        addition = StopTagAddition(type='node', id=1, tags=tags)

        assert addition.writable_keys() == {'highway', 'public_transport', 'bus'}

    @pytest.mark.parametrize(
        'tags', [{'public_transport': 'stop_position'}, {'highway': 'platform'}, {'bus': 'no'}]
    )
    def test_no_other_value_can_be_written(self, tags):
        assert StopTagAddition(type='node', id=1, tags=tags).writable_keys() == set()

    def test_any_value_can_be_typed_by_hand(self):
        addition = StopTagAddition(type='node', id=1, tags={'bus': 'no'}, byHand={'bus'})

        assert addition.writable_keys() == {'bus'}

    def test_they_are_not_credited_to_naptan(self):
        model = _model(
            naptanTagAdditions=[
                StopTagAddition(type='node', id=1, tags={'public_transport': 'platform', 'bus': 'yes'})
            ]
        )

        tags = model.make_changeset_tags()

        assert tags['comment'] == 'Updated route: Bus 12, #7; added platform tags to 1 bus stop'
        assert 'source' not in tags

    def test_they_travel_with_naptan_tags_on_the_same_stop(self):
        model = _model(
            naptanTagAdditions=[
                StopTagAddition(type='node', id=1, tags={'bus': 'yes', 'naptan:Bearing': 'NE'}),
                StopTagAddition(type='way', id=2, tags={'highway': 'bus_stop'}),
            ]
        )

        tags = model.make_changeset_tags()

        assert tags['comment'] == (
            'Updated route: Bus 12, #7; added NaPTAN tags to 1 bus stop; added platform tags to 2 bus stops'
        )
        assert tags['source'] == 'NaPTAN'

    def test_a_tag_set_since_is_a_conflict(self):
        element = {'tag': [{'@k': 'bus', '@v': 'no'}]}

        with pytest.raises(HTTPException) as e:
            apply_stop_tags(element, 'node/1', {'bus': 'yes'}, {})

        assert e.value.status_code == 409


def test_the_wordy_naptan_fields_differ_only_in_more_than_capitals():
    osm = {'naptan:Landmark': 'POST OFFICE', 'naptan:AdministrativeAreaRef': '110'}
    naptan = {'naptan:Landmark': 'Post Office', 'naptan:AdministrativeAreaRef': '111', 'naptan:Notes': 'x'}

    assert differing_tags(osm, naptan) == {'naptan:AdministrativeAreaRef': '111'}
    assert missing_tags(osm, naptan) == {'naptan:Notes': 'x'}
