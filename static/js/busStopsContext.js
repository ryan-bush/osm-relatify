import { createTagEditor } from "./tagEditor.js"
import { restoreRequiredTags } from "./tagEntries.js"
import { createTagText } from "./tagText.js"

// Whether stop tags are shown as a block of text rather than rows. Rows to begin with;
// after that, whichever the mapper last picked, as the next stop is likely edited the same way.
const tagMode = { text: false }

// The forms of the sidebar's "Bus stop" section. Each builds its part and hands back the
// element; busStopsLayer.js decides what to show and draws it again after every change.

const FORM_KEYS = ["name", "local_ref", "shelter", "bench"]

// mirrors make_new_stop_tags() and make_stop_position_tags() in bus_stop_creation.py:
// these are added on upload, so a preview without them would not be the whole story
function requiredPlatformTags(routeType) {
    const result = { highway: "bus_stop", public_transport: "platform" }
    if (routeType) result[routeType] = "yes"
    return result
}

const platformUploadTags = (tags, routeType) => ({ ...tags, ...requiredPlatformTags(routeType) })

function stopPositionUploadTags(tags, routeType, direction) {
    const result = { public_transport: "stop_position" }
    if (routeType) result[routeType] = "yes"
    if (tags.name) result.name = tags.name
    if (direction) result.direction = direction
    return result
}

const YES_NO = ["", "yes", "no"]

// Whether two sets of tags say the same, an empty value counting as no tag at all.
function sameTags(a, b) {
    const present = (tags) => Object.entries(tags).filter(([, value]) => value !== "")
    const left = present(a)
    return left.length === present(b).length && left.every(([key, value]) => b[key] === value)
}

// A Save button is only blue, and only does anything, while there is something to save.
function showSaveNeeded(button, needed) {
    button.disabled = !needed
    button.classList.toggle("btn-primary", needed)
    button.classList.toggle("btn-light", !needed)
    button.title = needed ? "" : "Nothing has changed since the last save"
}

const yesNoOptions = `
    <option value="">Unknown</option>
    <option value="yes">Yes</option>
    <option value="no">No</option>`

// What the sidebar calls the stop the new stop form is for.
export const newStopTitle = (stop, tags) =>
    stop ? "New bus stop" : tags?.["naptan:AtcoCode"] ? "Add this stop from NaPTAN" : "Add a bus stop here"

