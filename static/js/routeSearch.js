// Finding the roads between two stops: a search over the downloaded ways a bus may drive,
// in the directions it may drive them. Nothing here touches the map, so it can be tried on
// ways made up by hand.

// how far apart, in a straight line, two stops can be for the roads between them to be found
export const MAX_STRAIGHT_DISTANCE = 10_000 // metres

// how close a stop must be to a road of the route to start from it
export const NEAR_ROUTE_DISTANCE = 60 // metres

// how far from the stop a road can be and still be taken for the one it is on
const MAX_TARGET_DISTANCE = 150 // metres

// roads within this much of the nearest are as likely to be the stop's own, at a junction
const TARGET_DISTANCE_SLACK = 15 // metres

// What a metre of each kind of road counts for. The shortest way between two stops often
// cuts through the houses; a bus keeps to the main roads unless it has a reason not to.
const HIGHWAY_COST = {
    motorway: 1,
    motorway_link: 1,
    trunk: 1,
    trunk_link: 1,
    primary: 1,
    primary_link: 1,
    busway: 1,
    bus_guideway: 1,
    secondary: 1.1,
    secondary_link: 1.1,
    tertiary: 1.25,
    tertiary_link: 1.25,
    unclassified: 1.6,
    residential: 2,
    living_street: 3,
    service: 4,
}
const OTHER_HIGHWAY_COST = 2.5
// a road already in the route is one the bus is known to use
const MEMBER_COST = 0.8

const wayCost = (way) =>
    way.length *
    (way.member
        ? MEMBER_COST
        : (HIGHWAY_COST[way.highway] ?? OTHER_HIGHWAY_COST))

// as the route calculation has it (drivable_forward and drivable_backward in route.py)
const drivableForward = (way) => way.travel !== "backward"
const drivableBackward = (way) => !way.oneway && way.travel !== "forward"

const sameLatLng = (a, b) => a[0] === b[0] && a[1] === b[1]

const toRadians = (degrees) => (degrees * Math.PI) / 180
const EARTH_RADIUS = 6_371_000

export function distance(a, b) {
    const φ1 = toRadians(a[0])
    const φ2 = toRadians(b[0])
    const h =
        Math.sin((φ2 - φ1) / 2) ** 2 +
        Math.cos(φ1) * Math.cos(φ2) * Math.sin(toRadians(b[1] - a[1]) / 2) ** 2
    return 2 * EARTH_RADIUS * Math.asin(Math.sqrt(h))
}

// metres from `point` to the nearest part of `way`, the ground taken as flat this close in
export function distanceToWay(point, way) {
    const mLat = toRadians(EARTH_RADIUS)
    const mLng = mLat * Math.cos(toRadians(point[0]))
    const xy = ([lat, lng]) => [
        (lng - point[1]) * mLng,
        (lat - point[0]) * mLat,
    ]

    let best = Number.POSITIVE_INFINITY
    const coords = way.latLngs.map(xy)

    for (let i = 0; i < coords.length - 1; i++) {
        const [x1, y1] = coords[i]
        const [x2, y2] = coords[i + 1]
        const dx = x2 - x1
        const dy = y2 - y1
        const lengthSquared = dx * dx + dy * dy
        const t = lengthSquared
            ? Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / lengthSquared))
            : 0
        best = Math.min(best, Math.hypot(x1 + t * dx, y1 + t * dy))
    }

    return coords.length === 1 ? Math.hypot(...coords[0]) : best
}

// the road of the route nearest `point`, if one is close enough to start from
export function nearestMemberWay(ways, point) {
    let best = null
    let bestDistance = NEAR_ROUTE_DISTANCE

    for (const way of Object.values(ways)) {
        if (!way.member) continue
        const d = distanceToWay(point, way)
        if (d <= bestDistance) {
            best = way
            bestDistance = d
        }
    }

    return best
}

// the roads a stop at `point` is most likely on: the nearest, and any about as near
export function waysNear(ways, point) {
    const measured = Object.values(ways).map((way) => ({
        way,
        d: distanceToWay(point, way),
    }))
    const nearest = Math.min(...measured.map(({ d }) => d))
    if (!(nearest <= MAX_TARGET_DISTANCE)) return []

    return measured
        .filter(({ d }) => d <= nearest + TARGET_DISTANCE_SLACK)
        .map(({ way }) => way)
}

