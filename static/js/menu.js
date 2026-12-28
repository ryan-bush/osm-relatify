import {
    busStopData,
    processBusStopData,
    removeStopsList,
    routeAtcoCode,
    selectStop,
    stopSummary,
    undecidedDisagreementStops,
} from "./busStopsLayer.js"
import { isNewStop, newStopCount, newStopsPayload } from "./busStopsNew.js"
import {
    completedStopAreaCount,
    newStopAreaCount,
    noteUploadedStopAreas,
    stopAreaCount,
    stopAreasKnown,
    stopAreasPayload,
} from "./stopAreas.js"
import { stopMoveCount, stopMovesPayload } from "./stopMoves.js"
import { stopPositionCount, stopPositionsPayload } from "./stopPositions.js"
import { tagAdditionsPayload, tagChangeCount, tagChangeCounts } from "./naptanTagAdditions.js"
import {
    downloadHistoryData,
    processRelationDownloadTriggers,
} from "./downloadTriggers.js"
import {
    markRouteUploaded,
    renderMasterPicker,
    routeMasterTagsEdited,
    routeMasterTagsPayload,
    routeMasterViewId,
    setRouteEditHandler,
    setRouteMasterView,
} from "./masterPicker.js"
import { hideDownloadBar, imageryUsedPayload, map, resetImageryUsed, showDownloadBar } from "./map.js"
import {
    currentRouteMasters,
    detachingRouteMasters,
    isDetaching,
    pendingRouteMaster,
    routeMastersKnown,
    routeMasterChangeCount,
    routeMasterPayload,
} from "./routeMasters.js"
import {
    noteRouteTags,
    processRouteMasters,
    setRouteMasterChangeHandler,
    setRouteNavigationHandlers,
} from "./routeMastersView.js"
import { showMessage } from "./messageBox.js"
import {
    dismissReturn,
    endConversion,
    isCreatingReturn,
    isOneWay,
    isOtherDirectionWarning,
    isPtv2Conversion,
    noteConversionUploaded,
    pendingReturn,
    setOneWay,
    startConversion,
    startReturn,
} from "./ptv2Conversion.js"
import {
    processRelationTags,
    focusRelationTagText,
    relationTags,
    relationTagsOriginal,
    relationTagTextBroken,
    setRecalcHandler,
    setRelationTag,
    setTagsChangedHandler,
    unloadRelationTags,
} from "./relationTagEditor.js"
import {
    createElementFromHTML,
    deflateCompress,
    escapeHtml,
    getBusCollectionName,
    naptanViewerRouteUrl,
    osmIsLive,
    osmUrl,
} from "./utils.js"
import { processDrivingSide } from "./drivingSide.js"
import { resetFindRoute } from "./findRoute.js"
import { processRelationEndpointData } from "./waysEndpoint.js"
import {
    processRelationWaysData,
    removeMembersList,
    waysData,
} from "./waysLayer.js"
import { clearRouteData, requestCalcBusRoute, routeData } from "./waysRoute.js"
import {
    ROLE_LABELS,
    applyStopDraft,
    isSameOrder,
    isStopOrderDrafted,
    isStopPlanSet,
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
    visitId,
    visitsNotMet,
    visitsOutOfPlace,
} from "./stopPlan.js"

const busAnimationElement = document.getElementById("bus-animation")
const menuElement = document.getElementById("menu")
const loadRelationForm = document.getElementById("load-relation-form")
const loadRelationBtn = loadRelationForm.querySelector("button[type=submit]")
const relationIdInput = loadRelationForm.querySelector(
    "input[name=relation-id]",
)
const createRelationForm = document.getElementById("create-relation-form")
const createRelationBtn = createRelationForm.querySelector(
    "button[type=submit]",
)
const createRouteType = document.getElementById("create-route-type")
const duplicateRelationForm = document.getElementById("duplicate-relation-form")
const duplicateRelationBtn = duplicateRelationForm.querySelector("button[type=submit]")
const duplicateIdInput = duplicateRelationForm.querySelector("input[name=duplicate-id]")
const relationIdElements = document.querySelectorAll(".view .relation-id")
const relationUrlElements = document.querySelectorAll(".view .relation-url")
const editingLabel = document.querySelector("#view-edit .editing-label")
const editBackBtn = document.querySelector("#view-edit .btn-back")
const editReloadBtn = document.querySelector("#view-edit .btn-reload")
const editWarnings = document.getElementById("edit-warnings")
const editSubmitBtn = document.querySelector("#view-edit .btn-next")
const summarySection = document.getElementById("section-summary")
const routeSummary = document.getElementById("route-summary")
const routeSummaryPlan = document.getElementById("route-summary-plan")
const conversionSteps = document.getElementById("conversion-steps")
const conversionOneWay = conversionSteps.querySelector("input")
const returnOfferPanel = document.getElementById("return-offer")
const returnCreateBtn = returnOfferPanel.querySelector(".btn-return-create")
const uploadModal = document.getElementById("upload-modal")
const submitUploadBtn = uploadModal.querySelector(".btn-upload")
const submitDownloadBtn = uploadModal.querySelector(".btn-download")
const submitComment = document.getElementById("submit-comment")

uploadModal.querySelector(".upload-osm-host").textContent = osmUrl.replace(/^https?:\/\//, "")

export let relationId = null

// a relation being created has no id until OSM assigns one on upload, so relationId
// stays null all the way through editing; this distinguishes that from "nothing loaded"
export let isCreating = false

// with no relation to read tags from, the server needs telling what kind of route this
// is on every /query, not just the first
export let newRouteType = null

// relationTagEditor.js cannot import the route module directly without closing an import cycle,
// so the dependency is registered from here instead. The call is wrapped rather than
// passed by reference so the binding is only read once the modules have finished loading.
setRecalcHandler(() => requestCalcBusRoute())

// A route master queued or undone is a change to the changeset without being a change to
// the route, so the warnings are rebuilt from the calculation already in hand rather than
// asking for another one.
// a route's siblings are found by its ref, so an edit to it makes whatever was found for
// the old one no longer an answer; looking again is the mapper's to ask for. A tag edit
// can also be the only change there is, which decides whether the route can be uploaded.
setTagsChangedHandler((tags) => {
    noteRouteTags(tags)
    if (routeData !== null) processRouteWarnings(routeData)
})

// a variant listed beside the route being edited is as often the next thing to edit as
// it is something to go and look at
setRouteNavigationHandlers({
    editRoute: (id) => editRoute(id),
    showMaster: (id) => showMaster(id),
})

setRouteMasterChangeHandler(() => {
    if (routeData !== null) processRouteWarnings(routeData)
})

let activeView = "load"

const showRelationIdentity = () => {
    const known = relationId !== null

    editingLabel.innerText = known ? "Editing relation" : "Creating relation"

    for (const element of relationIdElements) {
        element.innerText = known ? `${relationId}` : ""
        element.parentElement.hidden = !known
    }

    for (const element of relationUrlElements) {
        element.href = known
            ? `${osmUrl}/relation/${relationId}`
            : "#"
        element.hidden = !known
    }
}

const switchView = (name) => {
    const className = `view-${name}`

    for (const view of document.querySelectorAll(".view")) {
        if (view.id === className) view.hidden = false
        else view.hidden = true
    }

    if (name !== "edit" && uploadModal.open) uploadModal.close()

    activeView = name
    showSummaryWidth()
    showReturnOffer()
}

// stop names beside their P S A N letters need more room than the rest of the sidebar,
// so it widens while the summary is open
const showSummaryWidth = () => {
    menuElement.classList.toggle(
        "menu-summary",
        activeView === "edit" && !summarySection.hidden && summarySection.open,
    )
}

summarySection.addEventListener("toggle", showSummaryWidth)

relationIdInput.focus()

relationIdInput.addEventListener("input", (e) => {
    const match = relationIdInput.value.match(/\d+/)
    e.target.value = match !== null ? match[0] : ""
})

// Loads a relation by id. A route is opened for editing; a route master is not the thing
// that gets edited, so its variants are listed for one to be picked instead.
const loadRelation = (id, setBusy) => {
    relationId = id
    isCreating = false
    newRouteType = null
    showRelationIdentity()
    setBusy(true)
    // a download takes seconds, and the button that started it is not always in view
    showDownloadBar(`Loading relation #${id}...`)

    return fetch("/query", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            relationId: relationId,
        }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                showMessage(
                    "danger",
                    `❌ Relation load failed - ${resp.status}`,
                    await resp.text(),
                )
                return
            }

            return resp.json()
        })
        .then((data) => {
            if (!data) return

            if (data.kind === "route_master") {
                // nothing is loaded for a master itself, so the id it was given is not
                // the relation being edited
                relationId = null
                showRelationIdentity()
                setRouteMasterView(data)
                showMasterPicker()
                return
            }

            processFetchRelationData(data)
            if (data.conversion) showConversionMessage()
        })
        .catch((error) => {
            console.error(error)
            showMessage("danger", "❌ Relation load failed", error)
        })
        .finally(() => {
            hideDownloadBar()
            setBusy(false)
        })
}

