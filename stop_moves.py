from collections.abc import Sequence

from fastapi import HTTPException, status
from pydantic import BaseModel, Field

# the OSM API stores coordinates to 7 decimal places, so anything within half of that is the same place
_COORDINATE_PRECISION = 5e-8


class StopMove(BaseModel):
    """A bus stop already in OSM that the mapper dragged to a new position."""

    # only nodes: a platform drawn as a way has no single position to change
    id: int = Field(gt=0)
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    # where the stop was when it was moved, so one moved by someone else since is a
    # conflict rather than being quietly put back
    expectedLat: float = Field(ge=-90, le=90)  # noqa: N815
    expectedLon: float = Field(ge=-180, le=180)  # noqa: N815


def _is_at(node: dict, lat: float, lon: float) -> bool:
    return (
        abs(float(node['@lat']) - lat) < _COORDINATE_PRECISION
        and abs(float(node['@lon']) - lon) < _COORDINATE_PRECISION
    )


async def apply_stop_moves(
    moves: Sequence[StopMove],
    elements: Sequence[tuple[str, dict]],
    osm,
) -> list[tuple[str, dict]]:
    """
    The elements to modify, as (type, element), with the moved stops at their new positions.

    `elements` are those already being modified. A stop among them is moved in place, as a
    changeset may not carry the same version of a node twice.
    """
    result = list(elements)
    if not moves:
        return result

    if len({move.id for move in moves}) != len(moves):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, 'The same bus stop was moved twice')

    nodes = {int(element['@id']): element for element_type, element in elements if element_type == 'node'}
    missing = tuple(str(move.id) for move in moves if move.id not in nodes)
    fetched = {int(node['@id']): node for node in await osm.get_nodes(missing, json=False)} if missing else {}

    for move in moves:
        node = nodes.get(move.id) or fetched.get(move.id)

        # a deleted node is returned without a position
        if node is None or '@lat' not in node:
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                f'Conflict: node/{move.id} was deleted. Go back and click the relation reload button.',
            )

        # already where this was trying to put it
        if _is_at(node, move.lat, move.lon):
            continue

        if not _is_at(node, move.expectedLat, move.expectedLon):
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                f'Conflict: node/{move.id} was moved. Go back and click the relation reload button.',
            )

        node['@lat'] = f'{move.lat:.7f}'
        node['@lon'] = f'{move.lon:.7f}'
        if move.id in fetched:
            result.append(('node', node))

    return result
