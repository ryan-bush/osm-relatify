// An editable table of a relation's tags. One relation, one editor: the route being
// edited has one, and so does anything else whose tags are edited alongside it, which is
// why this is a factory over the elements it draws into rather than a single instance.

import {
    buildEntries,
    isDuplicate,
    isModified,
    tagsFromEntries,
    visibleEntries,
} from "./tagEntries.js"

/**
 * @param tableBody      the <tbody> the rows are drawn into
 * @param toggleButton   reveals the tags that are not featured
 * @param addButton      appends an empty row
 * @param featuredKeys   always offered, in this order; an empty field means absent
 * @param lockedKeys     shown but not editable, being interpreted server-side
 * @param recalcKeys     changing one of these changes the calculated route, not just the
 *                       tags that get uploaded
 * @param enumKeys       keys whose value is a fixed set, drawn as a select rather than a
 *                       free-text field that invites typos
 * @param wideElement    gets the menu-wide class while every tag is shown, the full list
 *                       needing room for an editable key and value on every row
 * @param onChange       called with the working copy whenever it changes
 * @param onRecalcNeeded called when a recalc key changes
 */
export function createTagEditor({
    tableBody,
    toggleButton,
    addButton,
    featuredKeys = [],
    lockedKeys = new Set(),
    recalcKeys = new Set(),
    enumKeys = {},
    wideElement = null,
    onChange = () => {},
    onRecalcNeeded = () => {},
}) {
    // tags exactly as loaded from OSM - the baseline the edits are diffed against server-side
    let tagsOriginal = null
    // ordered source of truth for the editor; the working copy is derived from it
    let entries = []
    let showAll = false
    // rendered rows paired with the entry each one edits
    let rows = []

    const isFeatured = (key) => featuredKeys.includes(key)

    const syncWorkingCopy = () => onChange(tagsFromEntries(entries))

    const markRow = (tr, entry) => {
        tr.classList.toggle("tag-modified", isModified(entry, tagsOriginal))
        tr.classList.toggle("tag-duplicate", isDuplicate(entry, entries))
    }

    const markAllRows = () => {
        for (const { tr, entry } of rows) markRow(tr, entry)
    }

    // A square beside the colour tag showing the colour it names. OSM allows a list, so
    // it shows the first; a value no browser can draw leaves the square empty.
    const paintSwatch = (swatch, entry) => {
        const isColour = entry.key.trim() === "colour"
        const colour = entry.value.split(";")[0].trim()
        const valid = colour !== "" && CSS.supports("color", colour)

        swatch.hidden = !isColour
        swatch.classList.toggle("colour-swatch-empty", !valid)
        swatch.style.backgroundColor = valid ? colour : ""
        swatch.title = valid ? colour : "Not a colour"
    }

    const makeValueInput = (entry) => {
        const options = enumKeys[entry.key]

        if (options) {
            const select = document.createElement("select")
            select.className = "form-select form-select-sm"

            // never silently drop a value we do not recognize
            const shown = options.includes(entry.value)
                ? options
                : [...options, entry.value]

            for (const option of shown) {
                const el = document.createElement("option")
                el.value = option
                el.textContent = option || "—"
                select.appendChild(el)
            }

            select.value = entry.value
            return select
        }

        const input = document.createElement("input")
        input.type = "text"
        input.className = "form-control form-control-sm"
        input.value = entry.value
        input.maxLength = 255
        return input
    }

    const makeRow = (entry) => {
        const tr = document.createElement("tr")
        const locked = lockedKeys.has(entry.key)

        const keyCell = document.createElement("td")
        keyCell.className = "key"

        if (isFeatured(entry.key) || locked) {
            keyCell.textContent = entry.key
        } else {
            const keyInput = document.createElement("input")
            keyInput.type = "text"
            keyInput.className = "form-control form-control-sm"
            keyInput.value = entry.key
            keyInput.maxLength = 255
            keyInput.placeholder = "key"
            // as wide as the key, where field-sizing in the stylesheet is not supported
            keyInput.size = Math.max(keyInput.value.length, 4)
            keyInput.oninput = () => {
                entry.key = keyInput.value
                keyInput.size = Math.max(keyInput.value.length, 4)
                syncWorkingCopy()
                paintSwatch(tr.querySelector(".colour-swatch"), entry)
                // a renamed key can collide with another row, so refresh every marker
                markAllRows()
            }
            keyCell.appendChild(keyInput)
        }

        const valueCell = document.createElement("td")
        valueCell.className = "value"

        const swatch = document.createElement("span")
        swatch.className = "colour-swatch"
        paintSwatch(swatch, entry)

        const valueInput = makeValueInput(entry)
        valueInput.disabled = locked
        valueInput.oninput = () => {
            entry.value = valueInput.value
            syncWorkingCopy()
            markRow(tr, entry)
            paintSwatch(swatch, entry)
            if (recalcKeys.has(entry.key)) onRecalcNeeded()
        }

        const valueField = document.createElement("div")
        valueField.className = "value-field"
        valueField.append(swatch, valueInput)
        valueCell.appendChild(valueField)

        tr.append(keyCell, valueCell)

        if (!isFeatured(entry.key) && !locked) {
            const removeCell = document.createElement("td")
            removeCell.className = "remove"

            const removeBtn = document.createElement("button")
            removeBtn.type = "button"
            removeBtn.className = "btn btn-link btn-sm p-0"
            removeBtn.textContent = "✕"
            removeBtn.title = `Remove ${entry.key}`
            removeBtn.onclick = () => {
                entries.splice(entries.indexOf(entry), 1)
                syncWorkingCopy()
                render()
                if (recalcKeys.has(entry.key)) onRecalcNeeded()
            }

            removeCell.appendChild(removeBtn)
            tr.appendChild(removeCell)
        }

        if (locked) tr.classList.add("tag-locked")
        markRow(tr, entry)

        return tr
    }

    const render = () => {
        const shown = visibleEntries(entries, featuredKeys, showAll)

        const hiddenCount = entries.length - shown.length

        rows = shown.map((entry) => ({ tr: makeRow(entry), entry }))
        tableBody.replaceChildren(...rows.map(({ tr }) => tr))
        toggleButton.textContent = showAll
            ? "Show fewer tags"
            : `Show all tags (${hiddenCount})`
        // nothing to reveal, but stay available while expanded so the view can be collapsed again
        toggleButton.hidden = !showAll && hiddenCount === 0
        wideElement?.classList.toggle("menu-wide", showAll)
    }

    toggleButton.onclick = () => {
        showAll = !showAll
        render()
    }

    addButton.onclick = () => {
        // a new row has no key yet, so it is only reachable in the full view
        showAll = true
        entries.push({ key: "", value: "" })
        render()

        tableBody.lastElementChild?.querySelector("input")?.focus()
    }

    return {
        load(tags) {
            tagsOriginal = { ...tags }
            entries = buildEntries(tags, featuredKeys)
            showAll = false

            syncWorkingCopy()
            render()
        },

        /**
         * Sets one tag from outside the table, as an edit made here would.
         *
         * `load` is not the way to do this: it would take the new tags for the ones the
         * relation was loaded with, and the baseline the edits are diffed against server
         * side would go with them.
         *
         * Returns whether anything changed.
         */
        setTag(key, value) {
            if (tagsOriginal === null) return false

            const entry = entries.find(
                (candidate) => candidate.key.trim() === key,
            )

            if (entry === undefined) {
                entries.push({ key, value })
                syncWorkingCopy()
                render()
                return true
            }

            if (entry.value === value) return false
            entry.value = value
            syncWorkingCopy()

            const row = rows.find((candidate) => candidate.entry === entry)

            if (row === undefined) {
                // not on screen: there is no field to keep in step, and the row may need
                // to appear at all
                render()
            } else {
                // Written where it stands rather than rebuilt. A table redrawn under a
                // field being typed in replaces that field, and the caret goes with it —
                // which is a tag that can only be given one character at a time.
                const input = row.tr.querySelector("input, select")
                if (input) input.value = value
                markRow(row.tr, entry)
                paintSwatch(row.tr.querySelector(".colour-swatch"), entry)
            }

            return true
        },

        // Replaces every tag, as edits made here would: one left out is taken away, and
        // the baseline stays what the relation was loaded with.
        setTags(tags) {
            if (tagsOriginal === null) return

            const before = tagsFromEntries(entries)
            entries = buildEntries(tags, featuredKeys)
            syncWorkingCopy()
            render()

            const after = tagsFromEntries(entries)
            if ([...recalcKeys].some((key) => before[key] !== after[key])) onRecalcNeeded()
        },

        unload() {
            tagsOriginal = null
            entries = []
            showAll = false

            onChange(null)
            tableBody.replaceChildren()
            // render() is not reached from here, so the widened menu is put back by hand
            wideElement?.classList.remove("menu-wide")
        },

        get tagsOriginal() {
            return tagsOriginal
        },
    }
}