const setLoadButtonBusy = (busy) => {
    relationIdInput.disabled = busy
    loadRelationBtn.classList.toggle("btn-secondary", busy)
    loadRelationBtn.classList.toggle("is-loading", busy)
    loadRelationBtn.innerHTML = busy ? busAnimationElement.innerHTML : "Load"
}

loadRelationForm.addEventListener("submit", (e) => {
    e.preventDefault()

    if (loadRelationBtn.classList.contains("is-loading")) return

    loadRelation(Number.parseInt(relationIdInput.value), setLoadButtonBusy)
})

const showMasterPicker = () => {
    renderMasterPicker()
    switchView("master")
}

// Everything queued for the route being edited, which leaving it would throw away. The
// picker makes hopping between variants easy, and losing an afternoon's work to a stray
// click with it.
const hasPendingChanges = () =>
    newStopCount() > 0 ||
    stopPositionCount() > 0 ||
    tagChangeCount() > 0 ||
    stopMoveCount() > 0 ||
    isStopOrderDrafted() ||
    stopAreaCount() > 0 ||
    routeMasterChangeCount() > 0 ||
    relationTagsEdited() ||
    routeMembersEdited()

const relationTagsEdited = () => {
    if (relationTags === null || relationTagsOriginal === null) return false

    const keys = new Set([...Object.keys(relationTags), ...Object.keys(relationTagsOriginal)])
    return [...keys].some((key) => (relationTags[key] ?? "") !== (relationTagsOriginal[key] ?? ""))
}

// The calculation says so itself: a route whose members match the relation warns that
// nothing about it changed, and one that has been edited does not.
const routeMembersEdited = () => {
    if (routeData === null) return false
    if (isCreating) return true

    return !routeData.warnings.some((warning) => warning.severity === 10)
}

const confirmLeavingRoute = () =>
    !hasPendingChanges() ||
    window.confirm("This route has changes that have not been uploaded. Leave and lose them?")


// Starts a relation that exists nowhere but here until it is uploaded, either from
// nothing or as a copy of an existing route. Both lock the start screen while the first
// download runs, which the caller does through setBusy.
const startNewRoute = (body, setBusy, failure, onStarted) => {
    relationId = null
    isCreating = true
    newRouteType = body.routeType ?? null
    showRelationIdentity()

    setBusy(true)
    showDownloadBar("Downloading map data...")

    fetch("/query", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ relationId: null, ...body }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                isCreating = false
                showMessage("danger", `❌ ${failure} - ${resp.status}`, await resp.text())
                return
            }

            return resp.json()
        })
        .then((data) => {
            if (!data) return

            // every later download is told the route type, as for any relation being
            // created; a copy takes its source's, and the server reads trolleybus as bus
            newRouteType ??= data.tags[data.tags.type] === "tram" ? "tram" : "bus"

            processFetchRelationData(data)
            onStarted(data)
        })
        .catch((error) => {
            isCreating = false
            console.error(error)
            showMessage("danger", `❌ ${failure}`, error)
        })
        .finally(() => {
            hideDownloadBar()
            setBusy(false)
        })
}

createRelationForm.addEventListener("submit", (e) => {
    e.preventDefault()

    if (createRelationBtn.classList.contains("is-loading")) return

    // there is no relation to seed a download area from, so the visible map is it
    const bounds = map.getBounds()
    const routeType = createRouteType.value
    const defaultInnerText = createRelationBtn.innerText

    const setBusy = (busy) => {
        createRouteType.disabled = busy
        createRelationBtn.classList.toggle("is-loading", busy)
        createRelationBtn.innerText = busy ? "Creating..." : defaultInnerText
    }

    startNewRoute(
        {
            routeType,
            bounds: [bounds.getSouth(), bounds.getWest(), bounds.getNorth(), bounds.getEast()],
        },
        setBusy,
        "Could not start a new relation",
        () =>
            showMessage(
                "info",
                "🆕 New route started",
                "Click the ways the route follows, then right-click one to set <b>START</b> and another to set <b>END</b>. " +
                    "Fill in <b>name</b>, <b>ref</b>, <b>from</b> and <b>to</b> in the tag table before uploading." +
                    (routeType === "bus"
                        ? "<br><br>A stop missing from the map? Right-click where it is to add it."
                        : ""),
            ),
    )
})

duplicateIdInput.addEventListener("input", (e) => {
    const match = duplicateIdInput.value.match(/\d+/)
    e.target.value = match !== null ? match[0] : ""
})

// One of many variants of a line is mostly the same ways and stops as the others, so
// it is quicker to start from one of them and change what differs than from nothing.
duplicateRelationForm.addEventListener("submit", (e) => {
    e.preventDefault()

    if (duplicateRelationBtn.classList.contains("is-loading")) return

    const sourceId = Number.parseInt(duplicateIdInput.value)
    const defaultInnerText = duplicateRelationBtn.innerText

    const setBusy = (busy) => {
        duplicateIdInput.disabled = busy
        duplicateRelationBtn.classList.toggle("is-loading", busy)
        duplicateRelationBtn.innerText = busy ? "Duplicating..." : defaultInnerText
    }

    startNewRoute({ duplicateFrom: sourceId }, setBusy, "Could not duplicate the relation", () =>
        showMessage(
            "info",
            "📋 Route duplicated",
            `This is a <b>new route</b> copied from relation ` +
                `<a href="${osmUrl}/relation/${sourceId}" target="_blank">#${sourceId}</a>, which is left as it is. ` +
                "Change the ways, stops and endpoints that differ, and update <b>name</b>, <b>from</b>, <b>via</b> " +
                "and <b>to</b> in the tag table before uploading.",
        ),
    )
})