// Adds a new stop when `stop` is null, starting from `tags` if given, otherwise edits
// that pending stop. Tags the form has no field for, such as naptan:*, are rows of a tag
// table below the fields, where more can be added.
// `stopPosition` is { available, checked }; onSave is given the tags and whether a stop
// position on the road was asked for.
export function buildNewStopForm({
    stop = null,
    tags = null,
    nearby = null,
    stopPosition = null,
    routeType = null,
    onSave,
    onDelete = null,
}) {
    const initialTags = stop?.tags ?? tags ?? {}
    const atcoCode = initialTags["naptan:AtcoCode"]

    const form = document.createElement("form")
    form.className = "new-stop-form"
    form.innerHTML = `
        <div class="new-stop-naptan" hidden></div>
        <div class="mb-1.5 flex justify-end tag-mode"></div>
        <div class="tag-fields">
            <label>Name
                <input class="form-control form-control-sm" name="name" maxlength="255" required pattern=".*\\S.*">
            </label>
            <label>Local ref <span class="text-slate-500">(stop letter or stand)</span>
                <input class="form-control form-control-sm" name="local_ref" maxlength="255">
            </label>
            <div class="flex gap-2">
                <label class="flex-auto">Shelter
                    <select class="form-select form-select-sm" name="shelter">${yesNoOptions}</select>
                </label>
                <label class="flex-auto">Bench
                    <select class="form-select form-select-sm" name="bench">${yesNoOptions}</select>
                </label>
            </div>
            <div class="tag-rows">
                <table class="table table-sm table-bordered table-tags mb-1">
                    <tbody></tbody>
                </table>
                <div class="flex justify-between mb-2">
                    <button type="button" class="btn btn-link btn-sm p-0 new-stop-toggle">Show all tags</button>
                    <button type="button" class="btn btn-link btn-sm p-0 ml-auto new-stop-add">+ Add tag</button>
                </div>
            </div>
        </div>
        <div class="tag-text" hidden></div>
        <div class="new-stop-nearby duplicate-note" hidden></div>
        <label class="new-stop-check">
            <input type="checkbox" name="stop_position">
            <span></span>
        </label>
        <div class="new-stop-nearby nearby-note" hidden></div>
        <details class="new-stop-tags">
            <summary>Tags on upload</summary>
            <div class="new-stop-tags-body"></div>
        </details>
        <div class="flex gap-2">
            <button type="submit" class="btn btn-sm btn-primary flex-auto new-stop-save">${stop ? "Save" : "Add stop"}</button>
            ${stop ? '<button type="button" class="btn btn-sm btn-outline-danger new-stop-delete">Delete</button>' : ""}
        </div>`

    // set through the DOM rather than the template, so typed text is never parsed as HTML
    function setFields(tags) {
        for (const key of FORM_KEYS) {
            const field = form.elements[key]
            const value = tags[key] ?? ""
            // never silently drop a value the select does not offer
            if (field.options && ![...field.options].some((option) => option.value === value)) {
                field.add(new Option(value, value))
            }
            field.value = value
        }
    }
    setFields(initialTags)

    const stopPositionCheck = form.elements.stop_position
    const stopPositionLabel = stopPositionCheck.nextElementSibling

    if (stopPosition?.available) {
        stopPositionCheck.checked = stopPosition.checked
        stopPositionLabel.textContent = "Also mark where the bus halts, on the road"
    } else {
        stopPositionCheck.checked = false
        stopPositionCheck.disabled = true
        stopPositionLabel.textContent = stopPosition
            ? "No route road is close enough for a stop position"
            : "A stop position needs the route drawn first"
    }

    if (atcoCode) {
        const details = [
            `NaPTAN ${atcoCode}`,
            initialTags["naptan:Indicator"],
            initialTags["naptan:Bearing"] && `buses heading ${initialTags["naptan:Bearing"]}`,
        ]
        const notice = form.querySelector(".new-stop-naptan")
        notice.textContent = `${details.filter(Boolean).join(" · ")}. NaPTAN positions can be tens of metres out, so drag the stop to where the pole is.`
        notice.hidden = false
    }

    if (nearby) {
        const notice = form.querySelector(".nearby-note")
        const who = nearby.name ? `“${nearby.name}”` : "Another stop"
        notice.textContent = `${who} is ${Math.round(nearby.distance)} m away. Make sure this is not the same stop.`
        notice.hidden = false
    }

    // every tag the fields above do not own
    let rowTags = {}
    const tableBody = form.querySelector("tbody")

    const editor = createTagEditor({
        tableBody,
        toggleButton: form.querySelector(".new-stop-toggle"),
        addButton: form.querySelector(".new-stop-add"),
        onChange: (tags) => {
            rowTags = tags ?? {}
        },
    })

    const withoutFields = (tags) =>
        Object.fromEntries(Object.entries(tags).filter(([key]) => !FORM_KEYS.includes(key)))

    editor.load(withoutFields(initialTags))

    // what the stop carries as the form stands: the rows, plus whatever the fields say
    function collectTags() {
        const collected = withoutFields(rowTags)
        for (const key of FORM_KEYS) {
            const value = form.elements[key].value.trim()
            if (value) collected[key] = value
        }
        return collected
    }

    const tagsBody = form.querySelector(".new-stop-tags-body")

    function refreshTags() {
        const collected = collectTags()
        const sections = [{ label: "Platform · new node", tags: platformUploadTags(collected, routeType) }]

        if (stopPositionCheck.checked) {
            sections.push({
                label: "Stop position · new node on the road",
                tags: stopPositionUploadTags(collected, routeType, stopPosition?.direction),
            })
        }

        tagsBody.replaceChildren(renderTagSections(sections))
    }

    // a stop already placed has something to save only once the form says otherwise than
    // it does; one not placed yet is always there to add
    const saveButton = form.querySelector(".new-stop-save")
    const initialStopPosition = stopPositionCheck.checked

    function refreshSave() {
        if (!stop) return
        showSaveNeeded(
            saveButton,
            !sameTags(collectTags(), initialTags) || stopPositionCheck.checked !== initialStopPosition,
        )
    }

    function refresh() {
        refreshTags()
        refreshSave()
    }

    refresh()
    form.addEventListener("input", refresh)
    form.addEventListener("change", refresh)
    // a row's ✕ changes the tags with a click rather than an input event
    form.querySelector(".tag-rows").addEventListener("click", () => queueMicrotask(refresh))

    // A key given twice, in two rows or in a row and a field, would silently lose one.
    function findClash() {
        const duplicate = tableBody.querySelector(".tag-duplicate input")
        if (duplicate) return { input: duplicate, message: "A key is used twice. Remove or rename one of them." }

        const input = [...tableBody.querySelectorAll(".key input")].find((el) => FORM_KEYS.includes(el.value.trim()))
        return input && { input, message: `${input.value.trim()} has its own field above. Set it there and remove this row.` }
    }

    // The text shows the required tags too, which the upload adds and the stop itself does
    // not carry until then.
    const required = requiredPlatformTags(routeType)
    const tagText = createTagText({
        switcher: form.querySelector(".tag-mode"),
        rows: form.querySelector(".tag-fields"),
        text: form.querySelector(".tag-text"),
        mode: tagMode,
        getTags: () => platformUploadTags(collectTags(), routeType),
        setTags: (tags) => {
            const own = Object.fromEntries(Object.entries(tags).filter(([key]) => !(key in required)))
            setFields(own)
            editor.setTags(withoutFields(own))
        },
        check: (tags) => restoreRequiredTags(tags, required, true),
        getClash: () => findClash()?.message,
        onChange: () => {
            // the browser cannot point at a name field that is hidden
            form.noValidate = tagMode.text
            // what it said may be fixed; saving looks again
            form.querySelector(".duplicate-note").hidden = true
            refresh()
        },
    })
    form.noValidate = tagMode.text

    form.onsubmit = (e) => {
        e.preventDefault()

        if (!tagText.commit()) return tagText.focus()

        const noName = !form.elements.name.value.trim() && {
            input: tagText.textarea,
            message: "A new stop needs a name.",
        }
        const clash = findClash() || noName
        const clashNote = form.querySelector(".duplicate-note")
        clashNote.hidden = !clash
        if (clash) {
            clashNote.textContent = clash.message
            clash.input.focus()
            return
        }

        onSave(collectTags(), stopPositionCheck.checked)
    }

    if (stop) {
        form.querySelector(".new-stop-delete").onclick = () => onDelete()
    }

    return form
}

