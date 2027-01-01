import asyncio
import csv
import fcntl
import os
import sqlite3
import time
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field, replace
from itertools import chain, pairwise
from math import atan2, ceil, cos, degrees, hypot, radians
from pathlib import Path

import orjson
from rapidfuzz.fuzz import token_ratio
from sklearn.neighbors import BallTree

from compass import OPPOSITE_HEADING_ANGLE, angle_between, compass_degrees
from config import NAPTAN_DATA_DIR, NAPTAN_MAX_AGE
from cython_lib.geoutils import haversine_distance, radians_tuple
from models.bounding_box import BoundingBox
from models.download_history import DownloadHistory
from models.fetch_relation import FetchRelationBusStopCollection
from models.naptan_stop import NaptanStop, NaptanTagSuggestion
from naptan_dismissals import DISMISSALS, drop_dismissed_names
from naptan_tags import POLELESS_TAGS, differing_tags, indicator_letter, missing_tags, stop_letter
from osgb import grid_to_lat_lng
from overpass import optimize_cells_and_get_bbs
from utils import HTTP, normalize_name

NAPTAN_URL = 'https://naptan.api.dft.gov.uk/v1/access-nodes?dataFormat=csv'

# on-street stops, and bays in a bus station
_BUS_STOP_TYPES = frozenset(('BCT', 'BCS', 'BCQ'))
# a flexible stop is a zone the bus serves on demand, with no single point to put on the map
_ZONE_BUS_STOP_TYPE = 'FLX'
# an unmarked stop, where buses halt on request with no pole or sign, and a hail-and-ride
# section, where they stop anywhere along the road and NaPTAN gives its middle; still a
# place on the map, but tagged so nobody goes looking for a pole
_POLELESS_BUS_STOP_TYPES = frozenset(('CUS', 'HAR'))

# The StopPoint fields https://wiki.openstreetmap.org/wiki/NaPTAN/Tag_mappings gives a
# tag, as the NaPTAN Viewer suggests them
_TAG_COLUMNS = (
    ('naptan:AtcoCode', 'ATCOCode'),
    ('naptan:NaptanCode', 'NaptanCode'),
    ('naptan:CommonName', 'CommonName'),
    ('naptan:ShortCommonName', 'ShortCommonName'),
    ('naptan:Landmark', 'Landmark'),
    ('naptan:Street', 'Street'),
    ('naptan:Crossing', 'Crossing'),
    ('naptan:Indicator', 'Indicator'),
    ('naptan:Bearing', 'Bearing'),
    ('naptan:BusStopType', 'BusStopType'),
    ('naptan:Notes', 'Notes'),
    ('naptan:AdministrativeAreaRef', 'AdministrativeAreaCode'),
)

# bumped whenever what the database stores changes, so an older one is rebuilt on start
# rather than serving stale tags until the next daily refresh
DATA_VERSION = 9

# a platform nearer than this to its stop position, or to the road, could be standing at
# either kerb
_KERB_OFFSET = 2  # meters

# NaPTAN positions are often tens of metres out, and in the country over a hundred: the
# Waggon and Horses stops at Beckhampton sit 100-110 m from the one mapped there. A
# matching name is still needed this far out, and each OSM stop takes the closest.
MATCH_DISTANCE = 150  # meters
# the cutoff bus_collection_builder.py groups similar stop names with
MATCH_NAME_SCORE = 89
# An OSM stop this close is taken to be the NaPTAN stop even when the names disagree, or
# it has none, as long as nothing else competes for either; the name is then offered for
# review rather than a second stop being suggested beside it.
MATCH_UNNAMED_DISTANCE = 30  # meters