// ---------------------------------------------------------------------------------------
// Converting a route mapped before PTv2
// ---------------------------------------------------------------------------------------

const showConversionMessage = () =>
    showMessage(
        "warning",
        "🔀 This route needs converting to PTv2",
        (isOneWay()
            ? "It is not tagged as PTv2, but it looks to run one way only already, so there is nothing to split. " +
              "Check its ways and stops, and upload.<br><br>If it does hold the line there and back, untick " +
              "<b>Already runs one way only</b> in the sidebar to create the return route as well."
            : "It was mapped the older way, where one relation can hold the whole line, there and back. " +
              "PTv2 wants a separate route for each direction, so it is converted in two steps:" +
              '<ol class="list-decimal pl-5 my-2">' +
              "<li><b>Make this relation run one way.</b> Check <b>START</b> and <b>END</b>, take out the ways and " +
              "stops only used on the way back, and upload.</li>" +
              "<li><b>Create the return route.</b> You are offered this after uploading. It starts from the ways " +
              "and stops this relation has now, with the ends swapped.</li>" +
              "</ol>" +
              "If the other direction already has a relation of its own, tick <b>Already runs one way only</b> " +
              "in the sidebar.") +
            "<br><br>The PTv2 version tag is set for you. Nothing changes in OpenStreetMap until you upload.",
    )

const conversionText = () => {
    if (isCreatingReturn())
        return (
            "<b>Converting to PTv2, step 2 of 2: the return route.</b> Where the way out follows a one-way street, " +
            "click the ways used to come back, to close the gap. Then take out the ways and stops only used on " +
            "the way out, check <b>name</b>, <b>from</b> and <b>to</b>, and upload."
        )
    if (isOneWay())
        return "<b>Converting to PTv2.</b> Check the ways and stops from <b>START</b> to <b>END</b>, and upload."
    return (
        "<b>Converting to PTv2, step 1 of 2: one direction.</b> Keep only the ways and stops the bus uses from " +
        "<b>START</b> to <b>END</b>, and upload. You can create the return route after that."
    )
}

const showConversionSteps = () => {
    conversionSteps.hidden = !isPtv2Conversion()
    if (conversionSteps.hidden) return

    conversionSteps.querySelector(".conversion-text").innerHTML = conversionText()
    conversionSteps.querySelector("label").hidden = isCreatingReturn()
    conversionOneWay.checked = isOneWay()
}

conversionOneWay.onchange = () => {
    setOneWay(conversionOneWay.checked)
    showConversionSteps()
}

// not over a route being edited, which starting the return would replace
function showReturnOffer() {
    const offer = pendingReturn()
    returnOfferPanel.hidden = offer === null || activeView === "edit"
    if (offer) returnOfferPanel.querySelector(".return-offer-name").textContent = offer.name
}

returnOfferPanel.querySelector(".btn-return-dismiss").onclick = () => {
    dismissReturn()
    showReturnOffer()
}

// the list of variants loading again after an upload, which would replace the return if it
// finished after it
let masterReload = Promise.resolve()

returnCreateBtn.onclick = async () => {
    const offer = pendingReturn()
    if (offer === null || returnCreateBtn.disabled || !confirmLeavingMaster()) return

    const defaultInnerText = returnCreateBtn.innerText
    const setBusy = (busy) => {
        returnCreateBtn.disabled = busy
        returnCreateBtn.innerText = busy ? "Creating..." : defaultInnerText
    }

    setBusy(true)
    await masterReload

    startNewRoute(
        { duplicateFrom: offer.id, returnMembers: offer.members },
        setBusy,
        "Could not start the return route",
        () => {
            startReturn()
            showConversionSteps()
            // the warnings may have been drawn already, without what is offered for a return
            if (routeData !== null) processRouteWarnings(routeData)
            showMessage(
                "info",
                "↩️ Return route started",
                `This is a <b>new route</b>, running the other way from ` +
                    `<a href="${osmUrl}/relation/${offer.id}" target="_blank">#${offer.id}</a>. ` +
                    "Add the ways it is missing, take out the ways and stops only used on the way out, and check " +
                    "<b>name</b>, <b>from</b>, <b>via</b> and <b>to</b> in the tag table before uploading.",
            )
        },
    )
}

export const processFetchRelationData = (data) => {
    // ticks are for the route they were made on
    summaryCheckedIndex = -1
    processRelationTags(data)

    // a further download is of the route already open, which keeps the step it is at
    if (!data.fetchMerge) {
        endConversion()

        if (data.conversion) {
            startConversion(data.conversion)
            // set as edits, so what OSM has stays the baseline they are compared with
            for (const [key, value] of Object.entries(data.conversion.tags)) setRelationTag(key, value)
        }

        showConversionSteps()
    }

    switchView("edit")

    // order is important here
    processDrivingSide(data)
    processRelationEndpointData(data)
    processRelationWaysData(data)

    // order is not important here
    processRelationDownloadTriggers(data)
    processBusStopData(data)
    processRouteMasters(data, { relationId, isCreating })
}

// The NaPTAN Viewer finds a route by its relation id, within the region of its stops. A
// route being created has no id yet, and one outside NaPTAN no region.
const updateNaptanViewerLinks = () => {
    const code = relationId !== null ? routeAtcoCode() : null

    for (const link of document.querySelectorAll(".naptan-viewer-route")) {
        link.hidden = !code
        if (code) link.href = naptanViewerRouteUrl(code, relationId)
    }
}

const REQUIRED_ROUTE_TAGS = ["name", "ref", "from", "to"]

// "<b>name</b>, <b>ref</b> and <b>to</b>"
const tagList = (keys) => {
    const bold = keys.map((key) => `<b>${key}</b>`)
    return bold.length === 1 ? bold[0] : `${bold.slice(0, -1).join(", ")} and ${bold.at(-1)}`
}

// What the route is missing: the tags it cannot be uploaded without, and the tags and
// route master it is better for having.
const routeTagChecks = () => {
    if (relationTags === null) return []

    const missing = (key) => (relationTags[key] ?? "").trim() === ""
    const checks = []

    if (relationTagTextBroken())
        checks.push({
            required: true,
            focus: () => focusRouteTag(null),
            message: "The route's tags have a line that is not a tag. Fix it under Route details before uploading.",
        })

    const required = REQUIRED_ROUTE_TAGS.filter(missing)
    if (required.length)
        checks.push({
            required: true,
            focus: () => focusRouteTag(required[0]),
            message: `The route has no ${tagList(required)}. Fill ${required.length === 1 ? "it" : "them"} in under Route details before uploading.`,
        })

    if (missing("operator"))
        checks.push({
            required: false,
            focus: () => focusRouteTag("operator"),
            message: "The route has no <b>operator</b>: the company that runs the buses.",
        })

    if (missing("opening_hours"))
        checks.push({
            required: false,
            focus: () => focusRouteTag("opening_hours"),
            message:
                "The route has no <b>opening_hours</b>. In PTv2, variants of a line that run at different times (a weekday route and a Sunday one, say) are told apart by when they run, so each should say it, as in <code>Mo-Fr 06:30-19:00</code>.",
        })

    // A route is in no route master once every one it is in is being left, unless one is
    // queued for it. Whether it is in one at all is only known if Overpass could say.
    const masters = currentRouteMasters()
    if (
        routeMastersKnown() &&
        pendingRouteMaster() === null &&
        masters.every((master) => isDetaching(master.id))
    )
        checks.push({
            required: false,
            focus: focusRouteMaster,
            message:
                "The route is not in a <b>route master</b>. A route master groups every variant of a line (each direction, and any that run at different times), so add it to the line's one, or create one.",
        })

    return checks
}

