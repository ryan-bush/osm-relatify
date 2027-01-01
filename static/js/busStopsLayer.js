import {
    buildEditStopForm,
    buildNaptanDifferencesForm,
    buildNaptanLink,
    buildPolelessNotice,
    buildStopAreaForm,
    buildStopPositionForm,
    buildNewStopForm,
    buildTagFillForm,
    newStopTitle,
    renderTagSections,
} from "./busStopsContext.js"
import { clearStopPanel, showStopPanel } from "./stopPanel.js"
import { canFindRouteFrom, startFindRoute } from "./findRoute.js"
import {
    addNewStop,
    clearNewStops,
    isNewStop,
    moveNewStop,
    newStopCollections,
    removeNewStop,
    updateNewStop,
} from "./busStopsNew.js"
import { isImageryActive, map, openInOpenStreetMap, showImageryAt } from "./map.js"
import { showMessage } from "./messageBox.js"
import {
    addPlatformFill,
    addPolelessFill,
    addTagAddition,
    clearTagAdditions,
    editedTags,
    getDecision,
    getNaptanLink,
    getPlatformFill,
    getPolelessFill,
    getStopEdit,
    getTagAddition,
    hasUndecided,
    missingPlatformTags,
    missingPolelessTags,
    PLATFORM_TAGS,
    naptanComparison,
    naptanLinks,
    polelessType,
    removePlatformFill,
    removePolelessFill,
    removeStopEdit,
    removeTagAddition,
    setDecision,
    setNaptanLink,
    setStopEdit,
    undecidedKeys,
} from "./naptanTagAdditions.js"
import {
    addStopArea,
    clearStopAreas,
    declineStopArea,
    existingAreaFor,
    existingAreasFor,
    getPendingStopArea,
    growStopArea,
    pendingStopAreaFor,
    groupMembers,
    reconcileStopAreas,
    removeNewStopAreas,
    removeStopArea,
    renameStopArea,
    renameExistingStopArea,
    setExistingStopAreas,
    stopAreaDeclined,
    stopAreaSignature,
    stopAreaUploaded,
    stopAreasKnown,
    unrenameStopArea,
} from "./stopAreas.js"
import {
    getStopPositionNode,
    getStopPositionPlacement,
    hasStopPosition,
    planStopPosition,
    removeStopPosition,
    renameStopPosition,
    setStopPosition,
    setStopPositionDirection,
} from "./stopPositions.js"
import {
    applyStopMove,
    clearStopMoves,
    getStopMove,
    isMovableStop,
    moveStop,
    undoStopMove,
} from "./stopMoves.js"
import { getSetting } from "./settings.js"
import { effectiveName, placeKey } from "./stopNames.js"
import { relationTags } from "./relationTagEditor.js"
import {
    escapeHtml,
    getBusCollectionName,
    haversine_distance,
    naptanViewerStopUrl,
    osmUrl,
} from "./utils.js"
import { waysData, waysRBush } from "./waysLayer.js"
import { requestCalcBusRoute, routeData } from "./waysRoute.js"

export let busStopData = null

// stops in NaPTAN that OSM is missing; empty unless the server has NaPTAN enabled
let naptanStops = []

// tags NaPTAN has for stops already in OSM, keyed like the stops' type and id
let naptanTagSuggestions = new Map()

// the stops already in OSM that stand for a NaPTAN stop, keyed the same, to their code
let naptanMatched = new Map()

// how far apart the stops of one place can be, as the server grouped them by
let stopAreaReach = 300

// The stop shown in the sidebar, by the key of its platform or, without one, its stop
// position: kept as a key so a fresh download, which brings new objects, still finds it.
let selectedKey = null

// The selected stop's key while it can be dragged. Only ever the selected one, and only
// over satellite imagery, which is what shows where the stop really is.
let movingKey = null

// whether the stop shown in the sidebar was offered Find route when it was last drawn
let findRouteOffered = false

// the NaPTAN records near each stop the sidebar has shown, by key; null while loading
const naptanRecords = new Map()

// A stop that is not in OSM yet, shown in the sidebar in place of a selected one: one
// being placed where the map was right-clicked ("place"), one being added from a NaPTAN
// record ("naptan"), or one placed earlier in this session ("new").
let draft = null

const stopKey = (stop) => `${stop.type},${stop.id}`

const naptanStopsLayer = L.layerGroup().addTo(map)
const inactiveBusStopsLayer = L.layerGroup().addTo(map)
const activeBusStopsLayer = L.layerGroup().addTo(map)
// a ring round where a draft stop is, or is going
const draftLayer = L.layerGroup().addTo(map)

// the radius bus_collection_builder.py groups stops within (BUS_COLLECTION_SEARCH_AREA);
// a new stop closer than this to another is most likely a duplicate of it
const DUPLICATE_STOP_DISTANCE = 50

export function processBusStopData(fetchData) {
    if (fetchData) {
        if (fetchData.fetchMerge) {
            const memberSet = new Set()

            if (busStopData) {
                for (const entry of busStopData) {
                    if (entry.platform) {
                        if (entry.platform.member) {
                            memberSet.add(`${entry.platform.type},${entry.platform.id}`)
                        }
                    } else if (entry.stop) {
                        if (entry.stop.member) {
                            memberSet.add(`${entry.stop.type},${entry.stop.id}`)
                        }
                    }
                }
            }

            busStopData = fetchData.busStops

            for (const entry of busStopData) {
                if (entry.platform) {
                    const member = memberSet.has(`${entry.platform.type},${entry.platform.id}`)

                    entry.platform.member = member

                    if (entry.stop) entry.stop.member = member
                } else if (entry.stop) {
                    const member = memberSet.has(`${entry.stop.type},${entry.stop.id}`)

                    if (entry.platform) entry.platform.member = member

                    entry.stop.member = member
                }
            }
        } else {
            busStopData = fetchData.busStops
        }

        for (const entry of busStopData) if (entry.platform) applyStopMove(entry.platform)

        // stops the user placed are not in OSM yet, so no download brings them back
        busStopData.push(...newStopCollections())
        applyPendingStopPositions()

        // worked out afresh for the whole downloaded area, so replaced rather than merged
        setExistingStopAreas(fetchData.stopAreas ?? null)
        stopAreaReach = fetchData.stopAreaSearchArea ?? stopAreaReach
        naptanStops = fetchData.naptanStops ?? []
        naptanTagSuggestions = new Map((fetchData.naptanTags ?? []).map((suggestion) => [stopKey(suggestion), suggestion]))
        naptanMatched = new Map(Object.entries(fetchData.naptanMatched ?? {}))
        // a stop the mapper linked by hand keeps that link through every download
        for (const [key, record] of naptanLinks()) applyNaptanLink(key, record)
        // after the suggestions, as the groups go by the names stops are going to have
        reconcileGroups()

        // after the suggestions, which is where an accepted rename is looked up
        refreshDerivedNames()
    } else {
        busStopData = null
        naptanStops = []
        naptanTagSuggestions = new Map()
        naptanMatched = new Map()
        selectedKey = null
        draft = null
        draftLayer.clearLayers()
        naptanRecords.clear()
        setExistingStopAreas([])
        clearNewStops()
        clearTagAdditions()
        clearStopMoves()
        clearStopAreas()
    }

    onBusStopDataChanged()
}

function onBusStopDataChanged() {
    updateBusStopsVisibility()
    refreshStopPanel()
    requestCalcBusRoute()
}