// ---------------------------------------------------------------------------------------
// The sidebar's stop panel. Each of these builds one part of it and hands back the
// element; nothing here opens anything. Whatever an action changes, the panel is drawn
// again from scratch by busStopsLayer.js, so none of these keeps state of its own.
// ---------------------------------------------------------------------------------------

// A short explanation above a form, set as text so nothing from OSM or NaPTAN is markup.
function note(text, className = "new-stop-naptan") {
    const element = document.createElement("div")
    element.className = className
    element.textContent = text
    return element
}

function keyValueTable(rows) {
    const table = document.createElement("table")
    table.className = "table table-sm naptan-tags-table mb-2"
    const tbody = table.createTBody()

    for (const [key, value] of rows) {
        const row = tbody.insertRow()
        const keyCell = row.insertCell()
        keyCell.className = "key"
        keyCell.textContent = key
        row.insertCell().textContent = value
    }

    return table
}

// Tags a stop lacks, to add on upload or take back again: NaPTAN's, or the ones every
// bus stop platform should carry.
export function buildTagFillForm({ title, text, tags, added, addLabel = "Add tags", onAdd, onRemove }) {
    const content = document.createElement("div")
    content.className = "new-stop-form"

    const heading = document.createElement("div")
    heading.className = "new-stop-title"
    heading.textContent = title
    content.append(heading)

    if (text) content.append(note(text))
    content.append(keyValueTable(Object.entries(tags)))

    const button = document.createElement("button")
    button.type = "button"
    button.className = `btn btn-sm w-full ${added ? "btn-outline-danger" : "btn-primary"}`
    button.textContent = added ? "Don't add these tags" : addLabel
    button.onclick = () => (added ? onRemove() : onAdd())
    content.append(button)

    return content
}

