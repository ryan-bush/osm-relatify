// The tag editor's rows, as data. An entry is one row of the table: a key, a value, and
// nothing about how it is drawn, which is what makes this part testable on its own.

// Featured keys are always offered, in the order given, whether or not the relation has
// them; an empty value means the tag is absent. Everything else follows, sorted.
export function buildEntries(tags, featuredKeys) {
    const result = featuredKeys.map((key) => ({ key, value: tags[key] ?? "" }))

    for (const key of Object.keys(tags).sort()) {
        if (!featuredKeys.includes(key)) result.push({ key, value: tags[key] })
    }

    return result
}

// What the rows amount to: the tags that get submitted and that the route calculation
// reads. An emptied-out value is how the editor says "delete this tag", so it drops out.
export function tagsFromEntries(entries) {
    const result = {}

    for (const { key, value } of entries) {
        const trimmedKey = key.trim()
        const trimmedValue = value.trim()
        if (trimmedKey && trimmedValue) result[trimmedKey] = trimmedValue
    }

    return result
}

export const isModified = (entry, original) => {
    const key = entry.key.trim()
    if (!key) return entry.value.trim() !== ""
    return (original[key] ?? "") !== entry.value.trim()
}

// a key typed into two rows at once would silently lose one of them
export function isDuplicate(entry, entries) {
    const key = entry.key.trim()
    if (!key) return false
    return entries.filter((other) => other.key.trim() === key).length > 1
}

export const visibleEntries = (entries, featuredKeys, showAll) =>
    entries.filter((entry) => showAll || featuredKeys.includes(entry.key))

// Tags as a block of text, one `key=value` to a line, in the order given: what the paste
// view of a tag table shows, and what can be copied out of one editor into another.
export const tagsToText = (tags) =>
    Object.entries(tags)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n")

// The tags a block of text says, read as tagsToText() writes them. Blank lines are
// skipped; a line with no "=" or no key, or a key given twice, is an error rather than
// something to guess at, and comes back with its line number for the mapper to fix.
export function parseTagText(text) {
    const tags = {}
    const errors = []

    text.split(/\r?\n/).forEach((line, index) => {
        if (!line.trim()) return

        const at = line.indexOf("=")
        const key = at < 0 ? "" : line.slice(0, at).trim()
        const value = at < 0 ? "" : line.slice(at + 1).trim()

        if (at < 0) errors.push({ line: index + 1, message: "has no “=” between the key and the value" })
        else if (!key) errors.push({ line: index + 1, message: "has no key" })
        else if (key in tags) errors.push({ line: index + 1, message: `gives ${key} a second time` })
        else tags[key] = value
    })

    return { tags, errors }
}

// Puts back the required tags that `tags` lacks. One given another value keeps it, unless
// `forced`, for tags that cannot be changed here. `restored` is what was put back.
export function restoreRequiredTags(tags, required, forced = false) {
    const restored = {}

    for (const [key, value] of Object.entries(required)) {
        const given = (tags[key] ?? "").trim()
        if (given === value || (given && !forced)) continue
        restored[key] = value
    }

    return { tags: { ...tags, ...restored }, restored }
}

// Holds the locked keys to the values in `expected`. One it has no value for cannot be set
// here, as the upload would refuse it, and is taken out; `refused` lists those.
export function checkLockedTags(tags, lockedKeys, expected) {
    const required = {}
    const allowed = { ...tags }
    const refused = []

    for (const key of lockedKeys) {
        if (expected[key]) required[key] = expected[key]
        else if (key in allowed) {
            delete allowed[key]
            refused.push(key)
        }
    }

    return { ...restoreRequiredTags(allowed, required, true), refused }
}