def parse_row(row: dict[str, str]) -> NaptanStop | None:
    if (
        row['StopType'] not in _BUS_STOP_TYPES
        or row['Status'] != 'active'
        or row['BusStopType'] == _ZONE_BUS_STOP_TYPE
    ):
        return None

    # NaPTAN writes an apostrophe as a backtick, "St Mihangel`s Church"; naptan:CommonName
    # below keeps it as NaPTAN has it
    name = row['CommonName'].strip().replace('`', "'")
    if not name:
        return None

    if (lat := row['Latitude'].strip()) and (lon := row['Longitude'].strip()):
        lat_lng = (float(lat), float(lon))
    # some areas, Shropshire and much of Scotland among them, give only a grid reference
    elif (easting := row['Easting'].strip()) and (northing := row['Northing'].strip()):
        lat_lng = grid_to_lat_lng(float(easting), float(northing))
    else:
        return None

    indicator = row['Indicator'].strip()
    tags = {'name': name}

    if letter := indicator_letter(indicator):
        tags['local_ref'] = letter

    for key, column in _TAG_COLUMNS:
        # a column NaPTAN stops sending leaves its tag out rather than failing the load
        if value := row.get(column, '').strip():
            tags[key] = value

    # https://wiki.openstreetmap.org/wiki/NaPTAN/Tag_mappings
    if naptan_code := row['NaptanCode'].strip():
        tags['ref'] = naptan_code

    if row['BusStopType'] in _POLELESS_BUS_STOP_TYPES:
        tags.update(POLELESS_TAGS)

    # taken from NaPTAN rather than surveyed; a mapper removes it after checking the stop
    tags['naptan:verified'] = 'no'

    return NaptanStop(
        atcoCode=row['ATCOCode'].strip(),
        name=name,
        indicator=indicator,
        latLng=lat_lng,
        tags=tags,
    )


def build_database(csv_path: Path, db_path: Path) -> int:
    """Load the bus stops from a NaPTAN CSV export, replacing the database only on success."""
    tmp_path = db_path.with_name(f'{db_path.name}.{os.getpid()}.tmp')
    tmp_path.unlink(missing_ok=True)

    db = sqlite3.connect(tmp_path)
    try:
        db.execute(
            'CREATE TABLE stops (atco TEXT PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL, tags TEXT NOT NULL)'
        )
        # bus stops NaPTAN has retired, to spot routes still calling at them
        db.execute('CREATE TABLE inactive (atco TEXT PRIMARY KEY)')

        with csv_path.open(newline='', encoding='utf-8-sig') as f:
            for row in csv.DictReader(f):
                if stop := parse_row(row):
                    db.execute(
                        'INSERT OR REPLACE INTO stops VALUES (?, ?, ?, ?)',
                        (stop.atcoCode, stop.latLng[0], stop.latLng[1], orjson.dumps(stop.tags)),
                    )
                elif row['StopType'] in _BUS_STOP_TYPES and row['Status'] == 'inactive':
                    db.execute('INSERT OR IGNORE INTO inactive VALUES (?)', (row['ATCOCode'].strip(),))

        db.execute('CREATE INDEX stops_lat_lon ON stops (lat, lon)')
        db.execute(f'PRAGMA user_version = {DATA_VERSION}')
        db.commit()
        (count,) = db.execute('SELECT COUNT(*) FROM stops').fetchone()
    finally:
        db.close()

    # a truncated or changed-format download must not replace data that works
    if not count:
        tmp_path.unlink()
        raise ValueError('The NaPTAN download contained no bus stops')

    tmp_path.replace(db_path)
    return count


# a platform further than this from every road is not beside any of them
_ROAD_REACH = 25  # meters
# how often along a road a point is kept, for finding the roads near a stop
_ROAD_SAMPLE = 20  # meters


