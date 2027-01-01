// The "Bus stop" section of the sidebar: everything about the stop last right-clicked on
// the map. busStopsLayer.js works out what to show and draws it again after every change;
// this only lays it out, and remembers which parts the mapper collapsed.

const sidebar = document.getElementById("menu")
const section = document.getElementById("section-stop")
const panel = document.getElementById("stop-panel")
const emptyNote = panel.querySelector(".stop-panel-empty")

// part id -> open, kept from one stop to the next
const openParts = new Map([["grouping", false]])

let shownKey = null

export const shownStopKey = () => shownKey

export function clearStopPanel() {
    shownKey = null
    panel.replaceChildren(emptyNote)
}

// `key` names the stop, so a redraw of the same one keeps the sidebar where it was.
// `parts` are the collapsible blocks, each { id, title, badge, content }; `actions` the
// buttons along the bottom, each { label, title, onClick, primary, pressed }.
export function showStopPanel({ key, title, meta, onClose, notice = null, parts, actions }) {
    const newStop = key !== shownKey
    shownKey = key
    const scroll = sidebar.scrollTop

    const header = document.createElement("div")
    header.className = "stop-panel-header"

    const heading = document.createElement("div")
    heading.className = "min-w-0"

    const name = document.createElement("div")
    name.className = "stop-panel-name"
    // set as text, as stop names come from OSM
    name.textContent = title
    heading.append(name)

    const metaLine = document.createElement("div")
    metaLine.className = "stop-panel-meta"
    metaLine.textContent = meta
    heading.append(metaLine)

    const close = document.createElement("button")
    close.type = "button"
    close.className = "btn-close size-7 shrink-0 text-xl"
    close.title = "Stop showing this stop"
    close.setAttribute("aria-label", "Stop showing this stop")
    close.textContent = "×"
    close.onclick = onClose

    header.append(heading, close)

    const children = [header]
    // above the parts, as any of those can be folded away
    if (notice) children.push(notice)

    for (const part of parts) {
        const details = document.createElement("details")
        details.className = "subsection"
        details.open = openParts.get(part.id) ?? true
        details.ontoggle = () => openParts.set(part.id, details.open)

        const summary = document.createElement("summary")
        const label = document.createElement("span")
        label.textContent = part.title
        summary.append(label)

        if (part.badge) {
            const badge = document.createElement("span")
            badge.className = `badge ml-auto mr-2 ${part.badge.warning ? "badge-warning" : "badge-muted"}`
            badge.textContent = part.badge.text
            summary.append(badge)
        }

        details.append(summary, part.content)
        children.push(details)
    }

    if (actions.length) {
        const row = document.createElement("div")
        row.className = "stop-panel-actions"

        for (const action of actions) {
            const button = document.createElement("button")
            button.type = "button"
            button.className = `btn btn-sm ${action.primary ? "btn-primary" : action.pressed ? "btn-info" : "btn-light"}`
            button.textContent = action.label
            if (action.title) button.title = action.title
            if (action.pressed !== undefined) button.setAttribute("aria-pressed", `${action.pressed}`)
            button.onclick = action.onClick
            row.append(button)
        }

        children.push(row)
    }

    panel.replaceChildren(...children)

    if (newStop) {
        section.open = true
        section.scrollIntoView({ block: "start" })
    } else {
        sidebar.scrollTop = scroll
    }
}
