// Run with: node --test "tests/js/*.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"

import {
    buildEntries,
    isDuplicate,
    isModified,
    tagsFromEntries,
    visibleEntries,
} from "../../static/js/tagEntries.js"

const FEATURED = ["name", "ref", "roundtrip"]

test("featured keys are always offered, in the order given", () => {
    const entries = buildEntries({ ref: "71" }, FEATURED)

    assert.deepEqual(entries, [
        { key: "name", value: "" },
        { key: "ref", value: "71" },
        { key: "roundtrip", value: "" },
    ])
})

test("the rest follow the featured ones, sorted", () => {
    const entries = buildEntries(
        { type: "route", ref: "71", colour: "red" },
        FEATURED,
    )

    assert.deepEqual(
        entries.map((entry) => entry.key),
        ["name", "ref", "roundtrip", "colour", "type"],
    )
})

test("a relation with no tags still offers every featured key", () => {
    assert.deepEqual(
        buildEntries({}, FEATURED).map((entry) => entry.value),
        ["", "", ""],
    )
})

test("the working copy is what the rows amount to, trimmed", () => {
    const tags = tagsFromEntries([
        { key: " name ", value: " Bus 71 " },
        { key: "ref", value: "71" },
    ])

    assert.deepEqual(tags, { name: "Bus 71", ref: "71" })
})

// an emptied-out field is how the editor says "delete this tag"
test("a row with no value is not a tag", () => {
    assert.deepEqual(
        tagsFromEntries([
            { key: "name", value: "" },
            { key: "ref", value: "  " },
        ]),
        {},
    )
})

test("a row with no key yet is not a tag", () => {
    assert.deepEqual(tagsFromEntries([{ key: "", value: "something" }]), {})
})

test("a value differing from what was loaded is modified", () => {
    const original = { name: "Bus 71", ref: "71" }

    assert.equal(isModified({ key: "name", value: "Bus 72" }, original), true)
    assert.equal(isModified({ key: "name", value: "Bus 71" }, original), false)
    // whitespace alone is not an edit, being trimmed before it is submitted
    assert.equal(
        isModified({ key: "name", value: " Bus 71 " }, original),
        false,
    )
})

test("filling in a key the relation never had is modified", () => {
    assert.equal(isModified({ key: "colour", value: "red" }, {}), true)
    assert.equal(isModified({ key: "colour", value: "" }, {}), false)
})

test("clearing a value the relation had is modified", () => {
    assert.equal(
        isModified({ key: "name", value: "" }, { name: "Bus 71" }),
        true,
    )
})

// a row whose key is still being typed has nothing to compare against
test("a keyless row counts as modified once something is typed into it", () => {
    assert.equal(isModified({ key: "", value: "" }, {}), false)
    assert.equal(isModified({ key: "", value: "red" }, {}), true)
})

// a key typed into two rows at once would silently lose one of them
test("a key used by two rows is a duplicate in both", () => {
    const entries = [
        { key: "colour", value: "red" },
        { key: "colour", value: "blue" },
        { key: "ref", value: "71" },
    ]

    assert.equal(isDuplicate(entries[0], entries), true)
    assert.equal(isDuplicate(entries[1], entries), true)
    assert.equal(isDuplicate(entries[2], entries), false)
})

test("a key is a duplicate however it is spaced", () => {
    const entries = [
        { key: "colour", value: "red" },
        { key: " colour ", value: "blue" },
    ]

    assert.equal(isDuplicate(entries[0], entries), true)
})

test("rows without a key yet are not duplicates of each other", () => {
    const entries = [
        { key: "", value: "" },
        { key: "", value: "" },
    ]

    assert.equal(isDuplicate(entries[0], entries), false)
})

test("only the featured rows are shown until every tag is asked for", () => {
    const entries = buildEntries({ ref: "71", colour: "red" }, FEATURED)

    assert.deepEqual(
        visibleEntries(entries, FEATURED, false).map((entry) => entry.key),
        ["name", "ref", "roundtrip"],
    )
    assert.equal(visibleEntries(entries, FEATURED, true).length, 4)
})

// buildEntries is what setTag looks a key up in, so a featured key is always there to
// find even when the relation does not have it
test("a featured key is present to be set even when the relation lacks it", () => {
    const entries = buildEntries({ name: "Bus 9" }, FEATURED)

    assert.ok(
        entries.some((entry) => entry.key === "ref" && entry.value === ""),
    )
})

test("tags written as text are read back the same", async () => {
    const { parseTagText, tagsToText } = await import("../../static/js/tagEntries.js")
    const tags = { name: "High Street", "naptan:AtcoCode": "0100BRP90311", note: "a=b" }

    assert.deepEqual(parseTagText(tagsToText(tags)), { tags, errors: [] })
})

test("pasted text is trimmed, skips blank lines and splits on the first =", async () => {
    const { parseTagText } = await import("../../static/js/tagEntries.js")

    const { tags, errors } = parseTagText("  name = Stop A \n\n\r\nurl=https://x.test/?a=b\n")

    assert.deepEqual(tags, { name: "Stop A", url: "https://x.test/?a=b" })
    assert.deepEqual(errors, [])
})