class Roads:
    """The downloaded roads, to tell which side of one a stop stands on."""

    def __init__(self, ways: Iterable[Sequence[tuple[float, float]]]):
        self._ways = ways
        self._segments: list[tuple[tuple[float, float], tuple[float, float]]] = []
        self._owners: list[int] = []
        self._tree: BallTree | None = None
        self._built = False

    def _build(self) -> None:
        """Only once a stop needs it, as a long route downloads a lot of road."""
        self._built = True
        samples = []

        for lat_lngs in self._ways:
            for a, b in pairwise(lat_lngs):
                index = len(self._segments)
                self._segments.append((a, b))
                count = max(1, ceil(haversine_distance(a, b) / _ROAD_SAMPLE))

                for k in range(count + 1):
                    t = k / count
                    samples.append(radians_tuple((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)))
                    self._owners.append(index)

        if samples:
            self._tree = BallTree(samples, metric='haversine')

    def travel_heading(self, lat_lng: tuple[float, float]) -> float | None:
        """
        Which way buses calling at a platform here travel, from the side of the nearest
        road it stands on: buses keep left wherever NaPTAN applies.
        """
        if not self._built:
            self._build()
        if self._tree is None:
            return None

        [indices] = self._tree.query_radius(
            [radians_tuple(lat_lng)], r=radians((_ROAD_REACH + _ROAD_SAMPLE / 2) / 111_111)
        )

        lat0, lon0 = lat_lng
        x_scale = 111_320 * cos(radians(lat0))
        y_scale = 110_540
        nearest: tuple[float, float, float] | None = None  # distance, offset, bearing

        for segment in {self._owners[i] for i in indices}:
            (lat_a, lon_a), (lat_b, lon_b) = self._segments[segment]
            ax, ay = (lon_a - lon0) * x_scale, (lat_a - lat0) * y_scale
            dx, dy = (lon_b - lon_a) * x_scale, (lat_b - lat_a) * y_scale

            length = hypot(dx, dy)
            if not length:
                continue

            # the closest point of the segment to the stop, which sits at the origin
            t = max(0.0, min(1.0, -(ax * dx + ay * dy) / (length * length)))
            distance = hypot(ax + t * dx, ay + t * dy)

            if nearest is None or distance < nearest[0]:
                # positive when the stop stands to the left of travel from a to b
                offset = (dy * ax - dx * ay) / length
                nearest = (distance, offset, degrees(atan2(dx, dy)))

        if nearest is None:
            return None

        distance, offset, bearing = nearest

        # out on the carriageway names no side at all
        if distance > _ROAD_REACH or abs(offset) < _KERB_OFFSET:
            return None

        return (bearing if offset > 0 else bearing + 180) % 360


def travel_heading(collection: FetchRelationBusStopCollection, roads: Roads | None = None) -> float | None:
    """
    Which way the buses calling at an OSM stop travel, in degrees clockwise from north.

    Read from where the platform stands beside its stop position: buses keep left
    wherever NaPTAN applies, so the platform is on their left. Without a stop position,
    the nearest road stands in for it. The stop's own naptan:Bearing is not trusted for
    this, being copied onto the stop across the road often enough.
    """
    platform = collection.platform
    stop = collection.stop

    if platform is None:
        return None

    if stop is None or haversine_distance(stop.latLng, platform.latLng) < _KERB_OFFSET:
        return roads.travel_heading(platform.latLng) if roads is not None else None

    dy = platform.latLng[0] - stop.latLng[0]
    dx = (platform.latLng[1] - stop.latLng[1]) * cos(radians(stop.latLng[0]))
    return (degrees(atan2(dx, dy)) + 90) % 360


def _same_direction(naptan_stop: NaptanStop, heading: float | None) -> bool:
    """Whether a NaPTAN stop could be served by buses travelling this way."""
    bearing = compass_degrees(naptan_stop.tags.get('naptan:Bearing', ''))
    return bearing is None or heading is None or angle_between(bearing, heading) <= OPPOSITE_HEADING_ANGLE


@dataclass(frozen=True, slots=True)
class StopMatches:
    # NaPTAN stops that no OSM stop represents
    unmapped: list[NaptanStop]
    # OSM stops matched to a NaPTAN stop but missing some of its tags
    tag_suggestions: list[NaptanTagSuggestion]
    # every OSM stop that stands for a NaPTAN stop, as "type,id", with the NaPTAN code; empty
    # where it matched by name but could be either of two stops
    matched: dict[str, str] = field(default_factory=dict)


def _suggest_tags(collection: FetchRelationBusStopCollection, naptan_stop: NaptanStop) -> NaptanTagSuggestion | None:
    platform = collection.platform

    # NaPTAN's tags belong on the platform; a lone stop position is left alone
    if platform is None:
        return None

    # a stop carrying some other code is not NaPTAN's to fill in from this match
    if collection.atco_codes - {naptan_stop.atcoCode}:
        return None

    tags = missing_tags(platform.tags, naptan_stop.tags)
    differing = differing_tags(platform.tags, naptan_stop.tags)
    if not tags and not differing:
        return None

    return NaptanTagSuggestion(
        type=platform.type,
        id=platform.id,
        atcoCode=naptan_stop.atcoCode,
        tags=tags,
        differing=differing,
    )


