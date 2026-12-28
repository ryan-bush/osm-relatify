// The order the mapper arranged the route's stops in, and what each visit is for.
//
// The route still decides the order: a relation lists its stops the way the bus drives
// past them. Where the ways leave a choice - a lane served on the way into a village or
// on the way out - the route takes the one that keeps to this plan. Until the mapper
// arranges anything there is no plan, and the route picks as it always has.
//
// Each entry is one visit: { id, role }, where id is the stop's platform, or its stop
// position without one, and role is "auto", "both", "entry_only" or "exit_only". A stop
// served twice is in the plan twice. A visit the mapper moved also has moved: true, and
// the route puts those in their places ahead of the ones that were left alone.
//
// Moving stops makes a draft first, which can hold any number of moves. An order is often
// only one the ways can drive once it is complete, so it is not checked until it is applied.

export const ROLE_LABELS = {
    both: "Pick up and set down",
    entry_only: "Pick up only",
    exit_only: "Set down only",
}

let stopPlan = null
let stopDraft = null
let replacedPlan = null

export const isStopPlanSet = () => stopPlan !== null

export const stopPlanPayload = () => stopPlan ?? []

export function setStopPlan(entries) {
    replacedPlan = stopPlan
    stopPlan = entries
}

export function resetStopPlan() {
    stopPlan = null
    stopDraft = null
    replacedPlan = null
}

export const isStopOrderDrafted = () => stopDraft !== null

export const stopOrderDraft = () => stopDraft

export function setStopDraft(entries) {
    stopDraft = entries
}

export function applyStopDraft() {
    setStopPlan(stopDraft)
    stopDraft = null
}

// Makes the plan last set a draft again, unless there is a newer one, and goes back to the
// plan before it.
export function unapplyStopPlan() {
    stopDraft ??= stopPlan
    stopPlan = replacedPlan
}

// Whether two orders make the same visits, for the same purposes.
export const isSameOrder = (a, b) =>
    a.length === b.length && a.every((entry, i) => entry.id === b[i].id && entry.role === b[i].role)

// The route can change under a draft, when a way or a stop is edited on the map. The draft
// keeps its order, without the stops that left the route and with new ones where it has them.
export function rebaseDraft(draft, busStops) {
    const ids = busStops.map(visitId)
    const listed = new Set(ids)
    const result = draft.filter((entry) => listed.has(entry.id))

    for (const [index, id] of ids.entries()) {
        if (result.some((entry) => entry.id === id)) continue

        const after = index === 0 ? -1 : result.findLastIndex((entry) => entry.id === ids[index - 1])
        result.splice(after + 1, 0, { id, role: "auto" })
    }

    return result
}

export const visitId = (collection) => (collection.platform ?? collection.stop).id

// The route's stops as a plan, keeping the role the mapper set for each visit: the nth
// visit to a stop has the role of the nth time the plan has it.
export function planFromRoute(busStops, plan = stopPlan) {
    const planned = new Map()
    for (const entry of plan ?? []) {
        if (!planned.has(entry.id)) planned.set(entry.id, [])
        planned.get(entry.id).push(entry.role)
    }

    const seen = new Map()
    return busStops.map((collection) => {
        const id = visitId(collection)
        const visit = seen.get(id) ?? 0
        seen.set(id, visit + 1)
        return { id, role: planned.get(id)?.[visit] ?? "auto" }
    })
}

export function moveVisit(entries, from, to) {
    const result = [...entries]
    const [moved] = result.splice(from, 1)
    result.splice(to, 0, { ...moved, moved: true })
    return result
}

// The route lists the extra visit wherever it next serves the stop; until then it goes
// right after the first.
export function serveAgain(entries, index) {
    const result = [...entries]
    result.splice(index + 1, 0, { id: entries[index].id, role: "auto" })
    return result
}

export function removeVisit(entries, index) {
    return entries.filter((_, i) => i !== index)
}

export function setRole(entries, index, role) {
    return entries.map((entry, i) => (i === index ? { ...entry, role } : entry))
}

const listedPlan = (plan, listedIds) => {
    const listed = new Set(listedIds)
    return plan.filter((entry) => listed.has(entry.id))
}

// Where the route makes each planned visit, or -1 where it does not make it. The nth time
// the plan has a stop is the nth time the route visits it.
function visitIndexes(wanted, listedIds) {
    const indexes = new Map()
    for (const [i, id] of listedIds.entries()) indexes.set(id, [...(indexes.get(id) ?? []), i])
    return wanted.map(({ id }) => indexes.get(id).shift() ?? -1)
}

// The visits the mapper asked for that the route could not give them: any it does not make
// at all, the ones moved that are not between the nearest visits left alone either side of
// them, and the ones moved that come before another they were put after.
export function visitsNotMet(plan, listedIds) {
    const wanted = listedPlan(plan, listedIds)
    const at = visitIndexes(wanted, listedIds)
    const isAnchor = (entry, i) => !entry.moved && at[i] !== -1
    let lastMoved = -1

    return wanted.filter((entry, i) => {
        if (at[i] === -1) return true
        if (!entry.moved) return false

        const before = wanted.findLastIndex((other, j) => j < i && isAnchor(other, j))
        const after = wanted.findIndex((other, j) => j > i && isAnchor(other, j))
        if (at[before] > at[i] || at[after] < at[i] || lastMoved > at[i]) return true

        lastMoved = at[i]
        return false
    })
}

// The planned visits the route does not make in the planned order. Stops no longer on the
// route are left out: they have no place to be put in.
export function visitsOutOfPlace(plan, listedIds) {
    const wanted = listedPlan(plan, listedIds)

    // the longest common subsequence of the two, from each pair of positions onwards
    const lengths = Array.from({ length: wanted.length + 1 }, () => new Array(listedIds.length + 1).fill(0))
    for (let i = wanted.length - 1; i >= 0; i--)
        for (let j = listedIds.length - 1; j >= 0; j--)
            lengths[i][j] =
                wanted[i].id === listedIds[j]
                    ? lengths[i + 1][j + 1] + 1
                    : Math.max(lengths[i + 1][j], lengths[i][j + 1])

    const outOfPlace = []
    let j = 0
    for (const [i, entry] of wanted.entries()) {
        while (j < listedIds.length && listedIds[j] !== entry.id && lengths[i][j + 1] === lengths[i][j]) j++
        if (listedIds[j] === entry.id) j++
        else outOfPlace.push(entry)
    }
    return outOfPlace
}
