// What the application does by itself, for the mapper to turn off. Kept in the browser, so
// it holds for every route edited there; settingsView.js is the dialog they are changed in.

export const DEFAULT_SETTINGS = Object.freeze({
    // the stop position is ticked in the form of a stop being placed
    newStopPosition: true,
    // a stop placed on the map is put in the stop area of its place, or in a new one
    newStopArea: true,
    // a route in no route master is put in the one that is plainly its line's
    joinRouteMaster: true,
})

const STORAGE_KEY = "settings"

// Only what the mapper changed is stored, so a default that changes later reaches everyone
// who never touched it.
const load = () => {
    try {
        const stored = JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY)) ?? {}
        return Object.fromEntries(
            Object.keys(DEFAULT_SETTINGS)
                .filter((key) => typeof stored[key] === "boolean")
                .map((key) => [key, stored[key]]),
        )
    } catch {
        // nothing readable there, or a browser that keeps nothing
        return {}
    }
}

let changed = load()

export const getSetting = (key) => changed[key] ?? DEFAULT_SETTINGS[key]

export function setSetting(key, value) {
    // read again, as another tab may have changed a different one
    changed = { ...changed, ...load() }

    if (value === DEFAULT_SETTINGS[key]) delete changed[key]
    else changed[key] = value

    try {
        globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(changed))
    } catch {
        // it still holds until the page is closed
    }
}

// for a change made in another tab
export const reloadSettings = () => {
    changed = load()
}