// Opens the Route master section, where one can be picked or created.
const focusRouteMaster = () => {
    document.getElementById("section-route").open = true
    const section = document.getElementById("section-route-master")
    section.open = true
    section.scrollIntoView({ block: "center" })
}

// Opens Route details and puts the caret in the tag's field.
const focusRouteTag = (key) => {
    document.getElementById("section-route").open = true
    if (focusRelationTagText()) return

    for (const tr of document.querySelectorAll("#edit-tags tr")) {
        if (tr.querySelector(".key")?.textContent !== key) continue
        const field = tr.querySelector("input, select")
        field?.scrollIntoView({ block: "center" })
        field?.focus()
        return
    }
}

export const processRouteWarnings = (data) => {
    updateNaptanViewerLinks()

    editSubmitBtn.hidden = true

    editWarnings.innerHTML = ""
    let highestSeverityLevel = 0

    // With a gap in a route being converted, what lies beyond it is unused and not reached,
    // and taking all of that out at once would take most of the route with it.
    const hasConversionGap =
        isPtv2Conversion() && data.warnings.some((warning) => warning.message === "The stop point is not reached")

    for (const warning of data.warnings) {
        // the relation's members are untouched, but the changeset still has its tags or
        // stops to move or change the tags of, or a route master to put it in
        if (
            warning.severity === 10 &&
            (relationTagsEdited() ||
                tagChangeCount() > 0 ||
                stopMoveCount() > 0 ||
                stopAreaCount() > 0 ||
                routeMasterChangeCount() > 0)
        )
            continue

        const severityLevel = warning.severity
        const severityText = {
            0: "LOW",
            1: "HIGH",
            10: "UNCHANGED",
        }[severityLevel]

        highestSeverityLevel = Math.max(highestSeverityLevel, severityLevel)

        if (warning.message === "Some ways are not used") {
            const child = createElementFromHTML(`
            <div class="warning warning-${severityText}">
                <div class="warning-message">${warning.message}</div>
                <div class="btn-group-vertical ml-2">
                    <button class="btn primary btn-primary">Show me</button>
                    <button class="btn secondary btn-outline-danger">Deselect all</button>
                </div>
            </div>`)

            child.querySelector("button.primary").onclick = () => {
                // show me
                const wayId = warning.extra[0]
                const way = waysData[wayId]
                map.setView(way.midpoint, 19)
            }

            child.querySelector("button.secondary").onclick = () => {
                // deselect all
                removeMembersList(warning.extra)
            }
            if (hasConversionGap) child.querySelector("button.secondary").remove()

            editWarnings.appendChild(child)
        } else if (
            (isPtv2Conversion() && isOtherDirectionWarning(warning.message)) ||
            warning.message === "Some stops are far away" ||
            warning.message === "Some stops are not reached" ||
            warning.message === "Some stops are inactive in NaPTAN" ||
            warning.message === "Some stops serve the other direction"
        ) {
            const child = createElementFromHTML(`
            <div class="warning warning-${severityText}">
                <div class="warning-message">${warning.message}</div>
                <div class="btn-group-vertical ml-2">
                    <button class="btn primary btn-primary">Show me</button>
                </div>
            </div>`)

            child.querySelector("button.primary").onclick = () => {
                // show me
                const stopId = warning.extra[0]
                const stop = busStopData.find(
                    (c) =>
                        (c.platform && c.platform.id === stopId) ||
                        (c.stop && c.stop.id === stopId),
                )

                if (stop)
                    if (stop.platform) map.setView(stop.platform.latLng, 19)
                    else map.setView(stop.stop.latLng, 19)
            }

            // an older route lists the stops of both directions, so these are likely the
            // other one's
            if (!hasConversionGap && isPtv2Conversion() && isOtherDirectionWarning(warning.message)) {
                const button = createElementFromHTML(
                    '<button class="btn secondary btn-outline-danger">Deselect all</button>',
                )
                button.onclick = () => removeStopsList(warning.extra)
                child.querySelector(".btn-group-vertical").appendChild(button)
            }

            editWarnings.appendChild(child)
        } else {
            editWarnings.appendChild(
                createElementFromHTML(`
            <div class="warning warning-${severityText}">
                <div class="warning-message">${warning.message}</div>
            </div>`),
            )
        }
    }

    // A stop NaPTAN disagrees with is a decision for the mapper, not something to guess
    // at, so it holds the upload until every one has been answered one way or the other.
    const undecided = undecidedDisagreementStops()

    if (undecided.length) {
        highestSeverityLevel = Math.max(highestSeverityLevel, 1)

        const undecidedMessage =
            undecided.length === 1
                ? "A stop disagrees with NaPTAN"
                : `${undecided.length} stops disagree with NaPTAN`

        const child = createElementFromHTML(`
        <div class="warning warning-HIGH">
            <div class="warning-message">${undecidedMessage}</div>
            <div class="btn-group-vertical ml-2">
                <button class="btn primary btn-primary">Show me</button>
            </div>
        </div>`)

        // the stop's NaPTAN choices are in the sidebar, so it is opened there too
        child.querySelector("button.primary").onclick = () => {
            map.setView(undecided[0].latLng, 19)
            selectStop(undecided[0])
        }

        editWarnings.appendChild(child)
    }

    // A route is found by its name and ref, and from and to say which way it runs, so it
    // is not uploaded without them. operator and opening_hours are what tell variants of
    // the same line apart, and a route master gathers them, so their absence is said but
    // does not hold the upload.
    const tagChecks = routeTagChecks()

    for (const check of tagChecks) {
        if (check.required) highestSeverityLevel = Math.max(highestSeverityLevel, 1)

        const child = createElementFromHTML(`
        <div class="warning warning-${check.required ? "HIGH" : "LOW"}">
            <div class="warning-message">${check.message}</div>
            <div class="btn-group-vertical ml-2">
                <button class="btn primary btn-primary">Show me</button>
            </div>
        </div>`)

        child.querySelector("button.primary").onclick = check.focus
        editWarnings.appendChild(child)
    }

    // Stop areas are looked up by a second Overpass query, and one that fails leaves the
    // application unable to tell a place that has no stop area from one it simply could
    // not ask about. It stops offering them rather than offer to create a second
    // relation beside the one the stops are already in, and says so here.
    const areasUnknown = busStopData !== null && !stopAreasKnown()

    if (areasUnknown) {
        editWarnings.appendChild(
            createElementFromHTML(`
        <div class="warning warning-LOW">
            <div class="warning-message">
                Overpass could not say which stop areas these stops are already in, so none are
                offered. Reload the relation to try again.
            </div>
        </div>`),
        )
    }

    editSubmitBtn.classList.toggle(
        "mt-2",
        data.warnings.length > 0 || undecided.length > 0 || areasUnknown || tagChecks.length > 0,
    )

    if (highestSeverityLevel === 0) editSubmitBtn.hidden = false

    // A change made while the upload is being confirmed (a stop area added to a stop
    // zoomed to, say) keeps it open, unless it left the route with something to fix first.
    if (uploadModal.open) {
        if (highestSeverityLevel === 0) submitComment.placeholder = makeDefaultComment()
        else uploadModal.close()
    }
}

