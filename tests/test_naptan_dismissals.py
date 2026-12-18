import asyncio

import httpx

from models.element_id import ElementId
from models.fetch_relation import FetchRelationBusStop, FetchRelationBusStopCollection, PublicTransport
from models.final_route import FinalRoute
from models.naptan_stop import NaptanStop, NaptanTagSuggestion
from naptan_dismissals import (
    INACTIVE_SERVED,
    NAME_DIFFERS,
    DismissalStore,
    drop_dismissed_names,
    is_dismissed,
    parse_dismissals,
)
from route_warnings import _check_for_bus_stop_inactive_in_naptan

ATCO = '4680SWA10348'
OSM_POS = (51.572247, -1.7526222)
NAPTAN_POS = (51.57133, -1.75215)


def _item(issue=NAME_DIFFERS, **overrides):
    return {
        'id': f'{ATCO}|{issue}',
        'area': '468',
        'stop': ATCO,
        'issue': issue,
        'osm': 'node/11198923775',
        'osmLat': OSM_POS[0],
        'osmLon': OSM_POS[1],
        'naptanLat': NAPTAN_POS[0],
        'naptanLon': NAPTAN_POS[1],
        'by': 'admin',
        'at': '2026-12-14T16:23:36.087Z',
        'note': 'Surveyed',
        **overrides,
    }


def _platform(id='11198923775', lat_lng=OSM_POS, tags=None):
    return FetchRelationBusStop(
        id=ElementId(id),
        type='node',
        member=True,
        latLng=lat_lng,
        tags={'naptan:AtcoCode': ATCO, 'name': 'Railway Station', **(tags or {})},
        name='Railway Station',
        groupName='',
        highway='bus_stop',
        public_transport=PublicTransport.PLATFORM,
    )


def _naptan_stop(lat_lng=NAPTAN_POS):
    return NaptanStop(
        atcoCode=ATCO,
        name='Railway Station Stop BC',
        indicator='',
        latLng=lat_lng,
        tags={'name': 'Railway Station Stop BC'},
    )


def _suggestion(tags=None, differing=None):
    return NaptanTagSuggestion(
        type='node',
        id=ElementId('11198923775'),
        atcoCode=ATCO,
        tags=tags or {},
        differing={'name': 'Railway Station Stop BC'} if differing is None else differing,
    )


def test_parse_skips_malformed_entries():
    parsed = parse_dismissals([_item(), {'stop': 1}, 'x', _item(osmLat=None, issue='far')])

    assert set(parsed) == {(ATCO, NAME_DIFFERS), (ATCO, 'far')}
    assert parsed[ATCO, 'far'].osm_lat_lng is None
    assert parse_dismissals({'error': 'nope'}) == {}


def test_dismissed_while_the_stop_is_unchanged():
    dismissals = parse_dismissals([_item()])

    assert is_dismissed(dismissals, ATCO, NAME_DIFFERS, _platform(), NAPTAN_POS)
    assert not is_dismissed(dismissals, ATCO, 'far', _platform(), NAPTAN_POS)
    assert not is_dismissed(dismissals, '4680SWA99999', NAME_DIFFERS, _platform(), NAPTAN_POS)


def test_dismissal_lapses_when_the_stop_changes():
    dismissals = parse_dismissals([_item()])

    # another OSM element
    assert not is_dismissed(dismissals, ATCO, NAME_DIFFERS, _platform(id='1'), NAPTAN_POS)
    # the OSM stop moved about 33 m
    assert not is_dismissed(dismissals, ATCO, NAME_DIFFERS, _platform(lat_lng=(51.5725, -1.7526222)), NAPTAN_POS)
    # NaPTAN's position moved about 22 m
    assert not is_dismissed(dismissals, ATCO, NAME_DIFFERS, _platform(), (51.57153, -1.75215))
    # small moves are kept
    assert is_dismissed(dismissals, ATCO, NAME_DIFFERS, _platform(lat_lng=(51.57230, -1.7526222)), NAPTAN_POS)


def test_dismissed_name_is_not_suggested():
    collections = [FetchRelationBusStopCollection(platform=_platform(), stop=None)]
    dismissals = parse_dismissals([_item()])

    # nothing else to offer: the suggestion goes
    assert drop_dismissed_names([_suggestion()], [_naptan_stop()], collections, dismissals) == []

    # other tags are still offered
    [kept] = drop_dismissed_names(
        [_suggestion(tags={'ref': 'wilagma'}, differing={'name': 'Railway Station Stop BC', 'local_ref': 'B'})],
        [_naptan_stop()],
        collections,
        dismissals,
    )
    assert kept.tags == {'ref': 'wilagma'}
    assert kept.differing == {'local_ref': 'B'}

    # not dismissed for a stop that has changed since
    moved = [FetchRelationBusStopCollection(platform=_platform(lat_lng=(51.5730, -1.7526)), stop=None)]
    assert drop_dismissed_names([_suggestion()], [_naptan_stop()], moved, dismissals) == [_suggestion()]

    # nor without any dismissals
    assert drop_dismissed_names([_suggestion()], [_naptan_stop()], collections, {}) == [_suggestion()]


def test_dismissed_inactive_stop_is_not_warned_about():
    collection = FetchRelationBusStopCollection(platform=_platform(), stop=None)
    route = FinalRoute(ways=(), latLngs=(), busStops=(collection,), tags={})
    inactive = frozenset({ATCO})

    assert _check_for_bus_stop_inactive_in_naptan(route, inactive).extra == ('11198923775',)
    assert _check_for_bus_stop_inactive_in_naptan(route, inactive, parse_dismissals([_item()])) is not None
    assert _check_for_bus_stop_inactive_in_naptan(route, inactive, parse_dismissals([_item(INACTIVE_SERVED)])) is None


def test_store_fetches_each_area_once_and_survives_failures():
    requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request.url.params['area'])
        if request.url.params['area'] == '999':
            return httpx.Response(500)
        return httpx.Response(200, json=[_item()])

    async def run():
        store = DismissalStore('https://viewer.test', httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        first = await store.for_codes([ATCO, '4680SWA00001', '999000001'])
        second = await store.for_codes([ATCO])
        return first, second

    first, second = asyncio.run(run())

    assert set(first) == {(ATCO, NAME_DIFFERS)}
    assert second == first
    assert sorted(requests) == ['468', '999']


def test_store_disabled_without_url():
    assert asyncio.run(DismissalStore('').for_codes([ATCO])) == {}