function refreshNewStops() {
    busStopData = busStopData.filter((entry) => !isNewStop(entry.platform)).concat(newStopCollections())
    applyPendingStopPositions()
}

function syncNewStops() {
    refreshNewStops()
    queueNewStopAreas()
    onBusStopDataChanged()
}

// A stop position the user added to a stop already in OSM lives only in the browser, so
// each fresh download has to be given it again.
function applyPendingStopPositions() {
    for (const entry of busStopData) {
        if (!entry.platform || isNewStop(entry.platform)) continue

        if (keepsItsPendingStopPosition(entry)) {
            // the platform decides whether the route calls here; the two never disagree
            const node = getStopPositionNode(entry.platform)
            node.member = true
            entry.stop = node
            continue
        }

        removeStopPosition(entry.platform)

        // nothing is creating the node any more, so the collection stops carrying it;
        // otherwise it would still be drawn, and still sent as a member of the route
        if (isNewStop(entry.stop)) entry.stop = null
    }
}

// Whether the stop position put on the road for `entry` is still one to create.
function keepsItsPendingStopPosition(entry) {
    if (!getStopPositionNode(entry.platform)) return false

    // OSM has gained one since, so ours is not needed after all
    if (entry.stop && !isNewStop(entry.stop)) return false

    // the stop is no longer in the route, so neither is its stop position
    return Boolean(entry.platform.member)
}

// The markers drawn for each stop, by the stop they are for. A long route has thousands of
// stops along it, and drawing them all again on every click is what makes the map lag, so
// a stop's markers are kept for as long as nothing they show has changed.
const drawnStops = new Map()
let seenStops = new Set()

function drawStop(key, parent, signature, draw) {
    seenStops.add(key)

    const drawn = drawnStops.get(key)
    if (drawn && drawn.parent === parent && drawn.signature === signature) return
    if (drawn) drawn.parent.removeLayer(drawn.group)

    const group = L.layerGroup()
    draw(group)
    parent.addLayer(group)
    drawnStops.set(key, { parent: parent, signature: signature, group: group })
}

export function updateBusStopsVisibility() {
    seenStops = new Set()
    if (movingKey !== selectedKey) movingKey = null

    if (busStopData && waysRBush) {
        addNaptanStopsToLayer()

        for (const [i, busStopCollection] of busStopData.entries()) {
            const name = getBusCollectionName(busStopCollection)

            if (isNewStop(busStopCollection.platform)) {
                addNewStopToLayer(busStopCollection.platform)
            } else if (busStopCollection.platform) {
                addBusStopToLayer(i, busStopCollection.platform, name, "platform")
            } else if (busStopCollection.stop) {
                addBusStopToLayer(i, busStopCollection.stop, name, "stop")
            }
        }
    }

    for (const [key, drawn] of drawnStops) {
        if (seenStops.has(key)) continue
        drawn.parent.removeLayer(drawn.group)
        drawnStops.delete(key)
    }
}

const setMemberState = (i, member) => {
    const entry = busStopData[i]

    if (entry.platform) {
        entry.platform.member = member
    }

    if (entry.stop) {
        entry.stop.member = member
    }

    // a stop position is only ever uploaded as part of the stop it serves
    if (!member && entry.platform && entry.stop && isNewStop(entry.stop)) {
        removeStopPosition(entry.platform)
        entry.stop = null
    }

    onBusStopDataChanged()
}

function createBusStopIcon(iconUrl, size, className = "bus-stop-icon") {
    return L.icon({
        className: className,
        iconUrl: iconUrl,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
    })
}

const isNearRoute = (latLng) =>
    waysRBush.search({
        minX: latLng[0],
        minY: latLng[1],
        maxX: latLng[0],
        maxY: latLng[1],
    }).length > 0

function addBusStopToLayer(i, stop, name, role) {
    const move = getStopMove(stop)
    const moving = stopKey(stop) === movingKey
    // one being moved stays in sight, however far from the route it is taken
    if (!stop.member && !move && !moving && !isNearRoute(stop.latLng)) return

    const suggestion = naptanTagSuggestions.get(stopKey(stop))
    const addition = getTagAddition(stop)
    // only a stop the route calls at has to be decided before uploading
    const undecided = stop.member && hasUndecided(stop, suggestion?.differing)
    const className = `${
        undecided
            ? "bus-stop-icon bus-stop-naptan-undecided"
            : addition || move
              ? "bus-stop-icon bus-stop-tags-added"
              : "bus-stop-icon"
    }${stopKey(stop) === selectedKey ? " bus-stop-selected" : ""}`

    const naptanNote = undecided
        ? "<br><small>NaPTAN disagrees — needs a decision</small>"
        : addition
          ? "<br><small>NaPTAN tags will be added</small>"
          : suggestion?.tags && Object.keys(suggestion.tags).length
            ? "<br><small>Missing tags NaPTAN has</small>"
            : ""
    const platformFill = getPlatformFill(stop)
    const platformMissing = role === "platform" && platformTagsWanted(stop) ? missingPlatformTags(stop) : null
    const platformNote = platformFill
        ? `<br><small>Will be tagged ${escapeHtml(tagList(platformFill.tags))}</small>`
        : platformMissing
          ? `<br><small>Missing ${escapeHtml(tagList(platformMissing))}</small>`
          : ""
    const moveNote = moving
        ? "<br><small>Drag to move</small>"
        : move
          ? "<br><small>Will be moved here</small>"
          : ""
    const poleless = role === "platform" ? polelessOffer(stop) : null
    const polelessNote = poleless
        ? `<br><small>${poleless.added ? "Will be tagged" : "Missing"} ${escapeHtml(tagList(poleless.tags))}</small>`
        : ""
    const tooltip = name + naptanNote + platformNote + polelessNote + moveNote

    const newStopPosition = busStopData[i].stop && isNewStop(busStopData[i].stop) ? busStopData[i].stop : null
    const signature = JSON.stringify([
        i,
        role,
        stop.member,
        stop.latLng,
        className,
        tooltip,
        moving,
        move?.from,
        newStopPosition && [newStopPosition.latLng, newStopPosition.name],
    ])

    drawStop(stop, stop.member ? activeBusStopsLayer : inactiveBusStopsLayer, signature, (group) => {
        const marker = L.marker(stop.latLng, {
            icon: createBusStopIcon(`/static/img/bus_stop_${stop.member ? "on" : "off"}.webp`, stop.member ? 24 : 20, className),
            opacity: stop.member ? 1 : 0.8,
            draggable: moving,
            autoPan: true,
        }).addTo(group)

        marker.bindTooltip(tooltip, {
            direction: "top",
            offset: [0, -10],
        })

        // a click that was meant to be a drag should not take the stop off the route
        if (!moving) marker.on("click", () => setMemberState(i, !stop.member))
        marker.on("contextmenu", () => selectStop(stop))
        marker.on("dragend", () => {
            const { lat, lng } = marker.getLatLng()
            changeStopPlace(stop, () => moveStop(stop, [lat, lng]))
        })

        if (move) addMovedFromToLayer(move, group)

        if (newStopPosition) addStopPositionToLayer(stop.latLng, newStopPosition, group)
    })
}

// where OSM has a stop that is being moved, joined to where it is going
function addMovedFromToLayer(move, layer) {
    const style = { color: "#2f7bd8", weight: 2, interactive: false }
    L.circleMarker(move.from, { ...style, radius: 5, fillColor: "#fff", fillOpacity: 1 }).addTo(layer)
    L.polyline([move.from, move.to], { ...style, dashArray: "3 3" }).addTo(layer)
}

