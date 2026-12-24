// Run with: node --test "tests/js/*.mjs"
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"

import {
    applyStopMove,
    clearStopMoves,
    getStopMove,
    isMovableStop,
    moveStop,
    stopMoveCount,
    stopMovesPayload,
    undoStopMove,
} from "../../static/js/stopMoves.js"

const stop = (over = {}) => ({ type: "node", id: "42", latLng: [51.5, 0.1], ...over })

beforeEach(clearStopMoves)

test("a stop moved twice is still sent as moved from where OSM has it", () => {
    const platform = stop()
    moveStop(platform, [51.6, 0.1])
    moveStop(platform, [51.7, 0.2])

    assert.deepEqual(platform.latLng, [51.7, 0.2])
    assert.deepEqual(stopMovesPayload(), [{ id: 42, lat: 51.7, lon: 0.2, expectedLat: 51.5, expectedLon: 0.1 }])
})

test("undoing a move, or dragging the stop back, leaves nothing to upload", () => {
    const platform = stop()
    moveStop(platform, [51.6, 0.1])
    undoStopMove(platform)
    assert.deepEqual(platform.latLng, [51.5, 0.1])
    assert.equal(stopMoveCount(), 0)

    moveStop(platform, [51.6, 0.1])
    moveStop(platform, [51.5, 0.1])
    assert.equal(stopMoveCount(), 0)
})

test("a fresh download keeps the move", () => {
    moveStop(stop(), [51.6, 0.1])

    const downloaded = stop()
    applyStopMove(downloaded)
    assert.deepEqual(downloaded.latLng, [51.6, 0.1])
})

test("a stop someone else moved since is left where they put it", () => {
    moveStop(stop(), [51.6, 0.1])

    const downloaded = stop({ latLng: [51.55, 0.1] })
    applyStopMove(downloaded)
    assert.deepEqual(downloaded.latLng, [51.55, 0.1])
    assert.equal(getStopMove(downloaded), undefined)
})

test("only a node of its own, already in OSM, can be moved", () => {
    const ways = { 1: { nodes: [7, 8] } }

    assert.equal(isMovableStop(stop(), ways), true)
    assert.equal(isMovableStop(stop({ id: "7" }), ways), false, "part of a road")
    assert.equal(isMovableStop(stop({ type: "way" }), ways), false)
    assert.equal(isMovableStop(stop({ id: "-1" }), ways), false)
    assert.equal(isMovableStop(null, ways), false)
})
