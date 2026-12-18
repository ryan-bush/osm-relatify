"""
Stop issues checked in the NaPTAN Viewer and found to be fine.

The Viewer (and the NaPTAN Editor, which shares them) lets a stop's warning be dismissed:
an OSM stop called "Railway Station" where NaPTAN has "Railway Station Stop BC" is the
right stop under the name on its sign. Those dismissals are read from the Viewer's public
API, one NaPTAN area at a time, so Relatify stops raising the same issue each time a route
through the stop is edited.

A dismissal stops applying when the stop changes, by the Viewer's own rules
(public/dismissals.js there): the OSM stop is a different element or has moved more than
25 m, or NaPTAN's position has moved more than 10 m.
"""

import asyncio
import time
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace

from httpx import AsyncClient

from config import NAPTAN_VIEWER_URL
from cython_lib.geoutils import haversine_distance
from models.fetch_relation import FetchRelationBusStop, FetchRelationBusStopCollection
from models.naptan_stop import NaptanStop, NaptanTagSuggestion
from utils import get_http_client

# the Viewer's issue codes for what Relatify checks
NAME_DIFFERS = 'name_differs'
INACTIVE_SERVED = 'inactive_served'

OSM_MOVE_M = 25
NAPTAN_MOVE_M = 10

# dismissals made in the Viewer show up here within this long
_CACHE_TTL = 300  # seconds
# an area the Viewer could not be asked about is asked again after this long
_FAILURE_TTL = 60  # seconds
_TIMEOUT = 5  # seconds


@dataclass(frozen=True, slots=True)
class Dismissal:
    osm: str | None
    osm_lat_lng: tuple[float, float] | None
    naptan_lat_lng: tuple[float, float] | None


# keyed by (ATCO code, issue)
Dismissals = Mapping[tuple[str, str], Dismissal]


def naptan_area(atco_code: str) -> str:
    """The NaPTAN administrative area an ATCO code belongs to, which the Viewer files it under."""
    return atco_code[:3]


def _lat_lng(lat, lon) -> tuple[float, float] | None:
    if isinstance(lat, int | float) and isinstance(lon, int | float):
        return float(lat), float(lon)
    return None


def parse_dismissals(items) -> dict[tuple[str, str], Dismissal]:
    result = {}

    if not isinstance(items, list):
        return result

    for item in items:
        if not isinstance(item, dict):
            continue

        stop = item.get('stop')
        issue = item.get('issue')
        if not isinstance(stop, str) or not isinstance(issue, str):
            continue

        osm = item.get('osm')
        result[stop, issue] = Dismissal(
            osm=osm if isinstance(osm, str) else None,
            osm_lat_lng=_lat_lng(item.get('osmLat'), item.get('osmLon')),
            naptan_lat_lng=_lat_lng(item.get('naptanLat'), item.get('naptanLon')),
        )

    return result


def is_dismissed(
    dismissals: Dismissals,
    atco_code: str,
    issue: str,
    osm_stop: FetchRelationBusStop | None,
    naptan_lat_lng: tuple[float, float] | None = None,
) -> bool:
    """Whether this issue was dismissed for the stop, and the stop has not changed since."""
    dismissal = dismissals.get((atco_code, issue))
    if dismissal is None:
        return False

    osm = osm_stop.nice_id if osm_stop is not None else None
    if dismissal.osm != osm:
        return False

    if (
        osm_stop is not None
        and dismissal.osm_lat_lng is not None
        and haversine_distance(dismissal.osm_lat_lng, osm_stop.latLng) > OSM_MOVE_M
    ):
        return False

    return not (
        naptan_lat_lng is not None
        and dismissal.naptan_lat_lng is not None
        and haversine_distance(dismissal.naptan_lat_lng, naptan_lat_lng) > NAPTAN_MOVE_M
    )


def drop_dismissed_names(
    suggestions: Sequence[NaptanTagSuggestion],
    naptan_stops: Sequence[NaptanStop],
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
    dismissals: Dismissals,
) -> list[NaptanTagSuggestion]:
    """The suggestions without a name difference the Viewer has dismissed."""
    if not dismissals:
        return list(suggestions)

    naptan_by_code = {stop.atcoCode: stop for stop in naptan_stops}
    platforms = {
        (collection.platform.type, collection.platform.id): collection.platform
        for collection in bus_stop_collections
        if collection.platform is not None
    }
    result = []

    for suggestion in suggestions:
        if 'name' in suggestion.differing:
            platform = platforms.get((suggestion.type, suggestion.id))
            naptan_stop = naptan_by_code.get(suggestion.atcoCode)
            naptan_lat_lng = naptan_stop.latLng if naptan_stop is not None else None

            if platform is not None and is_dismissed(
                dismissals, suggestion.atcoCode, NAME_DIFFERS, platform, naptan_lat_lng
            ):
                differing = {key: value for key, value in suggestion.differing.items() if key != 'name'}
                if not suggestion.tags and not differing:
                    continue
                suggestion = replace(suggestion, differing=differing)

        result.append(suggestion)

    return result


class DismissalStore:
    """The Viewer's dismissals, fetched per area and kept for a few minutes."""

    def __init__(self, base_url: str, client: AsyncClient | None = None):
        self._base_url = base_url.rstrip('/')
        self._client = client
        # area -> (expiry, the fetch, shared by anyone asking at the same time)
        self._cache: dict[str, tuple[float, asyncio.Task[dict | None]]] = {}

    @property
    def enabled(self) -> bool:
        return bool(self._base_url)

    async def _fetch(self, area: str) -> dict | None:
        if self._client is None:
            self._client = get_http_client()

        try:
            r = await self._client.get(f'{self._base_url}/api/dismissed', params={'area': area}, timeout=_TIMEOUT)
            r.raise_for_status()
            return parse_dismissals(r.json())
        except Exception as e:
            # the warnings are shown as before, rather than the route failing to load
            print(f'⚠️ NaPTAN Viewer dismissals for area {area} unavailable: {e!r}')
            return None

    async def _area(self, area: str) -> dict:
        now = time.monotonic()
        cached = self._cache.get(area)

        if cached is None or cached[0] <= now:
            task = asyncio.create_task(self._fetch(area))
            cached = (now + _CACHE_TTL, task)
            self._cache[area] = cached
            result = await task
            if result is None:
                self._cache[area] = (now + _FAILURE_TTL, task)
            return result or {}

        return (await cached[1]) or {}

    async def for_codes(self, atco_codes: Iterable[str]) -> dict[tuple[str, str], Dismissal]:
        """The dismissals for the areas these stops are in."""
        if not self.enabled:
            return {}

        areas = sorted({naptan_area(code) for code in atco_codes if code})
        result: dict[tuple[str, str], Dismissal] = {}

        for area_dismissals in await asyncio.gather(*(self._area(area) for area in areas)):
            result.update(area_dismissals)

        return result


DISMISSALS = DismissalStore(NAPTAN_VIEWER_URL)