// Everything belonging to the route being edited. The master it was picked from is not
// part of that: going back to the list is not leaving it.
const unloadRoute = () => {
    resetFindRoute()
    processDrivingSide(null)
    processRelationEndpointData(null)
    processRelationWaysData(null)
    processRelationDownloadTriggers(null)
    processBusStopData(null)
    processRouteMasters(null)
    unloadRelationTags()
    submitComment.value = ""
    routeSummary.innerHTML = ""
    routeSummaryPlan.hidden = true
    summarySection.hidden = true
    summaryCheckedIndex = -1
    showSummaryWidth()

    relationId = null
    isCreating = false
    newRouteType = null
    endConversion()
    showConversionSteps()
    resetStopPlan()
    routeSummary.classList.remove("route-summary-pending")
    holdUpload()
    clearRouteData()
}

const unload = () => {
    unloadRoute()
    setRouteMasterView(null)
    switchView("load")
}

editBackBtn.onclick = () => {
    if (!confirmLeavingRoute()) return

    // back where the route was picked, when it was picked rather than typed in
    if (routeMasterViewId() !== null) {
        unloadRoute()
        showMasterPicker()
        return
    }

    unload()
}

const masterBackBtn = document.querySelector("#view-master .btn-master-back")
const masterReloadBtn = document.querySelector("#view-master .btn-master-reload")

masterBackBtn.onclick = () => {
    if (!confirmLeavingMaster()) return

    setRouteMasterView(null)
    unload()
}

const masterComment = document.getElementById("master-comment")
const masterUploadBtn = document.getElementById("master-upload")
const masterDownloadBtn = document.getElementById("master-download")

const confirmLeavingMaster = () =>
    !routeMasterTagsEdited() ||
    window.confirm("This route master has tag changes that have not been uploaded. Leave and lose them?")

// The master's own tags go up as a changeset of their own: edited from the list of a
// line's variants, there is no route being edited to carry them along.
const sendRouteMasterTags = (path, onDone) => {
    const payload = routeMasterTagsPayload()
    if (payload === null) return

    masterUploadBtn.disabled = true
    masterDownloadBtn.disabled = true

    fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, comment: masterComment.value }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                showMessage("danger", `❌ Upload failed - ${resp.status}`, await resp.text())
                return
            }

            return onDone(resp)
        })
        .catch((error) => {
            console.error(error)
            showMessage("danger", "❌ Upload failed", error)
        })
        .finally(() => {
            masterUploadBtn.disabled = false
            masterDownloadBtn.disabled = false
        })
}

masterUploadBtn.onclick = () =>
    sendRouteMasterTags("/upload_route_master", async (resp) => {
        const data = await resp.json()

        if (!data.ok) {
            showMessage("danger", `❌ Upload failed - ${data.error_code}`, data.error_message)
            return
        }

        showMessage(
            "success",
            "✅ Upload successful",
            `The changeset <a href="${osmUrl}/changeset/${data.changeset_id}" target="_blank">${data.changeset_id}</a> has been uploaded.`,
        )

        // loaded again so the list shows what was just uploaded, not what it replaced
        masterComment.value = ""
        masterReloadBtn.click()
    })

masterDownloadBtn.onclick = () =>
    sendRouteMasterTags("/download_route_master_change", async (resp) => {
        const a = document.createElement("a")
        a.href = URL.createObjectURL(await resp.blob())
        a.download = `relatify_master_${routeMasterViewId()}_${new Date().toISOString().replace(/:/g, "_")}.osc`
        a.click()
    })

masterReloadBtn.onclick = () => {
    const id = routeMasterViewId()
    if (id === null) return

    masterReload = loadRelation(id, (busy) => {
        masterBackBtn.disabled = busy
        masterReloadBtn.disabled = busy
        masterReloadBtn.innerText = busy ? "Reloading..." : "↻ Reload"
    })
}

// picking a variant loads it the way any route is loaded
setRouteEditHandler((id) => editRoute(id))

// Loading one relation in place of another, from wherever it was named: a variant picked
// out of the master's list, one listed beside the route being edited, or the master of
// the route being edited.
// the placeholder ids of the stops and stop positions this upload creates
const createdPlaceholders = () =>
    new Set([...newStopsPayload(), ...stopPositionsPayload()].map((element) => element.id))

function editRoute(id) {
    if (!confirmLeavingRoute() || !confirmLeavingMaster()) return

    loadRelation(id, (busy) => {
        for (const button of document.querySelectorAll("#master-routes button, .route-master-routes button"))
            button.disabled = busy
    })
}

function showMaster(id) {
    if (!confirmLeavingRoute()) return

    loadRelation(id, (busy) => {
        for (const button of document.querySelectorAll(".route-master-actions button")) button.disabled = busy
    })
}

editReloadBtn.onclick = async () => {
    editBackBtn.disabled = true
    editReloadBtn.disabled = true

    const defaultInnerText = editReloadBtn.innerText
    editReloadBtn.innerText = "Reloading..."
    showDownloadBar("Reloading map data...")

    fetch("/query", {
        method: "POST",
        headers: {
            "Content-Encoding": "deflate",
            "Content-Type": "application/json",
        },
        body: await deflateCompress({
            relationId: relationId,
            routeType: newRouteType,
            downloadHistory: downloadHistoryData,
            downloadTargets: [],
            reload: true,
        }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                showMessage(
                    "danger",
                    `❌ Relation reload failed - ${resp.status}`,
                    await resp.text(),
                )
                return
            }

            return resp.json()
        })
        .then((data) => {
            processFetchRelationData(data)
        })
        .catch((error) => {
            console.error(error)
            showMessage("danger", "❌ Relation reload failed", error)
        })
        .finally(() => {
            hideDownloadBar()
            editReloadBtn.innerText = defaultInnerText

            editBackBtn.disabled = false
            editReloadBtn.disabled = false
        })
}

// mirrors make_comment() in main.py purely to show what will be used when the field is
// left blank; the server generates the comment it actually uploads
const makeDefaultComment = () => {
    const plural = (count) => (count !== 1 ? "s" : "")
    const stopCount = newStopCount()
    const positionCount = stopPositionCount()
    const tagCounts = tagChangeCounts()
    const added = stopCount ? `; added ${stopCount} bus stop${plural(stopCount)}` : ""
    const positions = positionCount
        ? `; added ${positionCount} stop position${plural(positionCount)}`
        : ""
    const newAreas = newStopAreaCount()
    const doneAreas = completedStopAreaCount()
    const areas =
        (newAreas ? `; added ${newAreas} stop area${plural(newAreas)}` : "") +
        (doneAreas ? `; completed ${doneAreas} stop area${plural(doneAreas)}` : "")
    const movedCount = stopMoveCount()
    const moved = movedCount ? `; moved ${movedCount} bus stop${plural(movedCount)}` : ""
    const tagged =
        (tagCounts.edited ? `; edited ${tagCounts.edited} bus stop${plural(tagCounts.edited)}` : "") +
        (tagCounts.naptan ? `; added NaPTAN tags to ${tagCounts.naptan} bus stop${plural(tagCounts.naptan)}` : "") +
        (tagCounts.platform
            ? `; added platform tags to ${tagCounts.platform} bus stop${plural(tagCounts.platform)}`
            : "")
    const pendingMaster = pendingRouteMaster()
    const master = !pendingMaster
        ? ""
        : pendingMaster.id === null
          ? "; created route master"
          : `; added to route master #${pendingMaster.id}`
    const detachedCount = detachingRouteMasters().length
    const detached = detachedCount
        ? `; removed from ${detachedCount} route master${plural(detachedCount)}`
        : ""
    return makeRouteComment() + added + positions + areas + moved + tagged + master + detached
}

