// Run with: node --test "tests/js/*.mjs"
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import {
    addTagAddition,
    clearTagAdditions,
    editedTags,
    getDecision,
    hasUndecided,
    removeStopEdit,
    setDecision,
    setStopEdit,
    tagAdditionsPayload,
    tagChangeCount,
    undecidedKeys,
} from "../../static/js/naptanTagAdditions.js"

const stop = (over = {}) => ({
    type: "node",
    id: "42",
    tags: { name: "High St", naptan: "x" },
    ...over,
})

const DIFFERING = { name: "High Street" }

beforeEach(clearTagAdditions)

test("a disagreement is undecided until it is answered", () => {
    const osmStop = stop()

    assert.deepEqual(undecidedKeys(osmStop, DIFFERING), ["name"])
    assert.ok(hasUndecided(osmStop, DIFFERING))

    setDecision(osmStop, "name", "High Street", "naptan")

    assert.deepEqual(undecidedKeys(osmStop, DIFFERING), [])
    assert.equal(hasUndecided(osmStop, DIFFERING), false)
})

test("a stop with nothing to decide is never undecided", () => {
    assert.equal(hasUndecided(stop(), {}), false)
    assert.equal(hasUndecided(stop(), undefined), false)
})

test("taking NaPTAN's value sends it, with the value it replaces", () => {
    setDecision(stop(), "name", "High Street", "naptan")

    assert.deepEqual(tagAdditionsPayload(), [
        {
            type: "node",
            id: 42,
            tags: { name: "High Street" },
            expected: { name: "High St" },
            byHand: [],
        },
    ])
})

test("keeping the stop's value changes nothing in OSM", () => {
    const osmStop = stop()
    setDecision(osmStop, "name", "High Street", "osm")

    assert.equal(getDecision(osmStop, "name", "High Street"), "osm")
    assert.equal(hasUndecided(osmStop, DIFFERING), false)
    assert.deepEqual(tagAdditionsPayload(), [], "decided, but nothing to write")
})

test("a decision does not carry over to a different NaPTAN value", () => {
    const osmStop = stop()
    setDecision(osmStop, "name", "High Street", "osm")

    // NaPTAN changed its mind, so the mapper is asked again
    assert.ok(hasUndecided(osmStop, { name: "Market Square" }))
})

test("a fill and an accepted replacement are one change to one stop", () => {
    const osmStop = stop()
    addTagAddition(osmStop, { "naptan:Bearing": "NE" })
    setDecision(osmStop, "name", "High Street", "naptan")

    const payload = tagAdditionsPayload()
    assert.equal(payload.length, 1)
    assert.deepEqual(payload[0].tags, { "naptan:Bearing": "NE", name: "High Street" })
    // the fill expects no value to be there; the replacement expects the old one
    assert.deepEqual(payload[0].expected, { name: "High St" })
    assert.equal(tagChangeCount(), 1)
})

test("two stops are counted and sent separately", () => {
    setDecision(stop({ id: "42" }), "name", "High Street", "naptan")
    setDecision(stop({ id: "43" }), "name", "Low Street", "naptan")

    assert.equal(tagChangeCount(), 2)
})

test("a decision on a stop with no such tag expects nothing", () => {
    setDecision(stop({ tags: {} }), "name", "High Street", "naptan")

    assert.deepEqual(tagAdditionsPayload()[0].expected, { name: "" })
})

test("what the mapper types is sent with what the form was showing", () => {
    const osmStop = stop()
    setStopEdit(osmStop, {
        name: "Market Square",
        local_ref: "",
        shelter: "yes",
        bench: "",
    })

    assert.deepEqual(tagAdditionsPayload(), [
        {
            type: "node",
            id: 42,
            tags: { name: "Market Square", shelter: "yes" },
            expected: { name: "High St" },
            byHand: ["name", "shelter"],
        },
    ])
})

test("a field left as it was is not sent", () => {
    const osmStop = stop()
    setStopEdit(osmStop, { name: "High St", shelter: "" })

    assert.deepEqual(tagAdditionsPayload(), [], "nothing changed, so nothing to write")
})

test("emptying a tag the stop has is sent as a removal, with what it held", () => {
    const osmStop = { ...stop(), tags: { name: "High St", bench: "yes" } }
    setStopEdit(osmStop, { bench: "" })

    const [payload] = tagAdditionsPayload()
    assert.deepEqual(payload.tags, { bench: "" })
    assert.deepEqual(payload.expected, { bench: "yes" })
})

test("a hand edit and a NaPTAN fill reach the stop as one change", () => {
    const osmStop = stop()
    addTagAddition(osmStop, { "naptan:Bearing": "NE" })
    setStopEdit(osmStop, { name: "Market Square" })

    const [payload] = tagAdditionsPayload()
    assert.deepEqual(payload.tags, { "naptan:Bearing": "NE", name: "Market Square" })
    assert.deepEqual(payload.byHand, ["name"], "only the typed one is the mapper's")
})

test("what the mapper typed wins over what NaPTAN offered for the same tag", () => {
    const osmStop = stop()
    setDecision(osmStop, "name", "High Street", "naptan")
    setStopEdit(osmStop, { name: "Market Square" })

    const [payload] = tagAdditionsPayload()
    assert.equal(payload.tags.name, "Market Square")
    assert.equal(payload.expected.name, "High St", "still the value OSM actually holds")
})