function startMovingStop(stop) {
    if (!showImageryAt(stop.latLng)) {
        showMessage(
            "warning",
            "No satellite layer",
            "Bus stops can only be moved over satellite imagery, and this map has no satellite layer. " +
                "Add one, such as Mapbox Satellite by setting <code>MAPBOX_TOKEN</code>, then try again.",
        )
        return
    }

    movingKey = stopKey(stop)
    updateBusStopsVisibility()
    refreshStopPanel()
}

function stopMovingStop() {
    movingKey = null
    updateBusStopsVisibility()
    refreshStopPanel()
}

// picking a map without imagery, or zooming out of it, puts the stop down
map.on("imagerychange", () => {
    if (movingKey && !isImageryActive()) stopMovingStop()
})

// `change` moves the stop, or puts it back; what was worked out from its place follows.
function changeStopPlace(stop, change) {
    const collection = findCollection(stopKey(stop))
    if (!collection) return

    const before = groupMembers(collectionsInGroup(collection))
    change()
    // listed by their distance from where the stop was
    naptanRecords.delete(stopKey(stop))

    if (!hasStopPosition(stop)) {
        onBusStopDataChanged()
        return
    }

    // as for a new stop: one it was being given is worked out afresh for where it now is
    const placement = stopPositionFor(stop.latLng, true)
    setStopPosition(stop, placement, nameOf(stop), directionFor(placement))
    onStopPositionsChanged(collection, before)
}

function moveActions(stop) {
    const actions = []
    const moving = stopKey(stop) === movingKey

    if (moving || isMovableStop(stop, waysData)) {
        actions.push({
            label: moving ? "Done moving" : "Move",
            title: moving
                ? "Drag the stop on the map, then click here"
                : "Drag this stop to where it really is, over satellite imagery",
            pressed: moving,
            onClick: () => (moving ? stopMovingStop() : startMovingStop(stop)),
        })
    }

    if (getStopMove(stop)) {
        actions.push({
            label: "Undo move",
            title: "Put the stop back where OSM has it",
            onClick: () => changeStopPlace(stop, () => undoStopMove(stop)),
        })
    }

    return actions
}

// Offers a stop position on the road for a stop already in OSM that has none, or takes
// back one that has not been uploaded yet.
function stopPositionForm(collection) {
    const platform = collection.platform
    if (!platform || !canAddStops()) return null

    // the node joins the relation along with the stop, so a stop the route does not call
    // at would leave it on the road as a member of nothing
    if (!platform.member) return null

    const added = hasStopPosition(platform)

    // one it already has, from OSM, is nothing for us to add to
    if (!added && collection.stop) return null

    const placement = added ? null : planStopPosition(platform.latLng, waysData)
    if (!added && !placement) return null

    const direction = placement && travelDirectionOn(placement.segmentId)

    return buildStopPositionForm({
        added: added,
        distance: placement?.distance,
        tags: stopPositionTagsFor(platform, direction),
        onAdd: () => {
            const before = groupMembers(collectionsInGroup(collection))
            setStopPosition(platform, placement, nameOf(platform), direction)
            onStopPositionsChanged(collection, before)
        },
        onRemove: () => {
            const before = groupMembers(collectionsInGroup(collection))
            removeStopPosition(platform)
            onStopPositionsChanged(collection, before)
        },
    })
}

// Lets the mapper change any tag of a stop. Only for a stop already in OSM: one placed in
// this session is edited through its own form, which can still move and delete it.
function editStopForm(collection) {
    const platform = collection.platform
    if (!platform || isNewStop(platform)) return null

    const edit = getStopEdit(platform)

    return buildEditStopForm({
        original: platform.tags ?? {},
        tags: editedTags(platform),
        edited: Boolean(edit),
        required: platformTagsWanted(platform) ? PLATFORM_TAGS : {},
        rename: {
            follows: (name) => renameFollowers(collection, name).map((f) => f.label),
        },
        onSave: (tags, alsoRename) => {
            setStopEdit(platform, tags)
            // typed as having a pole after all, so it is not also to be tagged without one
            if (getPolelessFill(platform) && !missingPolelessTags(platform)) removePolelessFill(platform)
            // worked out afresh each time, so a rename queued by an earlier save
            // does not outlive the name it was following
            unfollowRename(collection)
            if (alsoRename) for (const follower of renameFollowers(collection, tags.name)) follower.apply()
            onStopEditsChanged()
        },
        onRevert: () => {
            removeStopEdit(platform)
            unfollowRename(collection)
            onStopEditsChanged()
        },
    })
}

// What else carries this stop's name and would be left saying the old one: the stop
// position on the road, and the stop area grouping the place. A pending one renames
// itself from the stop, so only what is already in OSM is offered here.
function renameFollowers(collection, name) {
    const followers = []
    name = (name ?? "").trim()
    if (!name) return followers

    const stop = collection.stop
    if (stop && !isNewStop(stop) && (stop.tags?.name ?? "").trim() && (stop.tags.name ?? "").trim() !== name) {
        followers.push({
            kind: "stopPosition",
            label: "the stop position",
            apply: () => setStopEdit(stop, { name: name }),
        })
    }

    const members = groupMembers(collectionsInGroup(collection))
    const area = members.length >= 2 && stopAreasKnown() ? existingAreaFor(members) : null

    if (area && area.name && area.name !== name) {
        followers.push({
            kind: "stopArea",
            label: "the stop area",
            was: area.name,
            apply: () => renameExistingStopArea(members, area, name),
        })
    }

    return followers
}

// A NaPTAN name the mapper accepts renames what was carrying the stop's old name - the
// stop position on the road, and the stop area - as a rename typed into the stop form
// offers to. Worked out afresh from the decision, so taking it back undoes them.
function followNaptanRename(collection) {
    const platform = collection.platform
    // a name the mapper typed outranks NaPTAN's, and has its own say over the rest
    if (getStopEdit(platform)?.tags?.name !== undefined) return

    const oldName = (platform.tags?.name ?? "").trim()
    const name = nameOf(platform)
    const stop = collection.stop

    if (stop && !isNewStop(stop) && (stop.tags?.name ?? "").trim() === oldName) {
        if (name !== oldName) setStopEdit(stop, { name: name })
        else removeStopEdit(stop)
    }

    unfollowRename(collection)
    if (name === oldName) return

    for (const follower of renameFollowers(collection, name)) {
        if (follower.kind === "stopArea" && follower.was === oldName) follower.apply()
    }
}

// Drops a stop area rename that was following this stop, leaving a relation it is still
// missing members from queued for those alone.
function unfollowRename(collection) {
    if (!stopAreasKnown()) return

    const members = groupMembers(collectionsInGroup(collection))
    if (members.length < 2) return

    unrenameStopArea(members, existingAreaFor(members))
}

function onStopEditsChanged() {
    refreshDerivedNames()
    updateBusStopsVisibility()
    refreshStopPanel()
    // a tag-only change still has something to upload when the route itself is unchanged
    requestCalcBusRoute()
}

// the name a stop is going to have, once any NaPTAN rename accepted here is uploaded
function nameOf(stop) {
    if (!stop) return ""

    const naptanName = naptanTagSuggestions.get(stopKey(stop))?.differing?.name
    // a name NaPTAN fills in only ever goes on a stop that has none, so it stands in for
    // one the mapper typed
    const edited = getStopEdit(stop)?.tags?.name ?? getTagAddition(stop)?.tags?.name

    return effectiveName(stop, naptanName, naptanName && getDecision(stop, "name", naptanName), edited)
}

