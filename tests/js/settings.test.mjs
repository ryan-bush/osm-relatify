import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

const stored = new Map()
let broken = false

Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        getItem: (key) => {
            if (broken) throw new Error("denied")
            return stored.get(key) ?? null
        },
        setItem: (key, value) => {
            if (broken) throw new Error("denied")
            stored.set(key, value)
        },
    },
})

const { getSetting, reloadSettings, setSetting } = await import("../../static/js/settings.js")

beforeEach(() => {
    broken = false
    stored.clear()
    reloadSettings()
})

test("everything is on until it is turned off", () => {
    assert.equal(getSetting("newStopPosition"), true)
    setSetting("newStopPosition", false)
    assert.equal(getSetting("newStopPosition"), false)
    assert.equal(getSetting("newStopArea"), true)
})

test("a change outlives the page", () => {
    setSetting("newStopArea", false)
    reloadSettings()
    assert.equal(getSetting("newStopArea"), false)
})

test("only what differs from the defaults is stored", () => {
    setSetting("newStopArea", false)
    setSetting("newStopArea", true)
    assert.equal(stored.get("settings"), "{}")
})

test("a change made in another tab is kept", () => {
    stored.set("settings", '{"joinRouteMaster":false}')
    setSetting("newStopArea", false)
    assert.deepEqual(JSON.parse(stored.get("settings")), { joinRouteMaster: false, newStopArea: false })
})

test("what cannot be read is ignored", () => {
    for (const value of ["not json", "null", '{"newStopArea":"no","other":false}']) {
        stored.set("settings", value)
        reloadSettings()
        assert.equal(getSetting("newStopArea"), true)
    }
})

test("a browser that stores nothing keeps the change for the page", () => {
    broken = true
    setSetting("newStopArea", false)
    assert.equal(getSetting("newStopArea"), false)
})