def find_unmapped_stops(
    naptan_stops: Sequence[NaptanStop],
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
) -> list[NaptanStop]:
    """The NaPTAN stops that no OSM stop already represents."""
    return match_stops(naptan_stops, bus_stop_collections).unmapped


def match_stops(
    naptan_stops: Sequence[NaptanStop],
    bus_stop_collections: Sequence[FetchRelationBusStopCollection],
    roads: Roads | None = None,
) -> StopMatches:
    naptan_by_code = {stop.atcoCode: stop for stop in naptan_stops}
    mapped_codes: set[str] = set()
    # whether each OSM stop already stands for a NaPTAN stop through its code
    coded: list[bool] = []
    tag_suggestions: list[NaptanTagSuggestion] = []
    matched: dict[str, str] = {}

    def key(collection: FetchRelationBusStopCollection) -> str:
        return f'{collection.best.type},{collection.best.id}'

    for collection in bus_stop_collections:
        # a code NaPTAN no longer lists says nothing about which stop this is, so the
        # stop is matched as though it had no code
        live_codes = collection.atco_codes & naptan_by_code.keys()
        mapped_codes |= live_codes
        coded.append(bool(live_codes))
        if live_codes:
            matched[key(collection)] = ';'.join(sorted(live_codes))

        if len(live_codes) == 1 and (suggestion := _suggest_tags(collection, naptan_by_code[next(iter(live_codes))])):
            tag_suggestions.append(suggestion)

    candidates = [stop for stop in naptan_stops if stop.atcoCode not in mapped_codes]
    if not candidates or not bus_stop_collections:
        return StopMatches(candidates, tag_suggestions, matched)

    tree = BallTree([radians_tuple(c.best.latLng) for c in bus_stop_collections], metric='haversine')
    nearby = tree.query_radius(
        [radians_tuple(stop.latLng) for stop in candidates],
        r=radians(MATCH_DISTANCE / 111_111),
    )

    # worked out only for the stops a NaPTAN stop is near, as it can mean looking at roads
    headings: dict[int, float | None] = {}

    def heading(j: int) -> float | None:
        if j not in headings:
            headings[j] = travel_heading(bus_stop_collections[j], roads)
        return headings[j]

    def comparable(name: str) -> str:
        return normalize_name(name, lower=True, special=True, whitespace=True)

    pairs: list[tuple[float, int, int]] = []
    # pairs close enough to match whatever the names say
    close_pairs: list[tuple[float, int, int]] = []

    for i, (stop, indices) in enumerate(zip(candidates, nearby, strict=True)):
        stop_name = comparable(stop.name)
        stop_ref = stop_letter(stop.tags.get('local_ref', ''))

        for j in indices:
            collection = bus_stop_collections[j]
            osm_ref = stop_letter(collection.best.tags.get('local_ref', ''))

            # a group of stops sharing a name is told apart by their letters
            if stop_ref and osm_ref and stop_ref != osm_ref:
                continue

            # and the two sides of a road by which way their buses go
            if not _same_direction(stop, heading(j)):
                continue

            # A stop matched by code only takes on a second record for the same letter,
            # which NaPTAN sometimes has; otherwise it would hide a missing neighbour.
            if coded[j] and not (stop_ref and stop_ref == osm_ref):
                continue

            distance = haversine_distance(stop.latLng, collection.best.latLng)
            osm_name = comparable(collection.best.tags.get('name', ''))

            if osm_name and token_ratio(stop_name, osm_name) >= MATCH_NAME_SCORE:
                pairs.append((distance, i, j))
            elif not coded[j] and distance <= MATCH_UNNAMED_DISTANCE:
                close_pairs.append((distance, i, j))

    # Stops come in same-named pairs either side of the road. Each OSM stop stands for
    # one of them, closest first, so a missing stop is not hidden by its mapped twin.
    matched_candidates: set[int] = set()
    matched_collections: set[int] = set()
    pairs_per_candidate = Counter(i for _, i, _ in pairs)
    pairs_per_collection = Counter(j for _, _, j in pairs)

    for _, i, j in sorted(pairs):
        if i in matched_candidates or j in matched_collections:
            continue
        matched_candidates.add(i)
        matched_collections.add(j)

        if coded[j]:
            continue

        stop = candidates[i]
        collection = bus_stop_collections[j]
        stop_ref = stop_letter(stop.tags.get('local_ref', ''))
        osm_ref = stop_letter(collection.best.tags.get('local_ref', ''))

        # NaPTAN positions are too rough to tell same-named twins apart by distance, so
        # codes are only copied from a match the stop letters confirm, or that no other
        # pairing competes with
        certain = (stop_ref and stop_ref == osm_ref) or (pairs_per_candidate[i] == 1 and pairs_per_collection[j] == 1)
        matched[key(collection)] = stop.atcoCode if certain else ''

        if certain and (suggestion := _suggest_tags(collection, stop)):
            tag_suggestions.append(suggestion)

    # A stop with a wrong name, or none, is only taken for the NaPTAN stop beside it when
    # neither has any other pairing that could be the right one: the OSM stop none by
    # name, and neither another by distance among the stops still unmatched.
    close_pairs = [
        (distance, i, j)
        for distance, i, j in close_pairs
        if i not in matched_candidates and j not in matched_collections and not pairs_per_collection[j]
    ]
    close_per_candidate = Counter(i for _, i, _ in close_pairs)
    close_per_collection = Counter(j for _, _, j in close_pairs)

    for _, i, j in close_pairs:
        if close_per_candidate[i] != 1 or close_per_collection[j] != 1:
            continue
        matched_candidates.add(i)
        matched[key(bus_stop_collections[j])] = candidates[i].atcoCode

        if suggestion := _suggest_tags(bus_stop_collections[j], candidates[i]):
            tag_suggestions.append(suggestion)

    return StopMatches(
        [stop for i, stop in enumerate(candidates) if i not in matched_candidates], tag_suggestions, matched
    )