const makeRouteComment = () => {
    const name = (relationTags.name ?? "").trim()
    let ref = (relationTags.ref ?? "").trim()

    // only include ref if it's not already in the name
    if (ref && name.includes(ref)) ref = ""

    const verb = relationId !== null ? "Updated" : "Created"
    const described = name && ref ? `${ref} ${name}` : name || ref

    if (relationId === null)
        return described ? `${verb} route: ${described}` : `${verb} route`
    if (described) return `${verb} route: ${described}, #${relationId}`
    return `${verb} route #${relationId}`
}

editSubmitBtn.onclick = () => {
    // tags may have changed since the last upload was confirmed
    submitComment.placeholder = makeDefaultComment()
    uploadModal.showModal()
}

const styleStopName = (name) => {
    return name.replace(/^(?:\d+)|(?:\d+)$/, (match) => {
        return match
            .split("")
            .map((d) => `<span class="digit digit-${d}">${d}</span>`)
            .join("")
    })
}

const summaryLink = (className, title, href, letter) =>
    `<a class="${className} hover:underline"
        title="${escapeHtml(title)}" href="${href}" target="_blank">${letter}</a>`

function stopAreaLetter(area) {
    if (!area) return ""

    const title = area.queued
        ? `Joins the stop area “${area.name}” when you upload`
        : `In the stop area “${area.name}”`

    if (area.id === null) return `<span class="stop-info-area" title="${escapeHtml(title)}">A</span>`
    return summaryLink("stop-info-area", title, `https://www.openstreetmap.org/relation/${area.id}`, "A")
}

const ZOOM_ICON = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="10.5" cy="10.5" r="6.5"/>
        <line x1="15.5" y1="15.5" x2="21" y2="21"/>
    </svg>`

// The summary is where a stop on the wrong side of the road is spotted, and the map
// behind the menu is already showing the route - so the check is one click away.
const zoomButton = () =>
    `<button type="button" class="stop-info-zoom btn btn-link p-0 border-0 align-baseline"
        title="Zoom the map to this stop">${ZOOM_ICON}</button>`

function naptanLetter(code) {
    if (code === null) return ""

    const title = code ? `Matches NaPTAN stop ${code}` : "Matches a NaPTAN stop by name"
    return `<span class="stop-info-naptan" title="${escapeHtml(title)}">N</span>`
}

// how far down the summary the mapper has ticked, kept while a change made from the
// summary rebuilds it
let summaryCheckedIndex = -1

const applySummaryChecks = () => {
    const items = routeSummary.querySelectorAll(".route-summary-item")

    for (const [index, item] of items.entries()) {
        const checked = index <= summaryCheckedIndex
        item.classList.toggle("route-summary-item-checked", checked)
        item.querySelector(".stop-icon").src = checked
            ? "/static/img/bus_stop_check.webp"
            : "/static/img/bus_stop.webp"
    }
}

const ROLE_BADGES = {
    entry_only: "pick up only",
    exit_only: "set down only",
}

let stopMenuCount = 0

const stopMenu = (role, effectiveRole, repeated, first, last) => {
    const id = `stop-menu-${++stopMenuCount}`

    const roleItem = (value, label) =>
        `<li><button type="button" class="dropdown-item${role === value ? " active" : ""}"
            data-role="${value}">${label}</button></li>`

    const actionItem = (action, label, shown = true) =>
        shown ? `<li><button type="button" class="dropdown-item" data-action="${action}">${label}</button></li>` : ""

    return `
    <div class="inline-block stop-menu">
        <button type="button" class="stop-menu-btn btn btn-link p-0 border-0 align-baseline"
            popovertarget="${id}" title="Order and passengers at this stop">⋯</button>
        <ul class="dropdown-menu" id="${id}" popover>
            <li><h6 class="dropdown-header">Passengers</h6></li>
            ${roleItem("auto", role === "auto" ? `Automatic <span class="dropdown-item-note">(${ROLE_LABELS[effectiveRole].toLowerCase()})</span>` : "Automatic")}
            ${roleItem("both", ROLE_LABELS.both)}
            ${roleItem("entry_only", ROLE_LABELS.entry_only)}
            ${roleItem("exit_only", ROLE_LABELS.exit_only)}
            <li><hr class="dropdown-divider"></li>
            ${actionItem("up", "Move up", !first)}
            ${actionItem("down", "Move down", !last)}
            ${actionItem("again", "Serve again")}
            ${actionItem("remove", "Remove this visit", repeated)}
        </ul>
    </div>`
}

// A change to the plan only shows once the route has been worked out again, which can
// take a couple of seconds; the summary is greyed out until then.
const applyStopPlan = (plan) => {
    setStopPlan(plan)
    recheckStopOrder()
}

const isStopOrderPending = () => routeSummary.classList.contains("route-summary-pending")

const recheckStopOrder = () => {
    routeSummary.classList.add("route-summary-pending")
    holdUpload()
    requestCalcBusRoute()
}

// The connection dropped before the route came back. The order goes back to not being
// applied, so it can be applied again rather than waiting on an answer that is not coming.
export const stopOrderCheckLost = () => {
    if (!isStopOrderPending()) return

    routeSummary.classList.remove("route-summary-pending")
    isFreshlyApplied = false
    unapplyStopPlan()
    showStopSummary()
}

const stopNamesOf = (entries, busStops) => {
    const names = new Map(busStops.map((collection) => [visitId(collection), getBusCollectionName(collection)]))
    return [...new Set(entries.map((entry) => names.get(entry.id)))].map(escapeHtml).join(", ")
}

// How the order last applied turned out, or null when none is.
let planStatus = null

// whether the next route to come back is the first one worked out for the order
let isFreshlyApplied = false

const checkStopPlan = (data) => {
    if (!isStopPlanSet()) return null

    const ids = data.busStops.map(visitId)
    const plan = stopPlanPayload()
    const fresh = isFreshlyApplied
    isFreshlyApplied = false

    const outOfPlace = visitsOutOfPlace(plan, ids)
    if (!outOfPlace.length) return { met: true, message: "The stops are in the order you set." }

    // A stop brings the others on its loop along when it moves, and one served again is listed
    // wherever the bus next passes it. The order that makes is the one asked for, so it is what
    // the route keeps to from here on. Later on, only an edit to the route can have changed the
    // order, and the plan is kept in case that is undone.
    const notMet = visitsNotMet(plan, ids)
    if (!notMet.length && fresh) {
        setStopPlan(planFromRoute(data.busStops))
        return {
            met: true,
            message: plan.some((entry) => entry.moved)
                ? `What you moved is where you put it. Other stops came along, as the bus passes
                    them on the same stretch.`
                : "The extra visit is listed where the bus next serves the stop.",
        }
    }

    const names = stopNamesOf(notMet.length ? notMet : outOfPlace, data.busStops)
    return {
        met: false,
        message: `The route's ways only allow the order below. Could not be put in place:
            <b>${names}</b>.`,
    }
}

const showStopPlanStatus = () => {
    const drafted = isStopOrderDrafted()
    routeSummaryPlan.hidden = !drafted && planStatus === null
    routeSummaryPlan.innerHTML = ""
    if (routeSummaryPlan.hidden) return

    if (drafted) {
        routeSummaryPlan.className = "alert alert-warning route-summary-draft text-sm py-1 px-2 mb-2"
        routeSummaryPlan.innerHTML = `
            <span>Stop order not applied yet</span>
            <button type="button" class="btn btn-primary btn-sm btn-apply">Apply order</button>
            <button type="button" class="btn btn-outline-secondary btn-sm btn-cancel">Cancel</button>`
        routeSummaryPlan.querySelector(".btn-apply").onclick = () => {
            applyStopDraft()
            isFreshlyApplied = true
            planStatus = null
            showStopPlanStatus()
            recheckStopOrder()
        }
        routeSummaryPlan.querySelector(".btn-cancel").onclick = () => draftStopOrder(null)
        return
    }

    routeSummaryPlan.className = `alert ${planStatus.met ? "alert-light" : "alert-warning"} text-sm py-1 px-2 mb-2`
    routeSummaryPlan.innerHTML = `${planStatus.message}
        <button type="button" class="btn btn-link btn-sm p-0 align-baseline">Reset to the route's order</button>`
    routeSummaryPlan.querySelector("button").onclick = () => {
        resetStopPlan()
        recheckStopOrder()
    }
}

