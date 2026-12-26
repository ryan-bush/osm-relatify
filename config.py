import os
import secrets
import tomllib
from collections.abc import Mapping
from pathlib import Path
from types import MappingProxyType
from typing import NamedTuple
from urllib.parse import urlsplit

import sentry_sdk
from dotenv import load_dotenv
from githead import githead

# the nix shell sources .env itself, but nothing else does; without this, running
# outside of it silently leaves OSM_CLIENT and friends unset. Real environment
# variables win, so the nix shell keeps behaving exactly as before.
load_dotenv()

try:
    GIT_REVISION = githead()[:7]
except OSError:
    # inside a git worktree .git is a file rather than a directory, which githead cannot read
    GIT_REVISION = ''

VERSION = f'git#{GIT_REVISION}' if GIT_REVISION else 'git#unknown'


def _read_project_version() -> str:
    """The released version, from the one place it is written down."""
    try:
        with (Path(__file__).parent / 'pyproject.toml').open('rb') as f:
            return str(tomllib.load(f)['project']['version'])
    except (OSError, KeyError, tomllib.TOMLDecodeError):
        # a deployment that ships without the manifest still runs; it just cannot say
        # which release it is, so the navbar leaves the version out and the update check
        # below stays quiet rather than comparing against a made-up number
        return ''


# What the navbar shows, what the changeset's created_by tag names, and what the latest
# GitHub release is compared against. A release is the thing anyone reading a changeset
# can go and look up; the revision beside it says exactly which build wrote it.
APP_VERSION = _read_project_version()

WEBSITE = os.getenv('WEBSITE', 'https://github.com/ryan-bush/osm-relatify')

# owner/repo whose releases are checked for something newer than APP_VERSION. Empty
# turns the check off, which is what a fork with no releases of its own wants.
UPDATE_CHECK_REPO = os.getenv('UPDATE_CHECK_REPO', 'ryan-bush/osm-relatify').strip()

# How long an answer from GitHub is reused. The unauthenticated API allows 60 requests
# an hour per address, and a new release is not something anyone needs within minutes.
UPDATE_CHECK_TTL = int(os.getenv('UPDATE_CHECK_TTL', str(6 * 3600)))

# A failed check is retried sooner than that, but not on every page load
UPDATE_CHECK_RETRY_TTL = int(os.getenv('UPDATE_CHECK_RETRY_TTL', '600'))
def make_created_by(version: str, revision: str) -> str:
    """
    What a changeset says wrote it: "osm-relatify 1.1.0 #ff422gu".

    The name is the one the original project writes, because sites that count edits by
    editor recognise it; "Relatify" on its own appears to be counted as unknown.

    The release is the thing a reader can go and look up; the revision beside it says
    exactly which build wrote the changeset. Either half is left out rather than guessed
    at when it cannot be read, so the tag never names a release or a build that does not
    exist.
    """
    return ' '.join(filter(None, ('osm-relatify', version, f'#{revision}' if revision else '')))


def make_user_agent(version: str, revision: str, website: str) -> str:
    """
    What Overpass and OSM see: "Relatify/1.1.0 #ff422gu (+https://github.com/...)".

    The same release and build as the changeset stamp, spelled the way a user agent is:
    an operator reading a server log and an operator reading a changeset are looking at
    the same two identifiers.
    """
    product = f'Relatify/{version}' if version else 'Relatify'
    parts = (product, f'#{revision}' if revision else '', f'(+{website})')
    return ' '.join(filter(None, parts))


CREATED_BY = make_created_by(APP_VERSION, GIT_REVISION)
USER_AGENT = make_user_agent(APP_VERSION, GIT_REVISION, WEBSITE)

TEST_ENV = os.getenv('TEST_ENV', '0').strip().lower() in ('1', 'true', 'yes')
if TEST_ENV:
    print('[CONF] Running in test environment')

# Dedicated instance unavailable? Pick one from the public list:
# https://wiki.openstreetmap.org/wiki/Overpass_API#Public_Overpass_API_instances
# Multiple comma-separated endpoints may be given; they are tried in order whenever
# the preceding one is unreachable or overloaded.
#
# What rules an instance out, none of which looks like a failure at the time:
#
# - A regional extract (overpass.osm.ch, overpass.osm.jp, ...) answers with no data
#   outside of its own area.
# - One that has fallen behind answers from an old snapshot. overpass.kumi.systems and
#   overpass.private.coffee both sat on 2026-06-01 through September 2026, which is
#   what had the editor offering to recreate stops and stop areas mapped since.
#   OVERPASS_MAX_DATA_AGE below turns that into a refusal rather than a wrong answer,
#   whichever instances are named.
# - One built without metadata cannot serve `out meta`, and the parent relations a way
#   split rewrites keep the @version it returns, which OSM requires to accept a
#   modification. This rules out the Britain and Ireland instance
#   (overpass.atownsend.org.uk), which is also reachable over IPv6 only.
#
# maps.mail.ru was measured a minute behind and holding the whole world, so it stands
# as the fallback for when the main instance is overloaded.
OVERPASS_API_INTERPRETER = os.getenv(
    'OVERPASS_API_INTERPRETER',
    'https://overpass-api.de/api/interpreter,'
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
)


