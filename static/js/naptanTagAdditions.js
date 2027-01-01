// NaPTAN tags the user chose to write to stops already in OSM. Nothing is written until
// upload, where each stop is fetched again and checked against what was shown here.
//
// Two kinds of change end up in the same place: tags the stop simply lacks, which are
// added, and tags NaPTAN disagrees with the stop about, which the mapper has to decide
// on one way or the other before the route can be uploaded.
const additions = new Map()

const additionKey = (stop) => `${stop.type},${stop.id}`

export const getTagAddition = (stop) => additions.get(additionKey(stop))

export function addTagAddition(stop, tags) {
    additions.set(additionKey(stop), {
        type: stop.type,
        id: Number.parseInt(stop.id, 10),
        tags: tags,
    })
}

export const removeTagAddition = (stop) => additions.delete(additionKey(stop))

export const tagAdditionCount = () => additions.size

// Tags the mapper typed into the stop form for a stop already in OSM, against what it
// was showing them at the time. Kept apart from the NaPTAN fills above because the two
// are allowed to write different things: the mapper's shelter and bench are nothing
// NaPTAN knows about.
const edits = new Map()

export const getStopEdit = (stop) => edits.get(additionKey(stop))

// `tags` is every field the form offers, an empty value meaning the tag should go.
// Anything that already says what the stop says is dropped, so a form saved untouched
// leaves nothing behind.
export function setStopEdit(stop, tags) {
    const key = additionKey(stop)
    const current = stop.tags ?? {}

    const changed = {}
    const expected = {}

    for (const [tagKey, value] of Object.entries(tags)) {
        const was = (current[tagKey] ?? "").trim()
        if (value.trim() === was) continue

        changed[tagKey] = value
        // absent from `expected` would mean "believed to have no such tag", which is
        // only true when it really has none
        if (was) expected[tagKey] = was
    }

    if (!Object.keys(changed).length) {
        edits.delete(key)
        return false
    }

    edits.set(key, {
        type: stop.type,
        id: Number.parseInt(stop.id, 10),
        tags: changed,
        expected: expected,
    })
    return true
}

export const removeStopEdit = (stop) => edits.delete(additionKey(stop))

export const stopEditCount = () => edits.size

// what the stop will say once everything queued against it is uploaded
export function editedTags(stop) {
    const edit = getStopEdit(stop)
    if (!edit) return stop.tags ?? {}

    const result = { ...(stop.tags ?? {}) }

    for (const [key, value] of Object.entries(edit.tags)) {
        if (value.trim()) result[key] = value
        else delete result[key]
    }

    return result
}

// The tags every bus stop platform should carry, filled in where the mapper chose to on a
// stop lacking any of them. Mirrors PLATFORM_TAGS in naptan_tags.py, which lets each key
// write this value and no other.
export const PLATFORM_TAGS = { highway: "bus_stop", public_transport: "platform", bus: "yes" }

const platformFills = new Map()

// The platform tags the stop has no value for, or null when it needs none. A key holding
// something else, such as highway=platform on a platform way, is the mapper's to judge.
export function missingPlatformTags(stop) {
    const tags = stop.tags ?? {}
    const missing = Object.fromEntries(Object.entries(PLATFORM_TAGS).filter(([key]) => !(tags[key] ?? "").trim()))
    return Object.keys(missing).length ? missing : null
}

export const getPlatformFill = (stop) => platformFills.get(additionKey(stop))

// `tags` is what was missing when it was offered, so a stop is only given those
export function addPlatformFill(stop, tags) {
    platformFills.set(additionKey(stop), { type: stop.type, id: Number.parseInt(stop.id, 10), tags: tags })
}

export const removePlatformFill = (stop) => platformFills.delete(additionKey(stop))

// What a stop with no pole or sign should say. Mirrors POLELESS_TAGS in naptan_tags.py,
// which lets each key write this value and no other. A new stop is given these with the
// rest of its NaPTAN tags; for one already in OSM the mapper is asked.
export const POLELESS_TAGS = { physically_present: "no", flag: "no" }

// the NaPTAN stop types with no pole, and what each is called
const POLELESS_TYPES = { CUS: "unmarked", HAR: "hail-and-ride" }

const polelessFills = new Map()

