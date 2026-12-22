import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import {
    dismissReturn,
    endConversion,
    isConverting,
    isCreatingReturn,
    isOtherDirectionWarning,
    noteConversionUploaded,
    pendingReturn,
    setOneWay,
    startConversion,
    startReturn,
} from "../../static/js/ptv2Conversion.js"

const members = [{ type: "way", ref: 10, role: "" }]

beforeEach(() => {
    endConversion()
    dismissReturn()
})

test("uploading a converted route leaves its return to create", () => {
    startConversion({ tags: {}, members })
    assert.deepEqual(noteConversionUploaded(1, { name: "A => B" }), { id: 1, name: "A => B", members })

    endConversion()
    assert.equal(isConverting(), false)
    assert.equal(pendingReturn().id, 1)
})

test("a loop has no return", () => {
    startConversion({ tags: {}, members })
    assert.equal(noteConversionUploaded(1, { roundtrip: "yes" }), null)
})

test("a route that already runs one way has no return, unless the mapper says otherwise", () => {
    startConversion({ tags: {}, members, oneWay: true })
    assert.equal(noteConversionUploaded(1, {}), null)

    setOneWay(false)
    assert.equal(noteConversionUploaded(1, {}).id, 1)
})

test("any other route has no return", () => {
    assert.equal(noteConversionUploaded(1, {}), null)
})

test("the return stays on offer until it is uploaded", () => {
    startConversion({ tags: {}, members })
    noteConversionUploaded(1, {})

    startReturn()
    endConversion()
    assert.equal(pendingReturn().id, 1)

    startReturn()
    assert.equal(isCreatingReturn(), true)
    assert.equal(noteConversionUploaded(null, {}), null)
    assert.equal(pendingReturn(), null)
})

test("editing something else meanwhile leaves the offer alone", () => {
    startConversion({ tags: {}, members })
    noteConversionUploaded(1, {})
    endConversion()

    noteConversionUploaded(2, {})
    assert.equal(pendingReturn().id, 1)
})

test("stops for the other direction are told by their warnings", () => {
    assert.equal(
        isOtherDirectionWarning(
            "Some stops are on the far side of the road for traffic keeping left - is a loop driven the wrong way round?",
        ),
        true,
    )
    assert.equal(isOtherDirectionWarning("Some stops are inactive in NaPTAN"), false)
})