// Which way along the road the buses calling here travel, as the wiki wants it on a stop
// position: relative to the way's own direction, not the compass. Taken from how the
// route actually runs over that way, so the two sides of a road are told apart even when
// both their stop positions sit on the one way.
function travelDirectionOn(segmentId) {
    const uses = routeData?.ways?.filter((routeWay) => routeWay.way.id === segmentId)
    if (!uses?.length) return null

    const reversed = new Set(uses.map((routeWay) => Boolean(routeWay.reversed_latLngs)))

    // the route runs over this way both ways round, so the node serves both
    if (reversed.size > 1) return "both"

    return reversed.has(true) ? "backward" : "forward"
}

// mirrors make_stop_position_tags() in bus_stop_creation.py
function stopPositionTagsFor(platform, direction) {
    const tags = { public_transport: "stop_position" }
    if (relationTags?.route) tags[relationTags.route] = "yes"
    const name = nameOf(platform)
    if (name) tags.name = name
    if (direction) tags.direction = direction
    return tags
}

// A decision made after a stop position or stop area was queued has to reach it, so the
// names in one changeset agree with each other.
function refreshDerivedNames() {
    if (!busStopData) return

    let changed = false
    const index = placeIndex()

    for (const entry of busStopData) {
        const platform = entry.platform
        if (!platform || isNewStop(platform)) continue

        if (hasStopPosition(platform)) {
            changed = renameStopPosition(platform, nameOf(platform)) || changed
        }

        const collections = collectionsInGroup(entry, index)
        const members = groupMembers(collections)
        if (members.length >= 2) {
            // a rename can bring two groups together after an area was queued for one
            if (stopAreasKnown() && existingAreasFor(members).length < 2) {
                changed = growStopArea(members, existingAreaFor(members)) || changed
            }
            changed = renameStopArea(members, groupName(collections)) || changed
        }
    }

    // a rename can bring a new stop together with the stops of its place, or part them
    queueNewStopAreas()

    return changed
}

// The route decides which way the buses at a stop position travel, so every calculation
// can change it. Nothing is recalculated from here, which would loop.
export function refreshStopPositionDirections() {
    if (!busStopData) return

    for (const entry of busStopData) {
        const platform = entry.platform
        if (!platform) continue

        const placement = getStopPositionPlacement(platform)
        if (placement) setStopPositionDirection(platform, travelDirectionOn(placement.segmentId))
    }
}

function onStopPositionsChanged(collection, previousMembers) {
    // before the redraw, so the stop area is settled by the time the panel offers it again
    refreshNewStops()
    followStopAreaMembers(collection, previousMembers)
    queueNewStopAreas()
    onBusStopDataChanged()
}

// A stop position added to a stop that is already grouped belongs in that group's stop
// area as well, so it is queued here rather than left for the mapper to ask for a second
// time. A queued area is keyed by exactly the stops it covers, so one that was waiting
// has to be moved over to the group the new node has joined, or it would be dropped.
function followStopAreaMembers(collection, previousMembers) {
    const collections = collectionsInGroup(collection)
    const members = groupMembers(collections)
    const queued = getPendingStopArea(previousMembers)

    if (queued) removeStopArea(previousMembers)

    // a single element is not a group, as in stopAreaAction
    if (members.length < 2) return

    const existing = existingAreaFor(members)
    const missing = existing ? members.filter((member) => !existing.members.includes(member.key)) : members

    // the relation would have nothing to add, and an upload has no use for that
    if (!missing.length) return

    // one the mapper asked for follows the group it was queued against
    if (queued && !queued.automatic) {
        addStopArea(members, queued.name, existing)
        return
    }

    // Only a stop this change brought into the group is queued on its own account: a
    // group with no area at all is a relation to create, which is the mapper's call, and
    // stops left out of an existing one before now are not this change's doing. Taking
    // the stop position back again therefore leaves nothing behind, as what was queued
    // automatically is worked out afresh rather than carried over.
    if (!existing) return
    if (!missing.some((member) => !previousMembers.some((was) => was.key === member.key))) return

    addStopArea(members, groupName(collections), existing, { automatic: true })
}

// the platform and the stop position are separate elements, each with its own tags
function tagSections(collection) {
    const sections = []

    for (const [label, stop] of [
        ["Platform", collection.platform],
        ["Stop position", collection.stop],
    ]) {
        if (!stop) continue
        // a way the route splits carries a suffixed id, which OSM knows nothing about
        sections.push({ label: `${label} · ${stop.type}/${stop.id.split("_")[0]}`, tags: stop.tags })
    }

    return sections
}

function onTagAdditionsChanged() {
    refreshDerivedNames()
    updateBusStopsVisibility()
    refreshStopPanel()
    // a tag-only change still has something to upload when the route itself is unchanged
    requestCalcBusRoute()
}

function naptanTagsForm(stop, suggestion, addition) {
    const fillable = suggestion?.tags && Object.keys(suggestion.tags).length
    if (!fillable && !addition) return null

    return buildTagFillForm({
        title: addition ? "NaPTAN tags to add" : "Tags the stop is missing",
        text: "Only tags the stop lacks are added; its existing tags are kept. Check this is the stop NaPTAN means.",
        tags: addition?.tags ?? suggestion.tags,
        added: Boolean(addition),
        addLabel: "Add NaPTAN tags",
        onAdd: () => {
            addTagAddition(stop, suggestion.tags)
            onTagAdditionsChanged()
        },
        onRemove: () => {
            removeTagAddition(stop)
            onTagAdditionsChanged()
        },
    })
}

const tagList = (tags) =>
    Object.entries(tags)
        .map(([key, value]) => `${key}=${value}`)
        .join(", ")

// Only a bus route's platforms: a trolleybus stop says trolleybus=yes rather than bus=yes,
// and a new stop is given every one of these on upload anyway. Relations cannot be written.
const platformTagsWanted = (stop) =>
    relationTags?.route === "bus" && !isNewStop(stop) && (stop.type === "node" || stop.type === "way")

// Offers the tags every bus stop platform should carry, for one already in OSM that lacks
// any of them, or takes back those not yet uploaded.
function platformTagsAction(stop) {
    if (!platformTagsWanted(stop)) return null

    const fill = getPlatformFill(stop)
    const tags = fill?.tags ?? missingPlatformTags(stop)
    if (!tags) return null

    return {
        label: fill ? "Platform tags ✓" : "Add platform tags",
        title: fill
            ? `Will be tagged ${tagList(tags)} on upload. Click to take that back.`
            : `Bus stops should carry highway=bus_stop, public_transport=platform and bus=yes. Adds ${tagList(tags)}.`,
        pressed: Boolean(fill),
        onClick: () => {
            if (fill) removePlatformFill(stop)
            else addPlatformFill(stop, tags)
            onTagAdditionsChanged()
        },
    }
}

// What a stop already in OSM lacks of the tags saying it has no pole, when NaPTAN lists it
// as a kind that has none, or what is already queued for it. Null when neither.
function polelessOffer(stop) {
    if (!platformTagsWanted(stop)) return null

    const type = polelessType(stop, naptanTagSuggestions.get(stopKey(stop)))
    const fill = getPolelessFill(stop)
    const tags = fill?.tags ?? (type && missingPolelessTags(stop))
    return tags ? { type: type, tags: tags, added: Boolean(fill) } : null
}