// The NaPTAN stop type of a stop that has no pole, as { code, label }, or null. NaPTAN's
// own value comes before the stop's, unless the mapper chose to keep what OSM says.
export function polelessType(stop, suggestion) {
    const key = "naptan:BusStopType"
    const differing = suggestion?.differing?.[key]
    const kept = differing && getDecision(stop, key, differing) === "osm"
    const code = ((!kept && differing) || suggestion?.tags?.[key] || stop.tags?.[key] || "").trim()
    return Object.hasOwn(POLELESS_TYPES, code) ? { code: code, label: POLELESS_TYPES[code] } : null
}

// The poleless tags the stop has no value for, or null when it needs none. One said to
// have a flag, or to be there, was seen by someone, so neither is offered for it.
export function missingPolelessTags(stop) {
    const tags = editedTags(stop)
    const entries = Object.entries(POLELESS_TAGS)
    if (entries.some(([key, value]) => !["", value].includes((tags[key] ?? "").trim()))) return null

    const missing = Object.fromEntries(entries.filter(([key]) => !(tags[key] ?? "").trim()))
    return Object.keys(missing).length ? missing : null
}

export const getPolelessFill = (stop) => polelessFills.get(additionKey(stop))

export function addPolelessFill(stop, tags) {
    polelessFills.set(additionKey(stop), { type: stop.type, id: Number.parseInt(stop.id, 10), tags: tags })
}

export const removePolelessFill = (stop) => polelessFills.delete(additionKey(stop))

// stops with any tag change to write: a fill, an accepted replacement or a hand edit
export const tagChangeCount = () => tagAdditionsPayload().length

// mirrors make_comment() in main.py, which counts one stop under each kind it carries
export function tagChangeCounts() {
    const counts = { edited: 0, naptan: 0, platform: 0 }

    for (const stop of tagAdditionsPayload()) {
        const filled = Object.keys(stop.tags).filter((key) => !stop.byHand.includes(key))
        if (stop.byHand.length) counts.edited++
        if (filled.some((key) => !(key in PLATFORM_TAGS))) counts.naptan++
        if (filled.some((key) => key in PLATFORM_TAGS)) counts.platform++
    }

    return counts
}

// A decision is remembered against the value NaPTAN gave at the time, so a stop whose
// NaPTAN record changes afterwards comes back for a fresh decision rather than keeping
// an answer to a question nobody was asked.
const decisions = new Map()

const decisionKey = (stop, tagKey, naptanValue) => `${additionKey(stop)}|${tagKey}|${naptanValue}`

export const getDecision = (stop, tagKey, naptanValue) =>
    decisions.get(decisionKey(stop, tagKey, naptanValue))?.decision

// `decision` is "naptan" to take NaPTAN's value, or "osm" to keep the one already there.
export function setDecision(stop, tagKey, naptanValue, decision) {
    decisions.set(decisionKey(stop, tagKey, naptanValue), {
        decision: decision,
        type: stop.type,
        id: Number.parseInt(stop.id, 10),
        tagKey: tagKey,
        naptanValue: naptanValue,
        // what the stop says now, so the upload can tell a value changed since
        osmValue: stop.tags?.[tagKey] ?? "",
    })
}

// The keys of `differing` this stop still has no answer for.
export const undecidedKeys = (stop, differing) =>
    Object.entries(differing ?? {})
        .filter(([tagKey, value]) => !getDecision(stop, tagKey, value))
        .map(([tagKey]) => tagKey)

export const hasUndecided = (stop, differing) => undecidedKeys(stop, differing).length > 0

const acceptedDecisions = () => Array.from(decisions.values()).filter((entry) => entry.decision === "naptan")

export const acceptedCount = () => acceptedDecisions().length

// every decision made about one stop, for when what it is being compared with changes
export function clearDecisions(stop) {
    const prefix = `${additionKey(stop)}|`
    for (const key of decisions.keys()) if (key.startsWith(prefix)) decisions.delete(key)
}

// The NaPTAN record the mapper linked a stop to by hand, in place of the one matching
// found (or did not find). Kept here rather than with the download, which every merge
// replaces, so a fresh download is given it again.
const links = new Map()

export const getNaptanLink = (stop) => links.get(additionKey(stop))

export function setNaptanLink(stop, record) {
    links.set(additionKey(stop), record)
    // fills and answers were about the record it was linked to before
    removeTagAddition(stop)
    removePolelessFill(stop)
    clearDecisions(stop)
}