// Warns that NaPTAN lists a stop as a kind with no pole or sign, and offers the tags that
// say so. `type` is { code, label }, or null once the record it came from is unlinked.
export function buildPolelessNotice({ type, tags, added, onAdd, onRemove }) {
    const content = document.createElement("div")
    content.className = `alert ${added ? "alert-light" : "alert-warning"} text-sm py-2 px-2 mb-2`

    const list = Object.entries(tags)
        .map(([key, value]) => `${key}=${value}`)
        .join(" and ")

    const text = document.createElement("div")
    text.className = "mb-2"
    text.textContent = added
        ? `${list} will be added on upload.`
        : `NaPTAN lists this as ${type.label === "unmarked" ? "an" : "a"} ${type.label} stop (${type.code}), ` +
          `which rarely has a pole or sign on the ground. Unless you know it has one, consider adding ${list}.`

    const button = document.createElement("button")
    button.type = "button"
    button.className = `btn btn-sm w-full ${added ? "btn-outline-danger" : "btn-primary"}`
    button.textContent = added ? "Don't add these tags" : "Add these tags"
    button.onclick = () => (added ? onRemove() : onAdd())

    content.append(text, button)
    return content
}

// Every tag of a stop already in OSM, to change by hand. The fields most often wanted
// come first; the rest are behind "Show all tags". `original` is what the stop says in
// OSM, which edits are marked against, and `tags` what it will say with the edits queued
// so far. onSave is given every key either holds, an empty value taking the tag away.
// `required` are the tags the text box puts back when they are left out.
// `rename`, when given, is what else says the old name — the stop position on the road
// and the stop area the place is in — offered to follow the new one.
export function buildEditStopForm({ original, tags, edited, required = {}, rename = null, onSave, onRevert }) {
    const form = document.createElement("form")
    form.className = "new-stop-form edit-stop-form"
    form.innerHTML = `
        <div class="mb-1.5 flex justify-end tag-mode"></div>
        <div class="tag-rows">
            <table class="table table-sm table-bordered table-tags mb-1">
                <tbody></tbody>
            </table>
            <div class="flex justify-between mb-2">
                <button type="button" class="btn btn-link btn-sm p-0 edit-stop-toggle">Show all tags</button>
                <button type="button" class="btn btn-link btn-sm p-0 edit-stop-add">+ Add tag</button>
            </div>
        </div>
        <div class="tag-text" hidden></div>
        <div class="new-stop-nearby duplicate-note" hidden>A key is used twice. Remove or rename one of them.</div>
        <label class="new-stop-check rename-check" hidden>
            <input type="checkbox" name="rename" checked>
            <span></span>
        </label>
        <div class="flex gap-2">
            <button type="submit" class="btn btn-sm btn-primary flex-auto edit-stop-save">Save tags</button>
            <button type="button" class="btn btn-sm btn-outline-danger new-stop-revert" hidden>Undo edits</button>
        </div>`

    // what the stop will say as the form stands
    let working = {}
    const tableBody = form.querySelector("tbody")

    const editor = createTagEditor({
        tableBody,
        toggleButton: form.querySelector(".edit-stop-toggle"),
        addButton: form.querySelector(".edit-stop-add"),
        featuredKeys: FORM_KEYS,
        enumKeys: { shelter: YES_NO, bench: YES_NO },
        onChange: (tags) => {
            working = tags ?? {}
        },
    })

    // loaded as OSM has it, so the edits queued earlier show as edits
    editor.load(original)
    for (const key of new Set([...Object.keys(original), ...Object.keys(tags)])) {
        editor.setTag(key, tags[key] ?? "")
    }

    const revert = form.querySelector(".new-stop-revert")
    revert.hidden = !edited

    const tagText = createTagText({
        switcher: form.querySelector(".tag-mode"),
        rows: form.querySelector(".tag-rows"),
        text: form.querySelector(".tag-text"),
        mode: tagMode,
        getTags: () => working,
        setTags: (tags) => editor.setTags(tags),
        // one holding another value, such as highway=platform, is the mapper's to judge
        check: (tags) => restoreRequiredTags(tags, required),
        getClash: () => tableBody.querySelector(".tag-duplicate") && form.querySelector(".duplicate-note").textContent,
    })

    const renameCheck = form.elements.rename
    const renameLabel = renameCheck.nextElementSibling

    function refreshRename() {
        const follows = rename?.follows(working.name ?? "") ?? []

        form.querySelector(".rename-check").hidden = !follows.length
        if (!follows.length) return

        renameLabel.textContent = `Rename ${follows.join(" and ")} to match`
    }

    refreshRename()
    form.addEventListener("input", refreshRename)
    form.addEventListener("change", refreshRename)

    // Measured against what the stop says with the edits saved so far, not against OSM:
    // those are saved already. Text that is not tags yet stays saveable, as saving is
    // what points out the lines to fix.
    const saveButton = form.querySelector(".edit-stop-save")

    function refreshSave() {
        showSaveNeeded(saveButton, tagText.broken || !sameTags(working, tags))
    }

    refreshSave()
    form.addEventListener("input", refreshSave)
    form.addEventListener("change", refreshSave)
    // the rows' ✕ and + change the tags with a click rather than an input event
    form.addEventListener("click", () => queueMicrotask(refreshSave))

    form.onsubmit = (e) => {
        e.preventDefault()

        if (!tagText.commit()) return tagText.focus()

        // one of the two rows would be silently lost
        const duplicate = tableBody.querySelector(".tag-duplicate")
        form.querySelector(".duplicate-note").hidden = !duplicate
        if (duplicate) {
            duplicate.querySelector("input")?.focus()
            return
        }

        // a key the stop had and the table no longer does is one to take away
        const collected = {}
        for (const key of new Set([...Object.keys(original), ...Object.keys(tags), ...Object.keys(working)])) {
            collected[key] = working[key] ?? ""
        }

        onSave(collected, !form.querySelector(".rename-check").hidden && renameCheck.checked)
    }

    revert.onclick = () => onRevert()

    return form
}