class OverpassInstance(NamedTuple):
    url: str
    # what logs, error messages and the instance picker call it, and what the picker's
    # cookie stores; a keyed URL carries its key, so never the URL
    name: str
    headers: Mapping[str, str] = MappingProxyType({})


# Instances that need a key of their own, tried ahead of the public ones when their key
# is set. Fewer people share them, so they are less often the busy one; the data age
# check below still applies to them.
#
# NextGIS (https://overpass.nextgis.com) puts the key in the path: the URL it gives out
# is https://overpass.nextgis.com/my-<key>/api/interpreter, and the key is the part
# after "my-". FairwayMapper (https://www.fairwaymapper.com) hands out free keys to OSM
# contributors, sent as a bearer token.
OVERPASS_NEXTGIS_KEY = os.getenv('OVERPASS_NEXTGIS_KEY', '').strip()
OVERPASS_FAIRWAYMAPPER_KEY = os.getenv('OVERPASS_FAIRWAYMAPPER_KEY', '').strip()

_keyed_overpass_instances: list[OverpassInstance] = []
if OVERPASS_NEXTGIS_KEY:
    _keyed_overpass_instances.append(
        OverpassInstance(
            f'https://overpass.nextgis.com/my-{OVERPASS_NEXTGIS_KEY}/api/interpreter',
            'overpass.nextgis.com',
        )
    )
if OVERPASS_FAIRWAYMAPPER_KEY:
    _keyed_overpass_instances.append(
        OverpassInstance(
            'https://api.fairwaymapper.com/api/interpreter',
            'api.fairwaymapper.com',
            MappingProxyType({'Authorization': f'Bearer {OVERPASS_FAIRWAYMAPPER_KEY}'}),
        )
    )

OVERPASS_INSTANCES = (
    *_keyed_overpass_instances,
    *(OverpassInstance(u, urlsplit(u).netloc or u) for u in (u.strip() for u in OVERPASS_API_INTERPRETER.split(',')) if u),
)
assert OVERPASS_INSTANCES, 'OVERPASS_API_INTERPRETER must contain at least one URL'

# Mapbox Satellite imagery, offered beside Esri's when set. Mapbox permits tracing it into
# OSM, but only with a token of your own: the ones built into iD and JOSM are theirs. It
# is sent to every browser, so restrict it to your site's URL in the Mapbox account.
MAPBOX_TOKEN = os.getenv('MAPBOX_TOKEN', '').strip()

# the cookie the navbar's instance picker sets; unset or unknown means every instance in order
OVERPASS_INSTANCE_COOKIE = 'overpass_instance'

# Number of attempts per endpoint before moving on to the next one
OVERPASS_API_ATTEMPTS = int(os.getenv('OVERPASS_API_ATTEMPTS', '2'))

# How far behind live OSM an instance may be before its answers are refused.
#
# An instance that has fallen behind does not fail: it answers every query successfully,
# from a snapshot of whenever it last caught up. Editing from one recreates stops and
# stop areas that already exist, and drops members added since. A healthy instance is
# seconds to a couple of minutes behind, so an hour is generous; 0 turns the check off.
OVERPASS_MAX_DATA_AGE = float(os.getenv('OVERPASS_MAX_DATA_AGE', '3600'))  # seconds

# How much memory downloaded map data may take up while it is kept for reuse: three
# quarters for the downloads themselves, a quarter for the routes worked out from them.
# Past it the least recently used go first, and are asked of Overpass again if needed.
# This is per gunicorn worker, and on top of what the app itself uses.
OVERPASS_CACHE_MIB = int(os.getenv('OVERPASS_CACHE_MIB', '512'))

TAG_MAX_LENGTH = 255

# Tags the application interprets when loading a relation; editing them would change
# whether the relation can be loaded at all. See get_route_type() in route_types.py.
PROTECTED_TAG_KEYS = frozenset(
    {
        'type',
        'route',
        'disused:route',
        'was:route',
        'public_transport:version',
    }
)

_LIVE_OSM_URL = 'https://www.openstreetmap.org'
_LIVE_OSM_API_URL = 'https://api.openstreetmap.org'