test("taking the edit back leaves nothing to upload", () => {
    const osmStop = stop()
    setStopEdit(osmStop, { name: "Market Square" })
    removeStopEdit(osmStop)

    assert.deepEqual(tagAdditionsPayload(), [])
})

test("the edited tags are what the stop will say", () => {
    const osmStop = { ...stop(), tags: { name: "High St", bench: "yes" } }
    setStopEdit(osmStop, { name: "Market Square", bench: "" })

    assert.deepEqual(editedTags(osmStop), { name: "Market Square" })
})

test("a NaPTAN record is compared as the server compares it", async () => {
    const { naptanComparison } = await import("../../static/js/naptanTagAdditions.js")

    const result = naptanComparison(
        { name: "Police HQ", local_ref: "Bay 1", "naptan:AtcoCode": "0100A", shelter: "yes" },
        { name: "Police Hq", local_ref: "1", "naptan:AtcoCode": "0100B", "naptan:Street": "High St", bench: "yes" },
    )

    assert.deepEqual(result.tags, { "naptan:Street": "High St" })
    assert.deepEqual(result.differing, { "naptan:AtcoCode": "0100B" })
})

test("relinking a stop drops what was decided and filled against the old record", async () => {
    const m = await import("../../static/js/naptanTagAdditions.js")
    m.clearTagAdditions()
    const stop = { type: "node", id: "77", tags: { name: "Old" } }

    m.addTagAddition(stop, { "naptan:AtcoCode": "A" })
    m.setDecision(stop, "name", "New", "naptan")
    m.setNaptanLink(stop, { atcoCode: "B", tags: {} })

    assert.equal(m.getTagAddition(stop), undefined)
    assert.equal(m.getDecision(stop, "name", "New"), undefined)
    assert.equal(m.getNaptanLink(stop).atcoCode, "B")
    assert.deepEqual(m.tagAdditionsPayload(), [])
})

test("the extra NaPTAN fields are suggested as the viewer suggests them", async () => {
    const { naptanComparison } = await import("../../static/js/naptanTagAdditions.js")

    const result = naptanComparison(
        { "naptan:Landmark": "POST OFFICE", "naptan:BusStopType": "MKD" },
        {
            "naptan:Landmark": "Post Office",
            "naptan:BusStopType": "CUS",
            "naptan:AdministrativeAreaRef": "111",
            "naptan:ShortCommonName": "Union Gv",
        },
    )

    assert.deepEqual(result.tags, { "naptan:ShortCommonName": "Union Gv", "naptan:AdministrativeAreaRef": "111" })
    assert.deepEqual(result.differing, { "naptan:BusStopType": "CUS" })
})

const POLELESS = { physically_present: "no", flag: "no" }

test("poleless tags are kept out of the NaPTAN fill", async () => {
    const { naptanComparison } = await import("../../static/js/naptanTagAdditions.js")

    assert.deepEqual(naptanComparison({}, POLELESS), { tags: {}, differing: {} })
})

test("poleless tags are only offered where no mapper found a pole", async () => {
    const { missingPolelessTags } = await import("../../static/js/naptanTagAdditions.js")
    const missing = (tags) => missingPolelessTags({ type: "node", id: "90", tags })

    assert.deepEqual(missing({}), POLELESS)
    assert.deepEqual(missing({ flag: "no" }), { physically_present: "no" })
    assert.equal(missing(POLELESS), null)
    assert.equal(missing({ flag: "yes" }), null)
    assert.equal(missing({ physically_present: "yes" }), null)
})

test("the stop type is NaPTAN's unless the mapper kept OSM's", async () => {
    const m = await import("../../static/js/naptanTagAdditions.js")
    m.clearTagAdditions()
    const key = "naptan:BusStopType"
    const stop = { type: "node", id: "91", tags: { [key]: "MKD" } }

    assert.equal(m.polelessType(stop, undefined), null)
    assert.equal(m.polelessType({ ...stop, tags: { [key]: "CUS" } }, undefined).label, "unmarked")
    assert.equal(m.polelessType({ ...stop, tags: {} }, { tags: { [key]: "HAR" } }).label, "hail-and-ride")
    assert.equal(m.polelessType(stop, { differing: { [key]: "CUS" } }).code, "CUS")

    m.setDecision(stop, key, "CUS", "osm")
    assert.equal(m.polelessType(stop, { differing: { [key]: "CUS" } }), null)
})

test("a poleless fill is uploaded as NaPTAN's, and a typed value wins over it", async () => {
    const m = await import("../../static/js/naptanTagAdditions.js")
    m.clearTagAdditions()
    const stop = { type: "node", id: "92", tags: {} }

    m.addPolelessFill(stop, POLELESS)
    assert.deepEqual(m.tagAdditionsPayload(), [{ type: "node", id: 92, tags: POLELESS, expected: {}, byHand: [] }])
    assert.deepEqual(m.tagChangeCounts(), { edited: 0, naptan: 1, platform: 0 })

    m.setStopEdit(stop, { flag: "yes" })
    assert.equal(m.missingPolelessTags(stop), null)
    assert.equal(m.tagAdditionsPayload()[0].tags.flag, "yes")

    m.clearTagAdditions()
    assert.deepEqual(m.tagAdditionsPayload(), [])
})