// The NaPTAN record a stop is linked to, and the others nearby it could be linked to
// instead. `linked` is the record, `code` its ATCO code when the record itself is not to
// hand (still loading, or no longer in NaPTAN), and `candidates` the records within reach
// with their distance, closest first, or null while they load.
export function buildNaptanLink({ linked, code, byHand, candidates, onLink }) {
    const content = document.createElement("div")
    content.className = "naptan-link"

    const card = document.createElement("div")
    card.className = "naptan-link-card"

    if (linked) {
        const name = document.createElement("div")
        name.className = "naptan-link-name"
        name.textContent = [linked.name, linked.indicator].filter(Boolean).join(" · ")
        card.append(name)

        card.append(
            keyValueTable(
                [
                    ["ATCO code", linked.atcoCode],
                    ["NaPTAN code", linked.tags["naptan:NaptanCode"]],
                    ["Street", linked.tags["naptan:Street"]],
                    ["Buses head", linked.tags["naptan:Bearing"]],
                    ["Distance", linked.distance !== undefined ? `${Math.round(linked.distance)} m from the stop` : null],
                ].filter(([, value]) => value),
            ),
        )
    } else if (code) {
        card.append(note(candidates === null ? `Linked to ${code}. Loading its record…` : `Linked to ${code}, which NaPTAN no longer lists.`))
    } else {
        card.append(note("Not linked to a NaPTAN stop."))
    }

    if (byHand)
        card.append(
            note(
                "Linked by hand: the stop is compared with this record below. Its naptan:AtcoCode only changes if you take NaPTAN's.",
                "naptan-link-byhand",
            ),
        )
    content.append(card)

    if (candidates === null) return content

    const others = candidates.filter((record) => record.atcoCode !== linked?.atcoCode)
    if (!others.length) {
        content.append(note("No other NaPTAN stop is within 250 m.", "all-tags-empty"))
        return content
    }

    const label = document.createElement("label")
    label.className = "block text-sm"
    label.textContent = linked || code ? "Link to a different stop" : "Link to a NaPTAN stop"

    const select = document.createElement("select")
    select.className = "form-select form-select-sm mt-1"
    select.append(new Option("Choose a stop nearby…", ""))

    for (const record of others) {
        const text = `${[record.name, record.indicator].filter(Boolean).join(" · ")} — ${Math.round(record.distance)} m`
        select.append(new Option(text, record.atcoCode))
    }

    select.onchange = () => {
        const record = others.find((candidate) => candidate.atcoCode === select.value)
        if (record) onLink(record)
    }

    label.append(select)
    content.append(label)

    return content
}