// The cheapest drive from any of `sources` into any of `goals`, as [{ way, forward }] in
// the order driven, the source way first. A source starts the drive at no cost when
// `sourcesFree` (it is already driven), at its own cost otherwise. The drive is given up
// past `maxLength` metres of road.
function search(ways, sources, goals, sourcesFree, maxLength) {
    const key = (way, forward) => `${way.id}|${forward ? 1 : 0}`
    const goalIds = new Set(goals.map((way) => way.id))

    const best = new Map()
    const previous = new Map()
    const states = new Map()
    // a binary heap of [cost, length, key]
    const heap = []

    const push = (item) => {
        heap.push(item)
        let i = heap.length - 1
        while (i > 0) {
            const parent = (i - 1) >> 1
            if (heap[parent][0] <= heap[i][0]) break
            ;[heap[parent], heap[i]] = [heap[i], heap[parent]]
            i = parent
        }
    }

    const pop = () => {
        const top = heap[0]
        const last = heap.pop()
        if (heap.length) {
            heap[0] = last
            let i = 0
            for (;;) {
                const left = 2 * i + 1
                const right = left + 1
                let smallest = i
                if (left < heap.length && heap[left][0] < heap[smallest][0])
                    smallest = left
                if (right < heap.length && heap[right][0] < heap[smallest][0])
                    smallest = right
                if (smallest === i) break
                ;[heap[smallest], heap[i]] = [heap[i], heap[smallest]]
                i = smallest
            }
        }
        return top
    }

    const visit = (way, forward, cost, length, from) => {
        const k = key(way, forward)
        if (best.has(k) && best.get(k) <= cost) return
        best.set(k, cost)
        states.set(k, { way, forward })
        if (from) previous.set(k, from)
        else previous.delete(k)
        push([cost, length, k])
    }

    for (const way of sources) {
        const cost = sourcesFree ? 0 : wayCost(way)
        const length = sourcesFree ? 0 : way.length
        if (drivableForward(way)) visit(way, true, cost, length, null)
        if (drivableBackward(way)) visit(way, false, cost, length, null)
    }

    while (heap.length) {
        const [cost, length, k] = pop()
        if (cost > best.get(k)) continue

        const { way, forward } = states.get(k)

        // a source that is also a goal is no drive at all
        if (goalIds.has(way.id) && previous.has(k)) {
            const path = []
            for (let at = k; at; at = previous.get(at))
                path.push(states.get(at))
            return path.reverse()
        }

        const exit = forward ? way.latLngs.at(-1) : way.latLngs[0]

        for (const nextId of way.connectedTo) {
            const next = ways[nextId]
            if (!next || next.id === way.id) continue

            const nextLength = length + next.length
            if (nextLength > maxLength) continue

            const nextCost = cost + wayCost(next)
            if (sameLatLng(next.latLngs[0], exit) && drivableForward(next))
                visit(next, true, nextCost, nextLength, k)
            if (sameLatLng(next.latLngs.at(-1), exit) && drivableBackward(next))
                visit(next, false, nextCost, nextLength, k)
        }
    }

    return null
}

// The roads from the route at `from` to the stop at `to`. `startWay` and `stopWay` are the
// route's ends, which say which way the route is growing:
// - past its end, from `from` on to `to`, when the drive that way runs on from the end;
// - before its start, from `to` to `from`, when the drive that way leads into the start;
// - otherwise filling a gap, whichever way there is a drive, `from` to `to` first.
// Returns { ways, forward, moveEnd, moveStart, length } or an { error }.
export function findRoute({ ways, from, to, startWay, stopWay }) {
    const straight = distance(from, to)
    if (straight > MAX_STRAIGHT_DISTANCE)
        return {
            error: `The stops are ${(straight / 1000).toFixed(1)} km apart; Find route goes up to ${MAX_STRAIGHT_DISTANCE / 1000} km.`,
        }

    const origin = nearestMemberWay(ways, from)
    if (!origin)
        return {
            error: `The first stop is not within ${NEAR_ROUTE_DISTANCE} m of a road on the route.`,
        }

    const targets = waysNear(ways, to)
    if (!targets.length)
        return {
            error: `No road a bus can use is within ${MAX_TARGET_DISTANCE} m of the second stop.`,
        }
    if (targets.some((way) => way.member))
        return {
            error: "The second stop is already beside a road on the route.",
        }

    // room to go round a river or a one-way system, without wandering off across the county
    const maxLength = Math.min(
        2.5 * MAX_STRAIGHT_DISTANCE,
        Math.max(3000, 2.5 * straight),
    )

    const onward = search(ways, [origin], targets, true, maxLength)
    const backward = search(ways, targets, [origin], false, maxLength)

    const passes = (path, way) =>
        Boolean(way) && path?.some((step) => step.way.id === way.id)

    let chosen
    if (onward && (origin.id === stopWay?.id || passes(onward, stopWay)))
        chosen = { path: onward, forward: true }
    else if (
        backward &&
        (origin.id === startWay?.id || passes(backward, startWay))
    )
        chosen = { path: backward, forward: false }
    else if (onward) chosen = { path: onward, forward: true }
    else if (backward) chosen = { path: backward, forward: false }
    else
        return {
            error: "No drive a bus can take was found between the stops in what is downloaded. A one-way the wrong way round, a missing link, or a road outside the downloaded area can each cause this.",
        }

    const added = chosen.path
        .filter((step) => !step.way.member)
        .map((step) => step.way)
    const length = added.reduce((sum, way) => sum + way.length, 0)
    const unset = !startWay && !stopWay

    return {
        ways: added,
        forward: chosen.forward,
        origin,
        // the end of the route moves to the far end of the new roads when they carry it on
        moveEnd:
            chosen.forward &&
            (unset || origin.id === stopWay?.id || passes(chosen.path, stopWay))
                ? added.at(-1)
                : null,
        moveStart:
            !chosen.forward &&
            (origin.id === startWay?.id || passes(chosen.path, startWay))
                ? added[0]
                : null,
        // a route with no ends yet starts where the drive did
        setStart: unset ? origin : null,
        length,
    }
}