const editSubmitText = editSubmitBtn.textContent

// The route still has the old order until the draft is applied and the route has been
// worked out again, so uploading before then would send another order than the summary shows.
const holdUpload = () => {
    const drafted = isStopOrderDrafted()
    editSubmitBtn.disabled = drafted || isStopOrderPending()
    editSubmitBtn.textContent = drafted
        ? "Apply or cancel the stop order first"
        : isStopOrderPending()
          ? "Checking the stop order..."
          : editSubmitText
}

let draggedIndex = null

// the route the summary was last given, and the visits it lists: the route's, or the draft's
let summaryData = null
let summaryEntries = []

const draftStopOrder = (entries) => {
    const unchanged = entries !== null && isSameOrder(entries, planFromRoute(summaryData.busStops))
    setStopDraft(unchanged ? null : entries)
    showStopSummary()
}

export const processRouteStops = (data) => {
    summaryData = data
    routeSummary.classList.remove("route-summary-pending")
    summarySection.hidden = false
    showSummaryWidth()

    planStatus = checkStopPlan(data)

    if (isStopOrderDrafted()) draftStopOrder(rebaseDraft(stopOrderDraft(), data.busStops))
    else showStopSummary()
}

// What each visit is for. The route has worked that out for its own order; in a draft, the
// stops at the ends are the ones that change by being there.
const effectiveRoles = (entries) => {
    const { busStops, busStopRoles, tags } = summaryData
    if (!isStopOrderDrafted()) return busStops.map((_, index) => busStopRoles?.[index] ?? "both")

    const last = busStops.length - 1
    const onRoute = new Map()
    for (const [index, collection] of busStops.entries()) {
        const role = index === 0 || index === last ? "both" : (busStopRoles?.[index] ?? "both")
        onRoute.set(visitId(collection), [...(onRoute.get(visitId(collection)) ?? []), role])
    }

    return entries.map((entry, index) => {
        const role = onRoute.get(entry.id)?.shift() ?? "both"
        if (entry.role !== "auto") return entry.role
        if (tags?.roundtrip === "yes") return role
        if (index === 0) return "entry_only"
        return index === entries.length - 1 ? "exit_only" : role
    })
}

const showStopSummary = () => {
    const data = summaryData
    routeSummary.innerHTML = ""
    draggedIndex = null

    const plan = stopOrderDraft() ?? planFromRoute(data.busStops)
    summaryEntries = plan

    const collections = new Map(data.busStops.map((collection) => [visitId(collection), collection]))
    const roles = effectiveRoles(plan)

    const ids = plan.map((entry) => entry.id)
    const visitCounts = new Map()
    for (const id of ids) visitCounts.set(id, (visitCounts.get(id) ?? 0) + 1)

    for (const [index, entry] of plan.entries()) {
        const collection = collections.get(entry.id)
        const { area, naptan } = stopSummary(collection)
        const isPlatform = collection.platform != null
        const isStop = collection.stop != null
        // not in OSM until upload, so there is nothing to link to yet
        const isNew = isNewStop(collection.platform)
        const effectiveRole = roles[index]
        const roleBadge = ROLE_BADGES[effectiveRole]

        routeSummary.appendChild(
            createElementFromHTML(`
        <div class="route-summary-item${entry.moved ? " route-summary-item-moved" : ""}">
            <span class="stop-drag" title="Drag to move this stop">⠿</span>
            <img class="stop-icon" src="/static/img/bus_stop.webp" alt="Bus stop icon" height="28">
            <div class="stop-name">${styleStopName(getBusCollectionName(collection))}${
                isNew ? ' <span class="badge badge-warning stop-new-badge">new</span>' : ""
            }${roleBadge ? ` <span class="stop-role-badge">${roleBadge}</span>` : ""}</div>
            <div class="stop-info">
                ${
                    isNew
                        ? `<span class="stop-info-platform" title="This stop is created when you upload">P</span>`
                        : isPlatform
                        ? `<a class="stop-info-platform hover:underline"
                    title="This stop has a platform"
                    href="https://www.openstreetmap.org/${collection.platform.type}/${collection.platform.id}"
                    target="_blank">P</a>`
                        : ""
                }<!--
                -->${
                    isStop
                        ? `<a class="stop-info-stop hover:underline"
                    title="This stop has a stopping position"
                    href="https://www.openstreetmap.org/${collection.stop.type}/${collection.stop.id}"
                    target="_blank">S</a>`
                        : ""
                }<!--
                -->${stopAreaLetter(area)}<!--
                -->${naptanLetter(naptan)}<!--
                -->${zoomButton()}<!--
                -->${stopMenu(
                    entry.role,
                    effectiveRole,
                    visitCounts.get(ids[index]) > 1,
                    index === 0,
                    index === plan.length - 1,
                )}
            </div>
        </div>`),
        )

        const item = routeSummary.lastElementChild
        const latLng = collection.platform?.latLng ?? collection.stop?.latLng

        const zoomBtn = item.querySelector(".stop-info-zoom")
        if (latLng) zoomBtn.onclick = () => map.setView(latLng, 19)
        else zoomBtn.remove()

        for (const button of item.querySelectorAll(".stop-menu [data-role]"))
            button.onclick = () => {
                const changed = setRole(plan, index, button.dataset.role)
                // what a visit is for cannot fail the way an order can, so there is nothing to hold back
                if (isStopOrderDrafted()) draftStopOrder(changed)
                else applyStopPlan(changed)
            }

        for (const button of item.querySelectorAll(".stop-menu [data-action]")) {
            button.onclick = () => {
                const action = button.dataset.action
                if (action === "up") draftStopOrder(moveVisit(plan, index, index - 1))
                else if (action === "down") draftStopOrder(moveVisit(plan, index, index + 1))
                else if (action === "again") draftStopOrder(serveAgain(plan, index))
                else if (action === "remove") draftStopOrder(removeVisit(plan, index))
            }
        }

        // only the handle starts a drag, so the names can still be selected and clicked
        const handle = item.querySelector(".stop-drag")
        handle.onpointerdown = () => {
            item.draggable = true
        }
        item.ondragstart = (e) => {
            draggedIndex = index
            e.dataTransfer.effectAllowed = "move"
            e.dataTransfer.setData("text/plain", String(index))
            item.classList.add("route-summary-item-dragging")
        }
        item.ondragend = () => {
            item.draggable = false
            draggedIndex = null
            item.classList.remove("route-summary-item-dragging")
            clearDropMarkers()
        }
    }

    for (const [index, item] of routeSummary.querySelectorAll(".route-summary-item").entries()) {
        item.onclick = (e) => {
            e.stopPropagation()

            if (e.target.closest("a, .stop-info-zoom, .stop-menu, .stop-drag")) return

            summaryCheckedIndex = index
            applySummaryChecks()
        }
    }

    applySummaryChecks()
    showStopPlanStatus()
    holdUpload()
}

