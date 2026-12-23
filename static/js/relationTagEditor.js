// The tag editor for the route relation being edited. It owns the one instance the rest
// of the application reads its tags from; createTagEditor() itself knows nothing about
// routes, so anything else edited alongside can have an editor of its own.

import { createTagEditor } from "./tagEditor.js"
import { restoreRequiredTags } from "./tagEntries.js"
import { createTagText } from "./tagText.js"

// tags exactly as loaded from OSM - the baseline the edits are diffed against server-side
export let relationTagsOriginal = null
// working copy - what gets submitted and what the route calculation reads
export let relationTags = null

// always offered, in this order; an empty field means the tag is absent
const FEATURED_KEYS = [
    "name",
    "ref",
    "from",
    "via",
    "to",
    "network",
    "operator",
    "opening_hours",
    "colour",
    "roundtrip",
]
// interpreted server-side when loading the relation, so they are shown but not editable
const LOCKED_KEYS = new Set([
    "type",
    "route",
    "disused:route",
    "was:route",
    "public_transport:version",
])
// changing these changes the calculated route, not just the tags that get uploaded
const RECALC_KEYS = new Set(["roundtrip"])
// roundtrip is effectively an enum; a free-text field invites typos that change routing
const ENUM_KEYS = { roundtrip: ["", "yes", "no"] }

// set by menu.js - avoids importing the route module and closing an import cycle
let onRecalcNeeded = () => {}

export const setRecalcHandler = (handler) => {
    onRecalcNeeded = handler
}

// Every edit, not just the ones that change the calculated route: a ref typed here is
// what the route's siblings are found by, and nothing else would go looking again.
let onTagsChanged = () => {}

export const setTagsChangedHandler = (handler) => {
    onTagsChanged = handler
}

const editor = createTagEditor({
    tableBody: document.getElementById("edit-tags"),
    toggleButton: document.getElementById("edit-tags-toggle"),
    addButton: document.getElementById("edit-tags-add"),
    featuredKeys: FEATURED_KEYS,
    lockedKeys: LOCKED_KEYS,
    recalcKeys: RECALC_KEYS,
    enumKeys: ENUM_KEYS,
    wideElement: document.getElementById("menu"),
    onChange: (tags) => {
        relationTags = tags
        if (tags !== null) onTagsChanged(tags)
    },
    // read through a wrapper rather than passed by reference, so the handler menu.js
    // registers later is the one that gets called
    onRecalcNeeded: () => onRecalcNeeded(),
})

// The locked tags are the ones a route cannot do without, and are kept as they were loaded.
const checkRouteTags = (tags) => {
    const required = {}
    const allowed = { ...tags }
    const refused = []

    for (const key of LOCKED_KEYS) {
        if (relationTagsOriginal?.[key]) required[key] = relationTagsOriginal[key]
        // the upload refuses one the route did not have
        else if (key in allowed) {
            delete allowed[key]
            refused.push(key)
        }
    }

    return { ...restoreRequiredTags(allowed, required, true), refused }
}

const tagText = createTagText({
    switcher: document.getElementById("edit-tags-mode"),
    rows: document.getElementById("edit-tags-rows"),
    text: document.getElementById("edit-tags-text"),
    mode: { text: false },
    getTags: () => relationTags ?? {},
    setTags: (tags) => editor.setTags(tags),
    check: checkRouteTags,
    getClash: () =>
        document.querySelector("#edit-tags .tag-duplicate") && "A key is used twice. Remove or rename one of them.",
    onChange: () => {
        if (relationTags !== null) onTagsChanged(relationTags)
    },
})
// there is no Save here to do it on
tagText.textarea.addEventListener("change", () => tagText.commit())

// whether the text box holds something that is not tags, and so has not been taken in
export const relationTagTextBroken = () => tagText.broken

// puts the caret in the text box, if that is what is shown
export const focusRelationTagText = () => {
    if (document.getElementById("edit-tags-text").hidden) return false
    tagText.focus()
    return true
}

export const processRelationTags = (data) => {
    // A merge download is more map data for the relation already open, not a fresh answer
    // about the relation itself. What is in the table is the mapper's — typed or loaded —
    // and panning the map far enough to download more is not a reason to throw it away.
    //
    // A relation being created is where this showed: it exists nowhere but here, so every
    // download answers with the bare tags a new route starts from, and a name and ref
    // typed before panning were replaced by them.
    if (data.fetchMerge && relationTagsOriginal !== null) return

    editor.load(data.tags)
    relationTagsOriginal = editor.tagsOriginal
    tagText.refresh()
}

// Sets one of the route's tags from outside the table — the ref, when the mapper has
// corrected it on the route master being created for it instead.
export const setRelationTag = (key, value) => {
    const changed = editor.setTag(key, value)
    if (changed) tagText.refresh()
    return changed
}

export const unloadRelationTags = () => {
    editor.unload()
    relationTagsOriginal = null
    tagText.refresh()
}