// Only a suggestion: nothing is held up by leaving it alone.
function polelessNotice(stop) {
    const offer = polelessOffer(stop)
    if (!offer) return null

    return buildPolelessNotice({
        ...offer,
        onAdd: () => {
            addPolelessFill(stop, offer.tags)
            onTagAdditionsChanged()
        },
        onRemove: () => {
            removePolelessFill(stop)
            onTagAdditionsChanged()
        },
    })
}

// Where the stop position goes, or null when the user did not ask for one or no route
// road is close enough to carry it.
const stopPositionFor = (latLng, wanted) => (wanted ? planStopPosition(latLng, waysData) : null)

const directionFor = (placement) => (placement ? travelDirectionOn(placement.segmentId) : null)

// Where NaPTAN and the stop hold different values for a tag, the mapper decides which
// one is right. Until every one is decided the route cannot be uploaded.
function naptanDifferencesForm(stop, suggestion, collection) {
    const differing = suggestion?.differing
    if (!differing || !Object.keys(differing).length) return null

    return buildNaptanDifferencesForm({
        rows: Object.entries(differing).map(([tagKey, naptanValue]) => ({
            tagKey: tagKey,
            osmValue: stop.tags?.[tagKey] ?? "",
            naptanValue: naptanValue,
            decision: getDecision(stop, tagKey, naptanValue) ?? null,
        })),
        onDecide: (tagKey, naptanValue, decision) => {
            setDecision(stop, tagKey, naptanValue, decision)
            if (tagKey === "name" && collection.platform === stop) followNaptanRename(collection)
            onTagAdditionsChanged()
        },
    })
}

// The stops of one place: the group the server worked out, plus any stop the user has
// placed here since, which no download knows about yet.
function collectionsInGroup(collection, index = placeIndex()) {
    const group = []

    const add = (entry) => {
        const together = entry.groupId >= 0 ? index.byGroup.get(entry.groupId) : [entry]
        for (const member of together) if (!group.includes(member)) group.push(member)
    }

    add(collection)

    // The server grouped the stops by the names they had when downloaded. One renamed in
    // this session, or placed in it, belongs with the stops nearby that share the name it
    // is going to have. A stop renamed away keeps its old group, whose stop area follows
    // the rename. Stops added along the way are visited too, as the array iterator
    // reaches whatever is appended before it gets there.
    for (const entry of group) {
        const latLng = placeLatLng(entry)

        for (const other of index.byKey.get(index.keyOf.get(entry)) ?? []) {
            if (group.includes(other)) continue
            if (haversine_distance(latLng, placeLatLng(other)) <= stopAreaReach) add(other)
        }
    }

    // in download order, so every stop of the group agrees on which name it takes
    return group.sort((a, b) => index.order.get(a) - index.order.get(b))
}

const placeLatLng = (entry) => (entry.platform ?? entry.stop).latLng

// What collectionsInGroup() looks stops up by, worked out once for a pass over them all.
function placeIndex() {
    const byGroup = new Map()
    const byKey = new Map()
    const keyOf = new Map()
    const order = new Map()

    busStopData.forEach((entry, i) => {
        order.set(entry, i)

        if (entry.groupId >= 0) {
            if (!byGroup.has(entry.groupId)) byGroup.set(entry.groupId, [])
            byGroup.get(entry.groupId).push(entry)
        }

        // as the server does: the platform's name, or the stop position's without one
        const key = placeKey(nameOf(entry.platform) || nameOf(entry.stop))
        if (!key) return

        keyOf.set(entry, key)
        if (!byKey.has(key)) byKey.set(key, [])
        byKey.get(key).push(entry)
    })

    return { byGroup, byKey, keyOf, order }
}

// what the relation should be called: the stops' own name, without the stop letter that
// tells one side of the road from the other
function groupName(collections) {
    for (const entry of collections) {
        const name = nameOf(entry.platform ?? entry.stop)
        if (name) return name
    }
    return ""
}

// A stop placed in this session is in no stop area, and nothing else would put it in one:
// it is edited through its own form rather than offered an area, and a stop with nothing
// across the road is not offered one from anywhere. So its place is grouped as soon as
// it is placed - its stop position, and the stops of its name nearby - either joining the
// area those are already in or as a new one. Worked out afresh whenever the stops change,
// so moving, renaming or deleting a new stop takes its area along.
function queueNewStopAreas() {
    removeNewStopAreas()
    if (!busStopData || !stopAreasKnown()) return

    const index = placeIndex()

    for (const entry of busStopData) {
        if (!isNewStop(entry.platform)) continue

        const collections = collectionsInGroup(entry, index)
        const members = groupMembers(collections)

        // as in stopAreaAction: a single element is not a group
        if (members.length < 2) continue

        // already queued, for this stop's place or by the mapper; or taken back by them
        if (getPendingStopArea(members) || stopAreaDeclined(members)) continue

        const found = existingAreasFor(members)
        // grouped twice over, and which one to add to is not ours to guess
        if (found.length > 1) continue

        const existing = found[0] ?? null
        // grouped by this session a moment ago, and the download has not caught up
        if (!existing && stopAreaUploaded(members)) continue

        const name = groupName(collections)
        if (!existing && !name) continue

        // one the mapper queued for the rest of the place takes the new stop in
        if (growStopArea(members, existing)) continue

        if (!getSetting("newStopArea")) continue

        addStopArea(members, name, existing, { automatic: true, forNewStop: true })
    }
}

// Offers a stop area for the stops of one place, or takes back one not yet uploaded.
function stopAreaForm(collection) {
    if (!busStopData || !collection) return null

    // without knowing which stop areas are already out there, the only thing on offer
    // would be creating one that may well exist already
    if (!stopAreasKnown()) return null

    const collections = collectionsInGroup(collection)
    const members = groupMembers(collections)

    // a single element is not a group; there is nothing for a relation to bring together
    if (members.length < 2) return null

    const found = existingAreasFor(members)
    const pending = getPendingStopArea(members)

    // The place is grouped twice over already. Creating a third is the one thing that
    // would certainly be wrong, and picking one of them to complete is not ours to
    // guess at, so this says what is there and leaves it to the mapper.
    if (found.length > 1) return buildStopAreaForm({ members: members, several: found })

    // Nothing out there holds these stops, but this session put them in a stop area a
    // moment ago and the download has not caught up. Offering a relation of their own
    // again would be offering a duplicate, which is what the upload refuses.
    if (!found.length && !pending && stopAreaUploaded(members)) {
        return buildStopAreaForm({ members: members, uploaded: true })
    }

    const existing = found[0] ?? null
    const missing = existing ? members.filter((member) => !existing.members.includes(member.key)) : members

    // already all in one, and nothing queued: nothing to offer
    if (!pending && !missing.length) return null

    const name = groupName(collections)
    if (!existing && !name) return null

    const shown = shownNames(members, collections)
    const missingKeys = new Set(missing.map((member) => member.key))

    return buildStopAreaForm({
        name: existing?.name || name,
        existing: existing,
        members: shown,
        missing: shown.filter((member) => missingKeys.has(member.key)),
        queued: Boolean(pending),
        onAdd: () => {
            addStopArea(members, name, existing)
            onStopAreasChanged()
        },
        onRemove: () => {
            declineStopArea(members)
            onStopAreasChanged()
        },
    })
}