// Offers the stop position for a stop already in OSM, to add it or take it back out.
export function buildStopPositionForm({ tags, added, distance, onAdd, onRemove }) {
    const content = document.createElement("div")
    content.className = "new-stop-form"

    const heading = document.createElement("div")
    heading.className = "new-stop-title"
    heading.textContent = added ? "Stop position to add" : "Add a stop position"
    content.append(heading)

    content.append(
        note(
            added
                ? "A new node on the road, created with the route and added to the relation."
                : `A new node goes on the route ${Math.round(distance)} m away, where the bus halts, ` +
                      "and joins the relation. Check the route runs the way the bus does here.",
        ),
    )
    content.append(renderTagSections([{ label: "New node on the road", tags: tags }]))

    const button = document.createElement("button")
    button.type = "button"
    button.className = `btn btn-sm w-full ${added ? "btn-outline-danger" : "btn-primary"}`
    button.textContent = added ? "Don't add it" : "Add stop position"
    button.onclick = () => (added ? onRemove() : onAdd())
    content.append(button)

    return content
}

// Where NaPTAN and the stop hold different values for the same tag, side by side, with
// the choice between them. Both sides are shown in full: NaPTAN is often right about a
// renamed stop and often wrong about one someone has surveyed, so neither is a default.
export function buildNaptanDifferencesForm({ rows, onDecide }) {
    const content = document.createElement("div")
    content.className = "new-stop-form"

    const left = rows.filter((row) => !row.decision).length
    const heading = document.createElement("div")
    heading.className = "new-stop-title"
    heading.textContent = left ? `NaPTAN disagrees (${left} to decide)` : "NaPTAN disagrees — all decided"
    content.append(heading)

    content.append(
        note(
            "Pick the value that is right for each tag. The route cannot be uploaded until every one " +
                "is decided; keeping the stop's value changes nothing in OSM.",
        ),
    )

    for (const row of rows) {
        const element = document.createElement("div")
        element.className = "naptan-diff"

        const key = document.createElement("div")
        key.className = "naptan-diff-key"
        key.textContent = row.tagKey
        element.append(key)

        for (const [side, value, label] of [
            ["osm", row.osmValue, "In OSM"],
            ["naptan", row.naptanValue, "In NaPTAN"],
        ]) {
            const button = document.createElement("button")
            button.type = "button"
            button.className = `btn btn-sm naptan-diff-choice ${
                row.decision === side ? "btn-primary" : "btn-outline-secondary"
            }`
            button.setAttribute("aria-pressed", row.decision === side ? "true" : "false")

            const sideHeading = document.createElement("div")
            sideHeading.className = "naptan-diff-side"
            sideHeading.textContent = label
            button.append(sideHeading)

            const shown = document.createElement("div")
            shown.className = "naptan-diff-value"
            shown.textContent = value
            button.append(shown)

            button.onclick = () => onDecide(row.tagKey, row.naptanValue, side)

            element.append(button)
        }

        content.append(element)
    }

    return content
}