def resolve_osm_urls(osm_url: str | None, osm_api_url: str | None) -> tuple[str, str]:
    """
    Work out the website and API hosts of the OSM instance to sign in to and upload to.

    Live OSM serves its API from a separate host, but other instances (the dev server at
    master.apis.dev.openstreetmap.org) serve both from one, so setting only the website
    is enough there.
    """
    web = (osm_url or _LIVE_OSM_URL).rstrip('/')
    if osm_api_url:
        api = osm_api_url.rstrip('/')
    elif web == _LIVE_OSM_URL:
        api = _LIVE_OSM_API_URL
    else:
        api = web
    return web, api


# Map data always comes from Overpass, which only indexes live OSM. Pointing this at the
# dev server is for testing uploads: creating relations works, but editing an existing
# relation or way fails, as the ids Overpass returns do not exist there.
OSM_URL, OSM_API_URL = resolve_osm_urls(os.getenv('OSM_URL'), os.getenv('OSM_API_URL'))
OSM_IS_LIVE = OSM_URL == _LIVE_OSM_URL

if not OSM_IS_LIVE:
    print(f'[CONF] Signing in and uploading to {OSM_URL}, not live OpenStreetMap')

OSM_CLIENT = os.getenv('OSM_CLIENT', None)
OSM_SECRET = os.getenv('OSM_SECRET', None)
OSM_SCOPES = 'read_prefs write_api'

if not OSM_CLIENT or not OSM_SECRET:
    print(
        '🚧 Warning: '
        'Environment variables OSM_CLIENT and/or OSM_SECRET are not set. '
        'You will not be able to authenticate with OpenStreetMap.'
    )

CALC_ROUTE_MAX_REQUESTS = 3
CALC_ROUTE_N_PROCESSES = max(1, os.process_cpu_count() // 4)
CALC_ROUTE_MAX_PROCESSES = CALC_ROUTE_MAX_REQUESTS * CALC_ROUTE_N_PROCESSES

CHANGESET_ID_PLACEHOLDER = f'__CHANGESET_ID_PLACEHOLDER__{secrets.token_urlsafe(8)}__'

# How far past the relation's own ways the first download reaches. The area is snapped
# to the grid below, so this mostly decides how often a nearby road falls in the next
# cell over and has to be panned to. Raising it much further grows the cell count, and
# with it the memory and timeout the query asks a public Overpass instance for.
DOWNLOAD_RELATION_WAY_BB_EXPAND = 500  # meters
DOWNLOAD_RELATION_GRID_SIZE = 0.01  # degrees
DOWNLOAD_RELATION_GRID_CELL_EXPAND = 0.001  # degrees, only used for internal calculations, not sent to the user

# A full viewport at low zoom is far too much to download in one go. This bounds a
# relation being created, the map's "download this view" button and an area picked on
# the map: roughly 17 by 11 km of cells, which is a zoom 13 window on a laptop screen,
# or some 100 km of a corridor drawn along a motorway.
VIEW_DOWNLOAD_MAX_CELLS = 256

print(f'[CONF] {DOWNLOAD_RELATION_GRID_SIZE * 111_111 = :.0f} meters')
print(f'[CONF] {DOWNLOAD_RELATION_GRID_CELL_EXPAND * 111_111 = :.0f} meters')

BUS_COLLECTION_SEARCH_AREA = 50  # meters

# How far apart the stops of one place can be, for the stop_area relation that groups
# them. Wider than the collection radius above: the two sides of a road, or a few stands
# at one stop, or the stops either side of a roundabout, are one place even a few hundred
# metres apart. Raising it much further starts joining up same-named stops that are
# genuinely different places.
STOP_AREA_SEARCH_AREA = float(os.getenv('STOP_AREA_SEARCH_AREA', '300'))  # meters

# Suggests bus stops that are in NaPTAN but missing from OSM, and checks route stops
# against it. NaPTAN covers Great Britain only, and the national dataset (about 100 MB)
# is downloaded in the background on start; set this to 0 where that is not wanted.
NAPTAN_ENABLED = os.getenv('NAPTAN_ENABLED', '1').strip().lower() in ('1', 'true', 'yes')
NAPTAN_DATA_DIR = Path(os.getenv('NAPTAN_DATA_DIR', 'data'))
NAPTAN_MAX_AGE = 24 * 3600  # seconds

# The NaPTAN Viewer, whose dismissed stop issues (a name checked and found right, say) are
# not raised again here. Set to empty to raise every issue.
NAPTAN_VIEWER_URL = os.getenv('NAPTAN_VIEWER_URL', 'https://naptan.ryan-bush.com').strip()

assert DOWNLOAD_RELATION_GRID_CELL_EXPAND * 111_111 > BUS_COLLECTION_SEARCH_AREA * 2

if SENTRY_DSN := os.getenv('SENTRY_DSN'):
    sentry_sdk.init(
        dsn=SENTRY_DSN,
        release=VERSION,
        enable_tracing=True,
        traces_sample_rate=0.3,
        trace_propagation_targets=None,
        profiles_sample_rate=0.2,
    )