// The members as the form lists them: a stop being renamed by this changeset is shown by
// the name it is going to have, which is the one the area takes. A stop position with no
// name in OSM was lent its platform's by the download, so it goes by the platform's still.
function shownNames(members, collections) {
    const renamed = new Map()

    for (const entry of collections) {
        for (const stop of [entry.platform, entry.stop]) {
            if (!stop) continue
            const name = nameOf(stop) || nameOf(entry.platform)
            if (name && name !== (stop.tags?.name ?? "").trim()) renamed.set(`${stop.type}/${stop.id.split("_")[0]}`, name)
        }
    }

    return members.map((member) => (renamed.has(member.key) ? { ...member, name: renamed.get(member.key) } : member))
}

function onStopAreasChanged() {
    updateBusStopsVisibility()
    refreshStopPanel()
    // a stop area is a change of its own, even when the route itself is untouched
    requestCalcBusRoute()
}

// A download reshapes the groups, so anything queued against a group that no longer
// looks the same is dropped rather than uploaded against stops the user never saw.
function reconcileGroups() {
    if (!busStopData) return

    const seen = new Set()
    const index = placeIndex()

    for (const entry of busStopData) {
        const members = groupMembers(collectionsInGroup(entry, index))
        if (members.length >= 2) seen.add(stopAreaSignature(members))
    }

    reconcileStopAreas(seen)
}

// What the route summary says about a stop beyond its platform and stop position: the
// stop area it is in or is joining, and the NaPTAN stop it stands for. `naptan` is the
// code, an empty string for a match by name alone, or null for no match.
export function stopSummary(collection) {
    const keys = groupMembers([collection]).map((member) => member.key)
    const existing = stopAreasKnown() ? existingAreasFor(keys.map((key) => ({ key: key }))) : []
    const pendingArea = pendingStopAreaFor(keys)

    let area = null
    if (pendingArea) area = { id: pendingArea.id, name: pendingArea.name, queued: true }
    else if (existing.length) area = { id: existing[0].id, name: existing[0].name, queued: false }

    let naptan = null
    for (const stop of [collection.platform, collection.stop]) {
        if (!stop) continue
        const code = stop.tags?.["naptan:AtcoCode"] ?? getTagAddition(stop)?.tags?.["naptan:AtcoCode"]
        naptan = naptanMatched.get(stopKey(stop)) ?? (isNewStop(stop) && code ? code : null) ?? naptan
    }

    return { area: area, naptan: naptan }
}

// The stops the route calls at that are still waiting on a NaPTAN decision.
export function undecidedDisagreementStops() {
    const result = []

    for (const entry of busStopData ?? []) {
        const platform = entry.platform
        if (!platform || isNewStop(platform) || !platform.member) continue

        const suggestion = naptanTagSuggestions.get(stopKey(platform))
        if (hasUndecided(platform, suggestion?.differing)) result.push(platform)
    }

    return result
}

// ---------------------------------------------------------------------------------------
// The sidebar's "Bus stop" section: everything about the stop last right-clicked.
// ---------------------------------------------------------------------------------------

// The stops Find route can drive to: every one downloaded, however far from the route,
// and the NaPTAN stops OSM is missing. Only one in OSM has a `key`, to be served by.
export function findRouteTargets() {
    const targets = []

    for (const collection of busStopData ?? []) {
        const main = collection.platform ?? collection.stop
        if (!main?.latLng) continue
        targets.push({
            latLng: main.latLng,
            name: getBusCollectionName(collection) || null,
            key: stopKey(main),
        })
    }

    for (const naptanStop of naptanStops) {
        targets.push({ latLng: naptanStop.latLng, name: naptanStop.name || null, key: null, naptan: true })
    }

    return targets
}

// Makes the stop with `key` one the route calls at, or not; whether that changed anything.
export function setStopServed(key, member) {
    const collection = findCollection(key)
    if (!collection) return false

    const main = collection.platform ?? collection.stop
    if (Boolean(main.member) === member) return false

    setMemberState(busStopData.indexOf(collection), member)
    return true
}

// Takes stops out of the route all at once, by the ids a route warning names them with.
export function removeStopsList(ids) {
    const removed = new Set(ids)
    const collections = busStopData.filter((entry) => removed.has((entry.platform ?? entry.stop).id))

    // by the collection, as taking one out can replace the list
    for (const collection of collections) setMemberState(busStopData.indexOf(collection), false)
}

// The roads of the route changed. The sidebar is not drawn again for that, as it would
// lose a form being filled in, unless the stop it shows has come within reach of the
// route, or gone out of it, and Find route is to be offered or taken away.
export function refreshFindRouteAction() {
    // a stop placed this session; a draft not placed yet has no Find route to offer
    if (draft) {
        if (draft.kind === "new" && canFindRouteFrom(draft.stop.latLng) !== findRouteOffered) showDraft()
        return
    }

    if (!selectedKey) return
    const collection = findCollection(selectedKey)
    const main = collection && (collection.platform ?? collection.stop)
    if (main && canFindRouteFrom(main.latLng) !== findRouteOffered) refreshStopPanel()
}

export function selectStop(stop) {
    draft = null
    draftLayer.clearLayers()
    selectedKey = stopKey(stop)
    updateBusStopsVisibility()
    refreshStopPanel()
}

function deselectStop() {
    selectedKey = null
    updateBusStopsVisibility()
    refreshStopPanel()
}

const findCollection = (key) =>
    busStopData?.find(
        (entry) => (entry.platform && stopKey(entry.platform) === key) || (entry.stop && stopKey(entry.stop) === key),
    ) ?? null

// a way the route splits carries a suffixed id, which OSM knows nothing about
const osmId = (stop) => stop.id.split("_")[0]

function textNote(text, className = "all-tags-empty") {
    const element = document.createElement("div")
    element.className = className
    element.textContent = text
    return element
}

function partContent(...elements) {
    const content = document.createElement("div")
    content.className = "stop-part"
    content.append(...elements.filter(Boolean))
    return content
}