const clearDropMarkers = () => {
    for (const item of routeSummary.querySelectorAll(".route-summary-drop-before, .route-summary-drop-after"))
        item.classList.remove("route-summary-drop-before", "route-summary-drop-after")
}

// where a drop over an item puts the dragged stop: before it, or after it
const dropTarget = (e) => {
    const item = e.target.closest?.(".route-summary-item")
    if (!item) return null

    const items = [...routeSummary.querySelectorAll(".route-summary-item")]
    const rect = item.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    return { item, index: items.indexOf(item), after }
}

routeSummary.ondragover = (e) => {
    if (draggedIndex === null) return
    const target = dropTarget(e)
    if (!target) return

    e.preventDefault()
    e.dataTransfer.dropEffect = "move"
    clearDropMarkers()
    target.item.classList.add(target.after ? "route-summary-drop-after" : "route-summary-drop-before")
}

routeSummary.ondrop = (e) => {
    if (draggedIndex === null) return
    const target = dropTarget(e)
    if (!target) return

    e.preventDefault()
    clearDropMarkers()

    // the position among the stops before the dragged one is taken out
    let to = target.index + (target.after ? 1 : 0)
    if (draggedIndex < to) to -= 1
    if (to === draggedIndex) return

    draftStopOrder(moveVisit(summaryEntries, draggedIndex, to))
}

submitUploadBtn.onclick = async () => {
    submitUploadBtn.disabled = true

    fetch("/upload_osm", {
        method: "POST",
        headers: {
            "Content-Encoding": "deflate",
            "Content-Type": "application/json",
        },
        body: await deflateCompress({
            relationId: relationId,
            route: routeData,
            tags: relationTags,
            tagsOriginal: relationTagsOriginal,
            comment: submitComment.value,
            imageryUsed: imageryUsedPayload(),
            newStops: newStopsPayload(),
            newStopPositions: stopPositionsPayload(),
            stopAreas: stopAreasPayload(createdPlaceholders()),
            naptanTagAdditions: tagAdditionsPayload(),
            stopMoves: stopMovesPayload(),
            ...routeMasterPayload(),
        }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                showMessage(
                    "danger",
                    `❌ Upload failed - ${resp.status}`,
                    await resp.text(),
                )
                return
            }

            return resp.json()
        })
        .then((data) => {
            if (!data) return

            if (!data.ok) {
                showMessage(
                    "danger",
                    `❌ Upload failed - ${data.error_code}`,
                    data.error_message,
                )
                return
            }

            // OSM assigns the real id on upload; without this the new relation would
            // be created and then be unreachable from here
            const created = data.relation_id
                ? `<br><br>Created relation <a href="${osmUrl}/relation/${data.relation_id}" target="_blank">#${data.relation_id}</a>.`
                : ""

            // the revert tool only knows about live OSM
            const revert = osmIsLive
                ? `<br><br><i>Something broke? Use <a href="https://revert.monicz.dev/?changesets=${data.changeset_id}" target="_blank">this tool</a> to revert it.</i>`
                : ""

            const returnToCreate = noteConversionUploaded(relationId, relationTags)
                ? "<br><br><b>Next: the return route.</b> This relation now runs one way only. " +
                  "Click <b>Create the return route</b> in the sidebar for the other direction."
                : ""

            showMessage(
                "success",
                "✅ Upload successful",
                `The changeset <a href="${osmUrl}/changeset/${data.changeset_id}" target="_blank">${data.changeset_id}</a> has been uploaded.${created}${returnToCreate}${revert}`,
            )

            uploadModal.close()
            resetImageryUsed()

            // Stop areas are read back from Overpass, which is minutes behind: the next
            // variant of this line calls at the same places, and would be offered a
            // second relation for stops this upload has just grouped. The upload says
            // what ids OSM gave the relations it created, so they can be completed rather
            // than only left alone.
            noteUploadedStopAreas(stopAreasPayload(createdPlaceholders()), data.new_stop_areas ?? [])

            // back to the variants, with this one marked, so the next is one click away
            if (routeMasterViewId() !== null) {
                if (relationId !== null) markRouteUploaded(relationId)
                unloadRoute()
                showMasterPicker()
                // the list in hand was an answer from before this upload, so the variant
                // just uploaded would be named after the tags it no longer has. Asking
                // again reads the relations back from the OSM API, which is current.
                masterReloadBtn.click()
                return
            }

            unload()
        })
        .catch((error) => {
            console.error(error)
            showMessage("danger", "❌ Upload failed", error)
        })
        .finally(() => {
            submitUploadBtn.disabled = false
        })
}

submitDownloadBtn.onclick = async () => {
    submitDownloadBtn.disabled = true

    fetch("/download_osm_change", {
        method: "POST",
        headers: {
            "Content-Encoding": "deflate",
            "Content-Type": "application/json",
        },
        body: await deflateCompress({
            relationId: relationId,
            route: routeData,
            tags: relationTags,
            tagsOriginal: relationTagsOriginal,
            newStops: newStopsPayload(),
            newStopPositions: stopPositionsPayload(),
            stopAreas: stopAreasPayload(createdPlaceholders()),
            naptanTagAdditions: tagAdditionsPayload(),
            stopMoves: stopMovesPayload(),
            ...routeMasterPayload(),
        }),
    })
        .then(async (resp) => {
            if (!resp.ok) {
                showMessage(
                    "danger",
                    `❌ Download failed - ${resp.status}`,
                    await resp.text(),
                )
                return
            }

            return resp.blob()
        })
        .then((blob) => {
            if (!blob) return

            const a = document.createElement("a")
            a.href = URL.createObjectURL(blob)
            const name = relationId !== null ? `${relationId}` : "new"
            a.download = `relatify_${name}_${new Date().toISOString().replace(/:/g, "_")}.osc`
            a.click()
        })
        .catch((error) => {
            console.error(error)
            showMessage("danger", "❌ Download failed", error)
        })
        .finally(() => {
            submitDownloadBtn.disabled = false
        })
}

// support &load=1 in query string
const urlParams = new URLSearchParams(window.location.search)
if (urlParams.get("load") === "1") loadRelationBtn.click()