export const naptanLinks = () => Array.from(links.entries())

// Mirrors NAPTAN_KEYS and missing_tags() / differing_tags() in naptan_tags.py: what a
// stop lacks of a NaPTAN record, to fill in, and what it holds differently, to decide.
export const NAPTAN_KEYS = [
    "name",
    "ref",
    "local_ref",
    "naptan:AtcoCode",
    "naptan:NaptanCode",
    "naptan:CommonName",
    "naptan:ShortCommonName",
    "naptan:Landmark",
    "naptan:Street",
    "naptan:Crossing",
    "naptan:Indicator",
    "naptan:Bearing",
    "naptan:BusStopType",
    "naptan:Notes",
    "naptan:AdministrativeAreaRef",
]

const CASE_INSENSITIVE_KEYS = new Set([
    "name",
    "naptan:CommonName",
    "naptan:ShortCommonName",
    "naptan:Landmark",
    "naptan:Street",
    "naptan:Crossing",
    "naptan:Indicator",
    "naptan:Notes",
])

const LOCAL_REF_RE = /^(?:stop|stand|stance|bay)\s+([a-z0-9]{1,4})$/i

export function stopLetter(localRef) {
    const value = (localRef ?? "").trim()
    const match = value.match(LOCAL_REF_RE)
    return match ? match[1].toUpperCase() : value.toUpperCase()
}

export function naptanComparison(osmTags, naptanTags) {
    const tags = {}
    const differing = {}

    for (const key of NAPTAN_KEYS) {
        const naptanValue = (naptanTags[key] ?? "").trim()
        const osmValue = (osmTags[key] ?? "").trim()
        if (!naptanValue) continue

        if (!osmValue) {
            tags[key] = naptanTags[key]
            continue
        }

        if (naptanValue === osmValue) continue
        if (CASE_INSENSITIVE_KEYS.has(key) && osmValue.toLowerCase() === naptanValue.toLowerCase()) continue
        if (key === "local_ref" && stopLetter(osmValue) === stopLetter(naptanValue)) continue

        differing[key] = naptanValue
    }

    return { tags, differing }
}

export function clearTagAdditions() {
    additions.clear()
    decisions.clear()
    links.clear()
    edits.clear()
    platformFills.clear()
    polelessFills.clear()
}

// Fills and accepted replacements for the same stop travel together, as one change to
// one element. `expected` carries what each replaced value was, so the upload refuses a
// value that has changed since rather than overwriting it.
export function tagAdditionsPayload() {
    const byStop = new Map()

    for (const addition of additions.values()) {
        byStop.set(`${addition.type},${addition.id}`, {
            type: addition.type,
            id: addition.id,
            tags: { ...addition.tags },
            expected: {},
            byHand: [],
        })
    }

    for (const entry of acceptedDecisions()) {
        const key = `${entry.type},${entry.id}`
        const stop = byStop.get(key) ?? {
            type: entry.type,
            id: entry.id,
            tags: {},
            expected: {},
            byHand: [],
        }

        stop.tags[entry.tagKey] = entry.naptanValue
        stop.expected[entry.tagKey] = entry.osmValue
        byStop.set(key, stop)
    }

    // never typed, and only ever a key the stop has none of
    for (const fill of [...platformFills.values(), ...polelessFills.values()]) {
        const key = `${fill.type},${fill.id}`
        const stop = byStop.get(key) ?? {
            type: fill.type,
            id: fill.id,
            tags: {},
            expected: {},
            byHand: [],
        }

        Object.assign(stop.tags, fill.tags)
        byStop.set(key, stop)
    }

    // last, so a value the mapper typed wins over the one NaPTAN offered for the same key
    for (const edit of edits.values()) {
        const key = `${edit.type},${edit.id}`
        const stop = byStop.get(key) ?? {
            type: edit.type,
            id: edit.id,
            tags: {},
            expected: {},
            byHand: [],
        }

        for (const [tagKey, value] of Object.entries(edit.tags)) {
            stop.tags[tagKey] = value
            stop.byHand.push(tagKey)

            if (edit.expected[tagKey]) stop.expected[tagKey] = edit.expected[tagKey]
            else delete stop.expected[tagKey]
        }

        byStop.set(key, stop)
    }

    return Array.from(byStop.values())
}
