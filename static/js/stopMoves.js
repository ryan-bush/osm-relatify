// Stops already in OSM that the mapper dragged to a new place. Nothing is written until
// upload, where each is fetched again and checked to still be where it was moved from.
const moves = new Map()

const moveKey = (stop) => `${stop.type},${stop.id}`

// OSM keeps coordinates to 7 decimal places, so anything within half of that is the same place
const COORDINATE_PRECISION = 5e-8

const samePlace = (a, b) => a.every((value, i) => Math.abs(value - b[i]) < COORDINATE_PRECISION)

export const getStopMove = (stop) => moves.get(moveKey(stop))

// Only a point of its own can be moved: a platform drawn as a way has a shape to keep, and
// moving a node some road runs through would bend the road along with it.
export function isMovableStop(stop, ways) {
    if (!stop || stop.type !== "node" || stop.id.startsWith("-")) return false

    const id = Number.parseInt(stop.id, 10)
    return !Object.values(ways ?? {}).some((way) => way.nodes.includes(id))
}

export function moveStop(stop, latLng) {
    // moved twice, it still comes from where OSM has it
    const from = getStopMove(stop)?.from ?? stop.latLng

    stop.latLng = latLng
    if (samePlace(from, latLng)) moves.delete(moveKey(stop))
    else moves.set(moveKey(stop), { id: Number.parseInt(stop.id, 10), from: from, to: latLng })
}

export function undoStopMove(stop) {
    const move = getStopMove(stop)
    if (!move) return

    stop.latLng = move.from
    moves.delete(moveKey(stop))
}

// A download brings a stop back where OSM has it, so it is put where the mapper did again.
// One OSM has somewhere else by now was moved by someone else, and that is left to stand.
export function applyStopMove(stop) {
    const move = getStopMove(stop)
    if (!move) return

    if (samePlace(move.from, stop.latLng)) stop.latLng = move.to
    else moves.delete(moveKey(stop))
}

export const clearStopMoves = () => moves.clear()

export const stopMoveCount = () => moves.size

export const stopMovesPayload = () =>
    Array.from(moves.values(), ({ id, from, to }) => ({
        id: id,
        lat: to[0],
        lon: to[1],
        expectedLat: from[0],
        expectedLon: from[1],
    }))
