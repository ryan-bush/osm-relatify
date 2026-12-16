// Find route: from a stop beside the route, pick a second stop up to 10 km away, and the
// roads a bus would most likely drive between them are added to the route, for the mapper
// to check. One pair of stops at a time; anything it added can be taken back in one go.

import { corridorCells } from "./areaCells.js"
import { findRouteTargets, setStopServed } from "./busStopsLayer.js"
import {
    cellsNotDownloaded,
    downloadArea,
    isDownloadBusy,
} from "./downloadTriggers.js"
import { map } from "./map.js"
import { showMessage } from "./messageBox.js"
import {
    distance,
    findRoute,
    MAX_STRAIGHT_DISTANCE,
    nearestMemberWay,
} from "./routeSearch.js"
import {
    createElementFromHTML,
    downloadGridSize,
    downloadMaxCells,
    escapeHtml,
} from "./utils.js"
import { setStartWay, setStopWay, startWay, stopWay } from "./waysEndpoint.js"
import { addMembersList, removeMembersList, waysData } from "./waysLayer.js"

// how far either side of the line between the stops is downloaded before looking: roads
// are seldom straight, and a cell is about a kilometre across anyway
const CORRIDOR_WIDTH = 1000 // metres

// how close, on screen, a click must be to a stop to be taken for it
const SNAP_PIXELS = 14

map.createPane("findRoute").style.zIndex = 460
// the drive found, over the route's own ways, until it is kept or taken back
map.createPane("findRouteResult").style.zIndex = 400

// "idle", "picking" a second stop, "working" on it, or showing a "result"
let state = "idle"
let origin = null // { latLng, name }
let mouse = null
let overlay = null
let pickLayer = null
let resultLayer = null
// what is needed to take a result back: the ways added, the ends as they were, the stop served
let undo = null

class FindRoutePanel extends L.Control {
    onAdd = () => {
        const div = createElementFromHTML(`
            <div id="find-route-panel" class="leaflet-bar leaflet-control area-select-panel" hidden>
                <p class="mb-1 find-route-text"></p>
                <p class="mb-2 text-xs find-route-status"></p>
                <div class="flex gap-1">
                    <button type="button" class="btn btn-sm btn-primary find-route-keep">Keep</button>
                    <button type="button" class="btn btn-sm btn-outline-danger find-route-undo">Undo</button>
                    <button type="button" class="btn btn-sm btn-outline-secondary find-route-cancel">Cancel</button>
                </div>
            </div>`)

        L.DomEvent.disableClickPropagation(div)
        L.DomEvent.disableScrollPropagation(div)
        div.querySelector(".find-route-keep").onclick = keepResult
        div.querySelector(".find-route-undo").onclick = undoResult
        div.querySelector(".find-route-cancel").onclick = stopPicking

        return div
    }
}

new FindRoutePanel({ position: "bottomright" }).addTo(map)

// Whether Find route can start from a stop at `latLng`: it must be beside the route.
export const canFindRouteFrom = (latLng) =>
    Boolean(waysData) && nearestMemberWay(waysData, latLng) !== null

export function startFindRoute(latLng, name) {
    if (state === "working") return
    if (state === "result") keepResult()
    if (state === "picking") stopPicking()

    state = "picking"
    origin = { latLng: [...latLng], name }
    mouse = null

    // over the map's layers, so a click picks a stop rather than adding a road or a stop
    // to the route; the map below still pans and zooms
    overlay = L.DomUtil.create("div", "area-select-overlay", map.getContainer())
    L.DomEvent.on(overlay, "contextmenu", (e) => {
        L.DomEvent.stop(e)
        stopPicking()
    })

    pickLayer = L.layerGroup().addTo(map)
    drawTargets()

    map.on("click", onPickClick)
    map.on("mousemove", onPickMouseMove)
    document.addEventListener("keydown", onPickKeyDown)

    updatePanel()
}

function stopPicking() {
    if (state !== "picking") return
    state = "idle"
    teardownPicking()
    updatePanel()
}

