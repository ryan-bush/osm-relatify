// Converting a route mapped before PTv2, where one relation holds the line there and back.
// The relation in OSM becomes the outbound route, and once that is uploaded its return is
// created as a new relation, from the members the old one had. This keeps track of which
// of the two is being edited; menu.js does the loading and shows it.

// the older route being edited: { members, oneWay }, the members as they were before
// converting it, and whether it runs one way only already and so has no return to create
let converting = null
// the outbound route whose return is still to create: { id, name, members }
let returnOffer = null
// whether the route being created is that return
let creatingReturn = false

export const isConverting = () => converting !== null
export const isCreatingReturn = () => creatingReturn
export const isPtv2Conversion = () => isConverting() || isCreatingReturn()
export const pendingReturn = () => returnOffer

export function startConversion(conversion) {
    converting = { members: conversion.members, oneWay: conversion.oneWay ?? false }
    creatingReturn = false
}

export const isOneWay = () => converting?.oneWay ?? false

// the server's guess, put right by the mapper
export const setOneWay = (oneWay) => {
    if (converting) converting.oneWay = oneWay
}

export function startReturn() {
    converting = null
    creatingReturn = true
}

// The route was put away, uploaded or not. A return left without uploading it is still to
// create, so the offer stays.
export function endConversion() {
    converting = null
    creatingReturn = false
}

// Call with the route's id and tags once it is uploaded, before it is put away. Returns
// the return now to create, if there is one.
export function noteConversionUploaded(id, tags) {
    if (creatingReturn) {
        returnOffer = null
        return null
    }

    // a loop comes back by itself
    if (converting === null || converting.oneWay || tags?.roundtrip === "yes") return null

    returnOffer = {
        id,
        name: tags?.name?.trim() || tags?.ref?.trim() || `#${id}`,
        members: converting.members,
    }
    return returnOffer
}

export const dismissReturn = () => {
    returnOffer = null
}

// The warnings whose stops are most likely the ones for the other direction, which an
// older route lists along with its own.
const OTHER_DIRECTION_WARNINGS = [
    "Some stops are not reached",
    "Some stops are far away",
    "Some stops serve the other direction",
    "Some stops are on the far side of the road",
]

export const isOtherDirectionWarning = (message) =>
    OTHER_DIRECTION_WARNINGS.some((start) => message.startsWith(start))