class NaptanStore:
    def __init__(self, data_dir: Path):
        self._data_dir = data_dir
        self._db_path = data_dir / 'naptan.sqlite'

    def is_stale(self) -> bool:
        try:
            if time.time() - self._db_path.stat().st_mtime > NAPTAN_MAX_AGE:
                return True
        except FileNotFoundError:
            return True

        db = sqlite3.connect(f'file:{self._db_path}?mode=ro', uri=True)
        try:
            (version,) = db.execute('PRAGMA user_version').fetchone()
        finally:
            db.close()

        return version < DATA_VERSION

    async def keep_fresh(self) -> None:
        while True:
            if self.is_stale():
                try:
                    await self.refresh()
                except Exception as e:
                    # the previous download, if any, keeps being served
                    print(f'[NAPTAN] ⚠️ Refresh failed: {e!r}')

            await asyncio.sleep(3600)

    async def refresh(self) -> None:
        self._data_dir.mkdir(parents=True, exist_ok=True)

        # each gunicorn worker runs this loop; only one of them needs to download
        with (self._data_dir / 'naptan.lock').open('w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return

            if not self.is_stale():
                return

            csv_path = self._data_dir / f'naptan.{os.getpid()}.csv'
            print('[NAPTAN] Downloading NaPTAN')

            try:
                async with HTTP.stream('GET', NAPTAN_URL, timeout=300) as r:
                    r.raise_for_status()
                    with csv_path.open('wb') as f:
                        async for chunk in r.aiter_bytes():
                            f.write(chunk)

                count = await asyncio.to_thread(build_database, csv_path, self._db_path)
            finally:
                csv_path.unlink(missing_ok=True)

            print(f'[NAPTAN] Loaded {count} bus stops')

    def stops_within(self, bbs: Iterable[BoundingBox]) -> list[NaptanStop]:
        if not self._db_path.exists():
            return []

        result: dict[str, NaptanStop] = {}
        db = sqlite3.connect(f'file:{self._db_path}?mode=ro', uri=True)

        try:
            for bb in bbs:
                for row in db.execute(
                    'SELECT atco, lat, lon, tags FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?',
                    (bb.minlat, bb.maxlat, bb.minlon, bb.maxlon),
                ):
                    result[row[0]] = self._stop_from_row(*row)
        finally:
            db.close()

        return list(result.values())

    def _stop_from_row(self, atco: str, lat: float, lon: float, tags_json: str) -> NaptanStop:
        tags = orjson.loads(tags_json)
        return NaptanStop(
            atcoCode=atco,
            name=tags['name'],
            indicator=tags.get('naptan:Indicator', ''),
            latLng=(lat, lon),
            tags=tags,
        )

    def stops_near(
        self, lat_lng: tuple[float, float], radius: float, codes: Iterable[str] = ()
    ) -> list[tuple[NaptanStop, float]]:
        """
        The NaPTAN stops within `radius` metres of a point, closest first, with their
        distance. Any of `codes` is included wherever it stands, so the record a stop is
        linked to is there to show even when NaPTAN puts it further off.
        """
        if not self._db_path.exists():
            return []

        bb = BoundingBox(lat_lng[0], lat_lng[1], lat_lng[0], lat_lng[1]).extend(radius)
        codes = tuple(set(codes))
        found: dict[str, NaptanStop] = {}
        db = sqlite3.connect(f'file:{self._db_path}?mode=ro', uri=True)

        try:
            for row in db.execute(
                'SELECT atco, lat, lon, tags FROM stops WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?',
                (bb.minlat, bb.maxlat, bb.minlon, bb.maxlon),
            ):
                found[row[0]] = self._stop_from_row(*row)

            if codes:
                placeholders = ','.join('?' * len(codes))
                for row in db.execute(f'SELECT atco, lat, lon, tags FROM stops WHERE atco IN ({placeholders})', codes):  # noqa: S608
                    found[row[0]] = self._stop_from_row(*row)
        finally:
            db.close()

        with_distance = [(stop, haversine_distance(lat_lng, stop.latLng)) for stop in found.values()]
        return sorted(
            ((stop, distance) for stop, distance in with_distance if distance <= radius or stop.atcoCode in codes),
            key=lambda pair: pair[1],
        )

    async def match(
        self,
        download_hist: DownloadHistory,
        bus_stop_collections: Sequence[FetchRelationBusStopCollection],
        roads: Roads | None = None,
    ) -> StopMatches:
        cells = tuple(set(chain.from_iterable(download_hist.history)))
        if not cells:
            return StopMatches([], [])

        bbs, _ = optimize_cells_and_get_bbs(cells, start_horizontal=True)
        naptan_stops = await asyncio.to_thread(self.stops_within, bbs)
        matches, dismissals = await asyncio.gather(
            asyncio.to_thread(match_stops, naptan_stops, bus_stop_collections, roads),
            DISMISSALS.for_codes(stop.atcoCode for stop in naptan_stops),
        )
        # a name the NaPTAN Viewer has been told is right is not put to the mapper again
        tag_suggestions = drop_dismissed_names(matches.tag_suggestions, naptan_stops, bus_stop_collections, dismissals)
        return replace(matches, tag_suggestions=tag_suggestions)

    def inactive_codes(self, codes: Iterable[str]) -> frozenset[str]:
        codes = tuple(set(codes))
        if not codes or not self._db_path.exists():
            return frozenset()

        db = sqlite3.connect(f'file:{self._db_path}?mode=ro', uri=True)
        try:
            placeholders = ','.join('?' * len(codes))
            rows = db.execute(f'SELECT atco FROM inactive WHERE atco IN ({placeholders})', codes)  # noqa: S608
            return frozenset(atco for (atco,) in rows)
        except sqlite3.OperationalError:
            # built before inactive stops were recorded; replaced by the next refresh
            return frozenset()
        finally:
            db.close()

    async def find_inactive(self, bus_stop_collections: Sequence[FetchRelationBusStopCollection]) -> frozenset[str]:
        codes = list(chain.from_iterable(collection.atco_codes for collection in bus_stop_collections))
        return await asyncio.to_thread(self.inactive_codes, codes)


NAPTAN = NaptanStore(NAPTAN_DATA_DIR)