function teardownPicking() {
    overlay?.remove()
    overlay = null
    pickLayer?.remove()
    pickLayer = null
    map.off("click", onPickClick)
    map.off("mousemove", onPickMouseMove)
    document.removeEventListener("keydown", onPickKeyDown)
}

// every stop within reach, the ones far from the route included, which the map leaves
// out otherwise
function drawTargets() {
    for (const target of findRouteTargets()) {
        if (distance(origin.latLng, target.latLng) > MAX_STRAIGHT_DISTANCE)
            continue
        if (distance(origin.latLng, target.latLng) < 1) continue

        L.circleMarker(target.latLng, {
            pane: "findRoute",
            radius: 6,
            color: "#0d6efd",
            weight: 2,
            fillColor: target.naptan ? "#fff" : "#0d6efd",
            fillOpacity: target.naptan ? 1 : 0.5,
            interactive: false,
        }).addTo(pickLayer)
    }

    L.circleMarker(origin.latLng, {
        pane: "findRoute",
        radius: 8,
        color: "#198754",
        weight: 3,
        fillColor: "#fff",
        fillOpacity: 1,
        interactive: false,
    }).addTo(pickLayer)

    pickLayer.rubberBand = L.polyline([], {
        pane: "findRoute",
        color: "#0d6efd",
        weight: 2,
        dashArray: "4 6",
        interactive: false,
    }).addTo(pickLayer)
}

// the stop a click at `latlng` means, or the place itself where no stop is near
function snapTarget(latlng) {
    const point = map.latLngToContainerPoint(latlng)
    let best = null
    let bestPixels = SNAP_PIXELS

    for (const target of findRouteTargets()) {
        const pixels = map
            .latLngToContainerPoint(target.latLng)
            .distanceTo(point)
        if (pixels <= bestPixels) {
            best = target
            bestPixels = pixels
        }
    }

    return best ?? { latLng: [latlng.lat, latlng.lng], name: null, key: null }
}

function onPickMouseMove(e) {
    mouse = snapTarget(e.latlng)
    pickLayer?.rubberBand.setLatLngs([origin.latLng, mouse.latLng])
    pickLayer?.rubberBand.setStyle({
        color:
            distance(origin.latLng, mouse.latLng) > MAX_STRAIGHT_DISTANCE
                ? "#dc3545"
                : "#0d6efd",
    })
    updatePanel()
}

function onPickKeyDown(e) {
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return
    if (e.key !== "Escape") return
    e.preventDefault()
    stopPicking()
}

function onPickClick(e) {
    const target = snapTarget(e.latlng)
    if (distance(origin.latLng, target.latLng) > MAX_STRAIGHT_DISTANCE) {
        mouse = target
        updatePanel()
        return
    }

    teardownPicking()
    run(target)
}