test("lines that are not a tag, or repeat a key, are reported with their number", async () => {
    const { parseTagText } = await import("../../static/js/tagEntries.js")

    const { tags, errors } = parseTagText("name=A\nshelter yes\n=no\nname=B")

    assert.deepEqual(tags, { name: "A" })
    assert.deepEqual(
        errors.map((error) => error.line),
        [2, 3, 4],
    )
})

const ROUTE = { type: "route", route: "bus", "public_transport:version": "2" }

test("a route copied from the NaPTAN Viewer needs nothing put back", async () => {
    const { parseTagText, restoreRequiredTags } = await import("../../static/js/tagEntries.js")

    const { tags, errors } = parseTagText(
        "type=route\nroute=bus\nref=198\nname=Bus 198: Four Roads → Carmarthen\n" +
            "via=Mynyddygarreg;Kidwelly\ncolour=#a4e6f7\nopening_hours=Mo-Sa 07:50-17:56\npublic_transport:version=2",
    )

    assert.deepEqual(errors, [])
    assert.equal(tags.name, "Bus 198: Four Roads → Carmarthen")
    assert.deepEqual(restoreRequiredTags(tags, ROUTE, true), { tags, restored: {} })
})

test("required tags left out, or emptied, are put back", async () => {
    const { restoreRequiredTags } = await import("../../static/js/tagEntries.js")

    const { tags, restored } = restoreRequiredTags({ ref: "198", route: "", type: "route" }, ROUTE, true)

    assert.deepEqual(tags, { ref: "198", ...ROUTE })
    assert.deepEqual(restored, { route: "bus", "public_transport:version": "2" })
})

test("a required tag with another value is only replaced when it is forced", async () => {
    const { restoreRequiredTags } = await import("../../static/js/tagEntries.js")
    const required = { highway: "bus_stop", bus: "yes" }

    assert.deepEqual(restoreRequiredTags({ highway: "platform" }, required).tags, { highway: "platform", bus: "yes" })
    assert.deepEqual(restoreRequiredTags({ highway: "platform" }, required, true).tags, required)
})

test("a locked tag the route has no value for is refused, and the others are kept", async () => {
    const { checkLockedTags } = await import("../../static/js/tagEntries.js")

    const { tags, restored, refused } = checkLockedTags(
        { ref: "44", route: "tram", "public_transport:version": "2" },
        ["type", "route", "public_transport:version"],
        { type: "route", route: "bus" },
    )

    assert.deepEqual(tags, { ref: "44", type: "route", route: "bus" })
    assert.deepEqual(restored, { type: "route", route: "bus" })
    assert.deepEqual(refused, ["public_transport:version"])
})

// The editor reads its elements from the page as it loads, so it is given stand-ins that
// do no more than hold what is put in them.
const element = () => {
    const children = new Map()
    const buttons = []
    return {
        value: "",
        listeners: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        style: { setProperty() {} },
        dataset: {},
        setAttribute() {},
        append() {},
        appendChild() {},
        after() {},
        focus() {},
        replaceChildren() {},
        addEventListener(type, listener) {
            this.listeners[type] = listener
        },
        querySelector(selector) {
            if (!children.has(selector)) children.set(selector, element())
            return children.get(selector)
        },
        querySelectorAll() {
            if (!buttons.length) buttons.push(element(), element())
            return buttons
        },
    }
}

for (const loadedVersion of [undefined, "1"]) {
    for (const pasted of ["ref=44\npublic_transport:version=2", "ref=44"]) {
        test(`converting from version ${loadedVersion}, pasting ${JSON.stringify(pasted)} keeps version 2`, async (t) => {
            const elements = new Map()
            const { document: documentBefore, CSS: cssBefore } = globalThis
            t.after(() => {
                globalThis.document = documentBefore
                globalThis.CSS = cssBefore
            })
            globalThis.CSS = { supports: () => false }
            globalThis.document = {
                createElement: element,
                querySelector: () => null,
                getElementById: (id) => {
                    if (!elements.has(id)) elements.set(id, element())
                    return elements.get(id)
                },
            }

            // the same instance the editor imports
            const { startConversion, endConversion } = await import("../../static/js/ptv2Conversion.js")
            t.after(endConversion)
            const editor = await import(`../../static/js/relationTagEditor.js?${loadedVersion}${pasted.length}`)

            const loaded = { type: "route", route: "bus", ref: "44" }
            if (loadedVersion) loaded["public_transport:version"] = loadedVersion
            editor.processRelationTags({ tags: loaded })
            startConversion({ members: [] })
            editor.setRelationTag("public_transport:version", "2")

            elements.get("edit-tags-mode").querySelectorAll("button")[1].onclick()
            const textarea = elements.get("edit-tags-text").querySelector("textarea")
            textarea.value = pasted
            textarea.listeners.input()

            assert.equal(editor.relationTags["public_transport:version"], "2")
            assert.equal(editor.relationTagsOriginal["public_transport:version"], loadedVersion)
        })
    }
}
