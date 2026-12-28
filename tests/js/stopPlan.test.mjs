// Run with: node --test "tests/js/*.mjs"
import assert from "node:assert/strict"
import { test } from "node:test"

import {
    applyStopDraft,
    isSameOrder,
    isStopOrderDrafted,
    moveVisit,
    planFromRoute,
    rebaseDraft,
    removeVisit,
    resetStopPlan,
    serveAgain,
    setRole,
    setStopDraft,
    setStopPlan,
    stopOrderDraft,
    stopPlanPayload,
    unapplyStopPlan,
    visitsNotMet,
    visitsOutOfPlace,
} from "../../static/js/stopPlan.js"

const platform = (id) => ({ platform: { id }, stop: null })
const stopPosition = (id) => ({ platform: null, stop: { id } })

test("a route nobody has arranged plans every visit automatically", () => {
    assert.deepEqual(planFromRoute([platform("1"), stopPosition("2")], null), [
        { id: "1", role: "auto" },
        { id: "2", role: "auto" },
    ])
})

test("each visit to a stop served twice keeps its own role", () => {
    const plan = [
        { id: "1", role: "entry_only" },
        { id: "2", role: "auto" },
        { id: "1", role: "exit_only" },
    ]

    // the route may have put them in another order, but the nth visit is still the nth
    assert.deepEqual(planFromRoute([platform("1"), platform("1"), platform("2")], plan), [
        { id: "1", role: "entry_only" },
        { id: "1", role: "exit_only" },
        { id: "2", role: "auto" },
    ])
})

test("a stop the plan has no role for yet is automatic", () => {
    assert.deepEqual(planFromRoute([platform("1"), platform("3")], [{ id: "1", role: "both" }]), [
        { id: "1", role: "both" },
        { id: "3", role: "auto" },
    ])
})

const plan = ["a", "b", "c", "d"].map((id) => ({ id, role: "auto" }))
const ids = (entries) => entries.map((entry) => entry.id).join("")

test("moving a visit puts it at the new position", () => {
    assert.equal(ids(moveVisit(plan, 3, 1)), "adbc")
    assert.equal(ids(moveVisit(plan, 0, 2)), "bcad")
})

const marked = (entries) => entries.filter((entry) => entry.moved).map((entry) => entry.id).join("")

test("every visit moved is marked until the route is worked out again", () => {
    const moved = moveVisit(moveVisit(plan, 3, 1), 0, 2)
    assert.equal(ids(moved), "dbac")
    assert.equal(marked(moved), "da")

    const route = moved.map(({ id }) => platform(id))
    assert.equal(marked(planFromRoute(route, moved)), "")
})

test("a move is met when the stop is between the ones it was put between", () => {
    // c, k, b, a, r, a: r moved up to follow c, and brings a with it
    const listed = [..."ckbara"].map((id) => ({ id, role: "auto" }))
    const moved = moveVisit(listed, 4, 1)

    assert.equal(ids(visitsNotMet(moved, [..."crakba"])), "")
    assert.equal(ids(visitsNotMet(moved, [..."ckbara"])), "r")
    // the stop it follows has since been taken off the route
    assert.equal(ids(visitsNotMet(moved, [..."rakba"])), "")
})

test("only the move that could not be made is not met", () => {
    // c, k, b, a, r, a: b cannot come before k, but r beside it can
    const listed = [..."ckbara"].map((id) => ({ id, role: "auto" }))
    const moved = moveVisit(moveVisit(listed, 4, 1), 3, 1)

    assert.equal(ids(moved), "cbrkaa")
    assert.equal(ids(visitsNotMet(moved, [..."crakba"])), "b")
})

test("stops moved together keep the order they were put in", () => {
    const moved = [
        { id: "a", role: "auto" },
        { id: "c", role: "auto", moved: true },
        { id: "b", role: "auto", moved: true },
        { id: "d", role: "auto" },
    ]
    assert.equal(ids(visitsNotMet(moved, [..."abcd"])), "b")
})

test("a move to either end of the route can be met", () => {
    assert.equal(ids(visitsNotMet(moveVisit(plan, 3, 0), [..."dabc"])), "")
    assert.equal(ids(visitsNotMet(moveVisit(plan, 0, 3), [..."bcda"])), "")
    assert.equal(ids(visitsNotMet(moveVisit(plan, 3, 0), [..."abcd"])), "d")
})

test("a visit the route does not make again is not met", () => {
    assert.equal(ids(visitsNotMet(serveAgain(plan, 1), [..."abcd"])), "b")
})

test("applying a draft makes it the plan", () => {
    const draft = moveVisit(plan, 3, 1)
    setStopDraft(draft)
    assert.equal(isStopOrderDrafted(), true)
    assert.deepEqual(stopPlanPayload(), [])

    applyStopDraft()
    assert.equal(isStopOrderDrafted(), false)
    assert.deepEqual(stopPlanPayload(), draft)

    resetStopPlan()
    assert.deepEqual(stopPlanPayload(), [])
})

test("an order that was never checked goes back to a draft, and cancelling it leaves the one before", () => {
    const first = moveVisit(plan, 3, 1)
    const second = moveVisit(plan, 0, 2)
    setStopPlan(first)
    setStopDraft(second)
    applyStopDraft()

    unapplyStopPlan()
    assert.deepEqual(stopOrderDraft(), second)
    assert.deepEqual(stopPlanPayload(), first)

    resetStopPlan()
})

test("a stop put back where it was leaves the order the same", () => {
    assert.equal(isSameOrder(moveVisit(moveVisit(plan, 3, 1), 1, 3), plan), true)
    assert.equal(isSameOrder(moveVisit(plan, 3, 1), plan), false)
    assert.equal(isSameOrder(setRole(plan, 1, "both"), plan), false)
})

test("a draft keeps its order when the route changes under it", () => {
    const draft = moveVisit(plan, 3, 1) // a d b c
    const route = (listed) => [...listed].map(platform)

    // b left the route, and x is new after c
    assert.equal(ids(rebaseDraft(draft, route("acxd"))), "adcx")
    assert.equal(ids(rebaseDraft(draft, route("xabcd"))), "xadbc")
    assert.equal(marked(rebaseDraft(draft, route("acxd"))), "d")
})

test("serving a stop again adds a visit right after it", () => {
    assert.equal(ids(serveAgain(plan, 1)), "abbcd")
})

test("removing a visit leaves the others", () => {
    assert.equal(ids(removeVisit(serveAgain(plan, 1), 2)), "abcd")
})

test("setting a role changes only that visit", () => {
    assert.deepEqual(
        setRole(plan, 2, "exit_only").map((entry) => entry.role),
        ["auto", "auto", "exit_only", "auto"],
    )
})

test("a route in the planned order has nothing out of place", () => {
    assert.equal(ids(visitsOutOfPlace(plan, ["a", "b", "c", "d"])), "")
})

test("a stop the route could not move is out of place", () => {
    assert.equal(ids(visitsOutOfPlace(plan, ["b", "a", "c", "d"])), "b")
})

test("a visit the route could not make again is out of place", () => {
    assert.equal(ids(visitsOutOfPlace(serveAgain(plan, 1), ["a", "b", "c", "d"])), "b")
})

test("a stop taken off the route is not counted", () => {
    assert.equal(ids(visitsOutOfPlace(plan, ["a", "c", "d"])), "")
})