async function run(target) {
    state = "working"
    updatePanel("Downloading the roads between the stops…")

    const cells = cellsNotDownloaded(
        corridorCells(
            [origin.latLng, target.latLng],
            downloadGridSize,
            CORRIDOR_WIDTH,
        ),
    )

    if (cells.length > downloadMaxCells) {
        return fail(
            `That needs ${cells.length} map cells downloaded, more than the ${downloadMaxCells} allowed at once.`,
        )
    }

    if (cells.length > 0) {
        if (isDownloadBusy())
            return fail(
                "Another download is still going. Try again once it has finished.",
            )
        const downloaded = await downloadArea(
            cells,
            "Downloading the roads between the stops...",
        )
        if (!downloaded)
            return fail("The roads between the stops could not be downloaded.")
    }

    updatePanel("Looking for the roads between the stops…")

    const result = findRoute({
        ways: waysData,
        from: origin.latLng,
        to: target.latLng,
        startWay,
        stopWay,
    })

    if (result.error) return fail(result.error)

    undo = {
        wayIds: result.ways.map((way) => way.id),
        startWayId: startWay?.id ?? null,
        stopWayId: stopWay?.id ?? null,
        servedKey: null,
    }

    addMembersList(undo.wayIds)
    if (result.setStart) setStartWay(waysData[result.setStart.id])
    if (result.moveEnd) setStopWay(waysData[result.moveEnd.id])
    if (result.moveStart) setStartWay(waysData[result.moveStart.id])

    // the stop driven to is one the route calls at, when it is one in OSM
    if (target.key && setStopServed(target.key, true))
        undo.servedKey = target.key

    resultLayer = L.layerGroup().addTo(map)
    for (const way of result.ways) {
        L.polyline(way.latLngs, {
            pane: "findRouteResult",
            color: "#0d6efd",
            opacity: 0.55,
            weight: 13,
            interactive: false,
        }).addTo(resultLayer)
    }

    state = "result"
    const to = target.name ? `“${target.name}”` : "the place picked"
    updatePanel(
        `Added ${result.ways.length} road${result.ways.length === 1 ? "" : "s"}, ${(result.length / 1000).toFixed(1)} km, ${
            result.forward
                ? `from “${origin.name}” to ${to}`
                : `from ${to} to “${origin.name}”`
        }. Check it is the way the bus goes.`,
    )
}

function fail(message) {
    state = "idle"
    updatePanel()
    showMessage("warning", "Find route", escapeHtml(message))
}

function clearResult() {
    resultLayer?.remove()
    resultLayer = null
    undo = null
}

function keepResult() {
    if (state !== "result") return
    clearResult()
    state = "idle"
    updatePanel()
}

function undoResult() {
    if (state !== "result" || !undo) return

    // the ends first, as a way that is one of them cannot be taken out of the route
    if ((startWay?.id ?? null) !== undo.startWayId)
        setStartWay(undo.startWayId ? waysData[undo.startWayId] : null)
    if ((stopWay?.id ?? null) !== undo.stopWayId)
        setStopWay(undo.stopWayId ? waysData[undo.stopWayId] : null)

    removeMembersList(undo.wayIds.filter((id) => waysData[id]?.member))
    if (undo.servedKey) setStopServed(undo.servedKey, false)

    clearResult()
    state = "idle"
    updatePanel()
}

// Forgets whatever was going on, for a route that is being unloaded.
export function resetFindRoute() {
    if (state === "picking") teardownPicking()
    clearResult()
    state = "idle"
    updatePanel()
}

function updatePanel(message) {
    const panel = document.getElementById("find-route-panel")
    panel.hidden = state === "idle"
    if (state === "idle") return

    const text = panel.querySelector(".find-route-text")
    const status = panel.querySelector(".find-route-status")

    panel.querySelector(".find-route-keep").hidden = state !== "result"
    panel.querySelector(".find-route-undo").hidden = state !== "result"
    panel.querySelector(".find-route-cancel").hidden = state !== "picking"

    status.classList.remove("text-red-600")
    status.classList.add("text-slate-500")

    if (state === "picking") {
        text.textContent = `Click the stop to find the route to from “${origin.name}”, up to ${MAX_STRAIGHT_DISTANCE / 1000} km away.`
        if (!mouse) {
            status.textContent =
                "Stops in reach are circled. Esc or right-click to cancel."
            return
        }
        const d = distance(origin.latLng, mouse.latLng)
        const what = mouse.name ? `“${mouse.name}”` : "This place"
        if (d > MAX_STRAIGHT_DISTANCE) {
            status.classList.add("text-red-600")
            status.classList.remove("text-slate-500")
            status.textContent = `${what} is ${(d / 1000).toFixed(1)} km away, too far.`
        } else {
            status.textContent = `${what}, ${d < 1000 ? `${Math.round(d)} m` : `${(d / 1000).toFixed(1)} km`} away.`
        }
        return
    }

    text.textContent = message ?? text.textContent
    status.textContent =
        state === "result"
            ? "The roads added are shaded blue until you keep them."
            : ""
}