// The stops of one place and the stop_area relation that would bring them together,
// either a new one or the one they are already partly in.
export function buildStopAreaForm({
    name,
    existing,
    members,
    missing,
    queued,
    onAdd,
    onRemove,
    several = null,
    uploaded = false,
}) {
    const content = document.createElement("div")
    content.className = "new-stop-form"

    const heading = document.createElement("div")
    heading.className = "new-stop-title"
    content.append(heading)

    // The stops of this place are spread over more than one stop area. Nothing here can
    // put that right - which of them should have the others' stops is a judgement about
    // the place, not about this route - so it is shown and left alone.
    if (several) {
        heading.textContent = "Already in more than one stop area"
        content.append(
            note(
                `These ${members.length} stops are spread over ${several.length} stop areas, so there is nothing ` +
                    "to add here. Merging them is a job for an editor that can see the whole place.",
            ),
        )
        content.append(
            keyValueTable(
                several.map((area) => {
                    const held = members.filter((member) => area.members.includes(member.key)).length
                    return [`relation/${area.id}`, `${area.name || "unnamed"} — holds ${held} of them`]
                }),
            ),
        )
        return content
    }

    // This session grouped these stops already, and the download has not caught up.
    if (uploaded) {
        heading.textContent = "Already grouped in this session"
        content.append(
            note(
                `A stop area for ${members.length === 1 ? "this stop" : "these stops"} was uploaded earlier in this ` +
                    "session. The map data comes from Overpass, which runs a few minutes behind OSM, so it is not in " +
                    "this download yet. Creating another would be a duplicate; reload the relation once Overpass has " +
                    "caught up to add anything still missing.",
            ),
        )
        return content
    }

    heading.textContent = existing ? "Complete the stop area" : "Create a stop area"

    const missingCount = missing.length
    content.append(
        note(
            existing
                ? `“${name}” is already a stop area. ${missingCount} of these ${
                      missingCount === 1 ? "stops is" : "stops are"
                  } not in it yet.`
                : `A new relation named “${name}” grouping these stops: both sides of the road, each ` +
                      "with the point on the road where the bus halts.",
        ),
    )

    content.append(
        keyValueTable(
            members.map((member) => {
                const label = member.name || member.key
                // an existing area already holds some of them, which are not added again
                return [member.role, missing.includes(member) ? label : `${label} — already in`]
            }),
        ),
    )

    const button = document.createElement("button")
    button.type = "button"
    button.className = `btn btn-sm w-full ${queued ? "btn-outline-danger" : "btn-primary"}`
    button.textContent = queued
        ? "Don't do this"
        : existing
          ? `Add ${missingCount} to the stop area`
          : "Create the stop area"
    button.onclick = () => (queued ? onRemove() : onAdd())
    content.append(button)

    return content
}

// One labelled table per element, built through the DOM so nothing is parsed as HTML.
export function renderTagSections(sections) {
    const content = document.createDocumentFragment()

    for (const { label, tags } of sections) {
        const heading = document.createElement("div")
        heading.className = "all-tags-heading"
        // set through the DOM, so nothing from OSM is ever parsed as HTML
        heading.textContent = label
        content.append(heading)

        const entries = Object.entries(tags)

        if (!entries.length) {
            const empty = document.createElement("div")
            empty.className = "all-tags-empty"
            empty.textContent = "No tags"
            content.append(empty)
            continue
        }

        const table = document.createElement("table")
        table.className = "table table-sm naptan-tags-table mb-2"
        const tbody = table.createTBody()

        for (const [key, value] of entries.sort(([a], [b]) => a.localeCompare(b))) {
            const row = tbody.insertRow()
            const keyCell = row.insertCell()
            keyCell.className = "key"
            keyCell.textContent = key
            row.insertCell().textContent = value
        }

        content.append(table)
    }

    return content
}