function refreshStopPanel() {
    // A draft is a form being filled in, which a redraw would empty; it is redrawn only
    // when it is opened, and dropped here only once the stop it is for has gone.
    if (draft) {
        if (draft.kind === "new" && !newStopCollections().some((entry) => entry.platform === draft.stop)) closeDraft()
        return
    }

    const collection = selectedKey ? findCollection(selectedKey) : null
    if (!collection) {
        selectedKey = null
        clearStopPanel()
        return
    }

    const platform = collection.platform
    const main = platform ?? collection.stop
    const existing = !isNewStop(main)

    const parts = []

    // the stop's own tags: editable for a platform in OSM, read-only otherwise
    const edit = platform ? editStopForm(collection) : null
    parts.push({
        id: "tags",
        title: "Tags",
        badge: platform && getStopEdit(platform) ? { text: "edited" } : null,
        content: partContent(
            edit ??
                renderTagSectionsElement(
                    tagSections({ platform: platform, stop: platform ? null : collection.stop }),
                ),
        ),
    })

    if (platform && existing && relationTags?.route === "bus") {
        const suggestion = naptanTagSuggestions.get(stopKey(platform))
        const outstanding = undecidedKeys(platform, suggestion?.differing).length
        parts.push({
            id: "naptan",
            title: "NaPTAN",
            // only a stop the route calls at holds up the upload
            badge: outstanding ? { text: `${outstanding} to decide`, warning: platform.member } : null,
            content: naptanPart(collection),
        })
    }

    parts.push({
        id: "grouping",
        title: "Stop position & area",
        badge: platform && (hasStopPosition(platform) || pendingStopAreaFor(groupMembers([collection]).map((m) => m.key)))
            ? { text: "queued" }
            : null,
        content: groupingPart(collection),
    })

    const actions = []
    const platformTags = platform ? platformTagsAction(platform) : null
    if (platformTags) actions.push(platformTags)
    if (platform && existing) actions.push(...moveActions(platform))

    findRouteOffered = canFindRouteFrom(main.latLng)
    if (findRouteOffered) {
        actions.push({
            label: "Find route…",
            title: "Add the roads from here to another stop, up to 10 km away",
            onClick: () => startFindRoute(main.latLng, nameOf(main) || getBusCollectionName(collection) || "this stop"),
        })
    }

    actions.push({
        label: "Zoom to",
        title: "Centre the map on this stop",
        onClick: () => map.setView(main.latLng, Math.max(map.getZoom(), 18)),
    })

    if (existing) {
        actions.push({
            label: "View on OSM",
            title: "Open this stop on openstreetmap.org",
            onClick: () => openInOpenStreetMap(`${main.type}/${osmId(main)}`),
        })
        actions.push({
            label: "Edit in iD",
            title: "Open this stop in the iD editor, in a new tab",
            onClick: () =>
                window.open(`${osmUrl}/edit?editor=id&${main.type}=${osmId(main)}`, "_blank", "noopener"),
        })
    }

    const code = atcoCodeOf(platform)
    if (code) actions.push(naptanViewerAction(code))

    showStopPanel({
        key: selectedKey,
        title: nameOf(main) || getBusCollectionName(collection) || "Unnamed stop",
        meta: [
            existing ? `${main.type}/${osmId(main)}` : "new stop",
            platform ? "platform" : "stop position only",
            main.member ? "served by this route" : "not in this route",
            ...(platform && getStopMove(platform) ? ["moved"] : []),
        ].join(" · "),
        onClose: deselectStop,
        notice: platform ? polelessNotice(platform) : null,
        parts: parts,
        actions: actions,
    })
}

function renderTagSectionsElement(sections) {
    const content = document.createElement("div")
    content.append(renderTagSections(sections))
    return content
}

// The ATCO code of the NaPTAN record a stop stands for: one linked by hand, else the one
// matching found, else whatever its own tag says. The first of several.
function atcoCodeOf(stop) {
    if (!stop) return null
    const key = stopKey(stop)
    return (
        getNaptanLink(stop)?.atcoCode ||
        (naptanMatched.get(key) ?? "").split(";")[0] ||
        (stop.tags?.["naptan:AtcoCode"] ?? "").split(";")[0].trim() ||
        null
    )
}

// a code from a stop the route calls at, which is where the NaPTAN Viewer finds the route
export function routeAtcoCode() {
    for (const entry of busStopData ?? []) {
        if (!entry.platform?.member) continue
        const code = atcoCodeOf(entry.platform)
        if (code) return code
    }
    return null
}

function naptanViewerAction(code) {
    return {
        label: "NaPTAN Viewer",
        title: `Open ${code} in the NaPTAN Viewer, in a new tab`,
        onClick: () => window.open(naptanViewerStopUrl(code), "_blank", "noopener"),
    }
}

// the NaPTAN record the stop stands for, the others nearby, and what NaPTAN has to say
function naptanPart(collection) {
    const platform = collection.platform
    const key = stopKey(platform)
    const link = getNaptanLink(platform)
    const code = atcoCodeOf(platform)

    const candidates = naptanRecordsFor(platform, code ? [code] : [])
    const linked = link ?? candidates?.find((record) => record.atcoCode === code) ?? null
    const suggestion = naptanTagSuggestions.get(key)

    const content = partContent(
        buildNaptanLink({
            linked: linked,
            code: code,
            byHand: Boolean(link),
            candidates: candidates,
            onLink: (record) => relinkNaptan(platform, record),
        }),
        naptanTagsForm(platform, suggestion, getTagAddition(platform)),
        naptanDifferencesForm(platform, suggestion, collection),
    )
    content.classList.add("naptan-part")
    content.dataset.stopKey = key
    return content
}

// Asked for once per stop the sidebar shows, and kept: NaPTAN changes daily at most.
// Only the NaPTAN part is redrawn when they arrive, so typing in the tag table above is
// left alone.
function naptanRecordsFor(stop, codes) {
    const key = stopKey(stop)
    if (naptanRecords.has(key)) return naptanRecords.get(key)

    naptanRecords.set(key, null)

    fetch("/naptan_stops", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ latLng: stop.latLng, codes: codes }),
    })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`NaPTAN lookup failed - ${r.status}`))))
        .then((data) => naptanRecords.set(key, data.stops ?? []))
        .catch((error) => {
            console.error(error)
            naptanRecords.set(key, [])
        })
        .finally(() => {
            const shown = document.querySelector(`#stop-panel .naptan-part[data-stop-key="${key}"]`)
            const collection = findCollection(key)
            if (shown && collection) shown.replaceWith(naptanPart(collection))
        })

    return null
}

// The mapper says the stop stands for a different NaPTAN record from the one matching
// found. What NaPTAN has to fill in and to decide on is worked out against that one
// instead, here rather than by the server, which only ever compared the first.
function relinkNaptan(stop, record) {
    setNaptanLink(stop, record)
    applyNaptanLink(stopKey(stop), record)
    onTagAdditionsChanged()
}

function applyNaptanLink(key, record) {
    const stop = findCollection(key)?.platform
    if (!stop || stopKey(stop) !== key) return

    const { tags, differing } = naptanComparison(stop.tags ?? {}, record.tags)
    naptanTagSuggestions.set(key, { type: stop.type, id: stop.id, atcoCode: record.atcoCode, tags, differing })
    naptanMatched.set(key, record.atcoCode)
    // it is mapped now, so it is no longer offered as a stop OSM is missing
    naptanStops = naptanStops.filter((naptanStop) => naptanStop.atcoCode !== record.atcoCode)
}

// the stop position on the road and the stop area the place is grouped in
function groupingPart(collection) {
    const platform = collection.platform
    const elements = []

    const positionForm = stopPositionForm(collection)
    if (positionForm) elements.push(positionForm)
    else if (collection.stop && collection.stop !== platform && !hasStopPosition(platform ?? {}))
        elements.push(
            renderTagSectionsElement([
                {
                    label: `Stop position · ${collection.stop.type}/${osmId(collection.stop)}`,
                    // with a rename it is following, as it will be uploaded
                    tags: editedTags(collection.stop),
                },
            ]),
        )
    else if (platform && !collection.stop && canAddStops())
        elements.push(
            textNote(
                platform.member
                    ? "No route road is close enough for a stop position."
                    : "Add the stop to the route to give it a stop position.",
            ),
        )

    const areaForm = stopAreaForm(collection)
    if (areaForm) elements.push(areaForm)
    else {
        const area = stopSummary(collection).area
        elements.push(
            textNote(
                area
                    ? `In stop area “${area.name || "unnamed"}”${area.id ? ` (relation/${area.id})` : ""}.`
                    : stopAreasKnown()
                      ? "No other stop nearby to group with."
                      : "Stop areas were not checked for this download.",
            ),
        )
    }

    return partContent(...elements)
}

// new stops are bus platforms; tram stops are tagged differently and sit on the track
const canAddStops = () => busStopData !== null && ["bus", "trolleybus"].includes(relationTags?.route)

