"""
Turning a route mapped before PTv2 into PTv2 routes.

An older route is one relation for the whole line, there and back. PTv2 wants a relation
for each direction, so it is converted in two uploads: the relation already in OSM becomes
the outbound route, keeping its id and history, and the return is then created as a new
relation from what the old one held.
"""

import re
from collections import defaultdict
from collections.abc import Iterable, Sequence

from models.fetch_relation import RouteConversion, relation_member_way_ids
from route_types import is_ptv2

# what a name says between its two ends when the route runs both ways
_BOTH_WAYS_RE = re.compile(r'\s*(?:<=+>|<-+>|[↔⇔⟷])\s*')
_ONE_WAY_RE = re.compile(r'[→⇒➔]|(?<![<=-])[=-]+>')
_ROLE_PARTS_RE = re.compile(r'[:_\s]')


def conversion_tags(tags: dict[str, str]) -> dict[str, str]:
    """The tags to set on an older route for it to be a PTv2 one."""
    changes = {'public_transport:version': '2'}

    name = tags.get('name', '')
    one_way_name = _BOTH_WAYS_RE.sub(' => ', name).strip()
    if one_way_name != name.strip():
        changes['name'] = one_way_name

    return changes


def make_conversion(relation: dict) -> RouteConversion | None:
    """What converting this relation takes, or None when it is a PTv2 route already."""
    tags = relation.get('tags', {})
    if is_ptv2(tags):
        return None
    return RouteConversion(tags=conversion_tags(tags), members=relation['members'], oneWay=_looks_one_way(relation))


def _looks_one_way(relation: dict) -> bool:
    """
    Whether an older route already runs one way only.

    Plenty of routes have a relation for each direction and only lack the version tag.
    Offering to create the return of one of those would invite a duplicate of the other.
    """
    tags = relation.get('tags', {})
    if tags.get('roundtrip') == 'yes':
        return True

    stop_directions = set().union(*_stop_directions(relation['members']).values())
    if stop_directions & {'forward', 'backward'}:
        return False

    return _ONE_WAY_RE.search(tags.get('name', '')) is not None or any(
        member['role'].endswith(('_entry_only', '_exit_only')) for member in relation['members']
    )


def _is_way(member: dict) -> bool:
    return bool(relation_member_way_ids({'members': [member]}))


def _stop_directions(members: Iterable[dict]) -> dict[tuple[str, int], set[str | None]]:
    """The directions each stop is listed for; None is a listing that names neither."""
    result: dict[tuple[str, int], set[str | None]] = defaultdict(set)

    for member in members:
        if _is_way(member):
            continue
        parts = _ROLE_PARTS_RE.split(member['role'])
        direction = next((part for part in parts if part in ('forward', 'backward')), None)
        result[member['type'], member['ref']].add(direction)

    return result


def _without_stops_only(members: Sequence[dict], direction: str) -> list[dict]:
    directions = _stop_directions(members)
    return [m for m in members if _is_way(m) or directions[m['type'], m['ref']] != {direction}]


def outbound_relation(relation: dict) -> dict:
    """The relation without the stops its roles say are only served on the way back."""
    return {**relation, 'members': _without_stops_only(relation['members'], 'backward')}


def return_relation(outbound: dict, original_members: Sequence[dict]) -> dict:
    """
    The return of a route just converted, for a relation to be created from.

    Its ways are the outbound ones from the far end back, and those of the old relation the
    outbound had no use for. They are kept whatever their role: a forward or backward one
    only says which way along the road the bus drives, and is found on routes that never
    had a return in them. A way too many is taken out with a click, where one too few
    leaves a gap to find.

    Its stops are the old relation's. Which side of the road one is on is rarely said, so
    they are all kept unless their role says otherwise, for the mapper to take out.
    """
    original_ways = [m for m in original_members if _is_way(m)]

    outbound_ids = relation_member_way_ids(outbound)
    back = outbound_ids[::-1]
    unused = list(dict.fromkeys(m['ref'] for m in reversed(original_ways) if m['ref'] not in set(outbound_ids)))

    # the first and last way are where the route is taken to start and end
    way_ids = [*back[:1], *unused, *back[1:]]
    stops = [m for m in _without_stops_only(original_members, 'forward') if not _is_way(m)]

    return {
        **outbound,
        'tags': return_tags(outbound.get('tags', {})),
        'members': [*stops, *({'type': 'way', 'ref': way_id, 'role': ''} for way_id in way_ids)],
    }


def return_tags(tags: dict[str, str]) -> dict[str, str]:
    """The tags of a route, for the same line driven the other way."""
    result = dict(tags)
    start = tags.get('from', '').strip()
    end = tags.get('to', '').strip()

    for key, value in (('from', end), ('to', start)):
        if value:
            result[key] = value
        else:
            result.pop(key, None)

    if via := tags.get('via'):
        result['via'] = ';'.join(part.strip() for part in reversed(via.split(';')))

    name = tags.get('name', '')
    if start and end and start != end:
        swapped = {start: end, end: start}
        # the longer first, as one place can be named after the other
        places = '|'.join(re.escape(place) for place in sorted(swapped, key=len, reverse=True))
        pattern = re.compile(rf'(?<!\w)(?:{places})(?!\w)')
        # a name mentioning only one of them is not put right by swapping it
        if set(pattern.findall(name)) == set(swapped):
            result['name'] = pattern.sub(lambda match: swapped[match[0]], name)

    return result