function findNearbyStop(latLng, except) {
    let nearest = null

    for (const entry of busStopData) {
        const stop = entry.platform ?? entry.stop
        if (stop === except) continue

        const distance = haversine_distance(latLng, stop.latLng)
        if (distance > DUPLICATE_STOP_DISTANCE || (nearest && distance >= nearest.distance)) continue

        nearest = { name: entry.platform?.name || entry.stop?.name || "", distance }
    }

    return nearest
}

map.on("contextmenu", (e) => {
    if (!canAddStops()) return
    openDraft({ kind: "place", latLng: [e.latlng.lat, e.latlng.lng] })
})

function openDraft(next) {
    selectedKey = null
    draft = next
    updateBusStopsVisibility()
    showDraft()
}

function closeDraft() {
    draft = null
    draftLayer.clearLayers()
    refreshStopPanel()
}

// Saving a draft stop shows the stop it made, to check it over or change it again.
function showNewStop(stop) {
    syncNewStops()
    openDraft({ kind: "new", stop: stop, latLng: stop.latLng })
}

function showDraft() {
    const { kind, stop = null, naptanStop = null } = draft
    const latLng = stop?.latLng ?? draft.latLng
    const placement = planStopPosition(latLng, waysData)

    draftLayer.clearLayers()
    L.circleMarker(latLng, {
        radius: 16,
        weight: 3,
        color: "#2563eb",
        fill: false,
        interactive: false,
    }).addTo(draftLayer)

    const form = buildNewStopForm({
        stop: stop,
        tags: naptanStop?.tags ?? null,
        nearby: findNearbyStop(latLng, stop),
        routeType: relationTags?.route,
        stopPosition: {
            available: Boolean(placement),
            // asked of the store for a stop placed already: it does not carry its own
            checked: stop ? hasStopPosition(stop) : getSetting("newStopPosition"),
            direction: placement && travelDirectionOn(placement.segmentId),
        },
        onSave: (tags, wantStopPosition) => {
            const chosen = stopPositionFor(latLng, wantStopPosition)
            if (stop) {
                updateNewStop(stop, tags, chosen, directionFor(chosen))
                showNewStop(stop)
            } else {
                showNewStop(addNewStop([...latLng], tags, chosen, directionFor(chosen)))
            }
        },
        onDelete: () => {
            removeNewStop(stop)
            draft = null
            draftLayer.clearLayers()
            syncNewStops()
        },
    })

    const draftCode = naptanStop?.atcoCode ?? stop?.tags?.["naptan:AtcoCode"] ?? null

    // the form's own "Tags on upload" lists what the stop will carry on upload
    const parts = [{ id: "new-stop", title: "Details", content: partContent(form) }]

    // a stop placed already can be driven from, as one in OSM can
    findRouteOffered = Boolean(stop) && canFindRouteFrom(latLng)

    showStopPanel({
        key: stop ? stopKey(stop) : `draft:${kind}:${naptanStop?.atcoCode ?? latLng.join(",")}`,
        title: stop ? stop.name || newStopTitle(stop) : newStopTitle(null, naptanStop?.tags),
        meta: stop
            ? "new stop · created on upload · drag it on the map to move it"
            : kind === "naptan"
              ? `In NaPTAN, missing from OSM · ${naptanStop.atcoCode}`
              : "Where the map was right-clicked",
        onClose: closeDraft,
        parts: parts,
        actions: [
            ...(findRouteOffered
                ? [
                      {
                          label: "Find route…",
                          title: "Add the roads from here to another stop, up to 10 km away",
                          onClick: () => startFindRoute(stop.latLng, stop.tags?.name || "the new stop"),
                      },
                  ]
                : []),
            {
                label: "Zoom to",
                title: "Centre the map on this stop",
                onClick: () => map.setView(latLng, Math.max(map.getZoom(), 18)),
            },
            ...(draftCode ? [naptanViewerAction(draftCode)] : []),
        ],
    })

    // a stop being added is named first; one already placed is only being looked at
    if (!stop) {
        const field = form.querySelector(".tag-text").hidden ? form.elements.name : form.querySelector(".tag-textarea")
        field.focus({ preventScroll: true })
    }
}

function addNaptanStopsToLayer() {
    // a stop already added from a suggestion takes its place on the map
    const added = new Set(
        newStopCollections()
            .map((entry) => entry.platform.tags["naptan:AtcoCode"])
            .filter(Boolean),
    )

    for (const naptanStop of naptanStops) {
        if (added.has(naptanStop.atcoCode) || !isNearRoute(naptanStop.latLng)) continue

        // it looks the same for as long as it is shown
        drawStop(naptanStop, naptanStopsLayer, "", (group) => {
            const marker = L.marker(naptanStop.latLng, {
                icon: createBusStopIcon("/static/img/bus_stop_off.webp", 20, "bus-stop-icon naptan-stop-icon"),
            }).addTo(group)

            const indicator = naptanStop.indicator ? ` <i>${escapeHtml(naptanStop.indicator)}</i>` : ""
            const unmarked = naptanStop.tags["naptan:BusStopType"] === "CUS" ? " (unmarked stop)" : ""
            marker.bindTooltip(`${escapeHtml(naptanStop.name)}${indicator}<br><small>In NaPTAN, missing from OSM${unmarked}</small>`, {
                direction: "top",
                offset: [0, -10],
            })

            const suggest = () => openDraft({ kind: "naptan", naptanStop: naptanStop, latLng: naptanStop.latLng })

            marker.on("click", suggest)
            marker.on("contextmenu", suggest)
        })
    }
}

function addNewStopToLayer(stop) {
    const node = getStopPositionNode(stop)
    const signature = JSON.stringify([stop.name, stop.latLng, node && [node.latLng, node.name]])

    drawStop(stop, activeBusStopsLayer, signature, (group) => {
        const marker = L.marker(stop.latLng, {
            icon: createBusStopIcon("/static/img/bus_stop_on.webp", 24, "bus-stop-icon bus-stop-new"),
            draggable: true,
            autoPan: true,
        }).addTo(group)

        marker.bindTooltip(`${escapeHtml(stop.name)} <i>(new)</i>`, {
            direction: "top",
            offset: [0, -10],
        })

        marker.on("dragend", () => {
            const { lat, lng } = marker.getLatLng()
            const latLng = [lat, lng]
            // a stop that had a stop position keeps one, worked out afresh for where it now is
            const moved = hasStopPosition(stop) ? stopPositionFor(latLng, true) : null
            moveNewStop(stop, latLng, moved, directionFor(moved))
            syncNewStops()
            // the stop position and the stops nearby are worked out afresh for the new place
            if (draft?.stop === stop) openDraft({ kind: "new", stop: stop, latLng: stop.latLng })
        })

        const show = () => openDraft({ kind: "new", stop: stop, latLng: stop.latLng })
        marker.on("click", show)
        marker.on("contextmenu", show)

        if (node) addStopPositionToLayer(stop.latLng, node, group)
    })
}

// the node that will go on the road, shown so its place along the route is obvious
function addStopPositionToLayer(platformLatLng, node, layer) {
    const latLng = node.latLng

    L.circleMarker(latLng, {
        radius: 5,
        weight: 2,
        color: "#e0a800",
        fillColor: "#fff",
        fillOpacity: 1,
    })
        .addTo(layer)
        .bindTooltip(`${escapeHtml(node.name)} <i>(new stop position)</i>`, {
            direction: "top",
            offset: [0, -8],
        })

    L.polyline([platformLatLng, latLng], {
        color: "#e0a800",
        weight: 2,
        dashArray: "3 3",
        interactive: false,
    }).addTo(layer)
}
