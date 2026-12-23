// Swaps a tag table for a text box holding the same tags, one `key=value` to a line, so
// that tags can be pasted in. The table's editor stays the one place the tags are kept:
// what the text says is written to it as the text changes.

import { parseTagText, tagsToText } from "./tagEntries.js"

/**
 * @param switcher  empty element the Rows / Text buttons are drawn into
 * @param rows      the table and its buttons, hidden while the text is shown
 * @param text      empty element the text box and its messages are drawn into
 * @param mode      { text: boolean }, kept by the caller so the choice outlives a form
 * @param getTags   the tags as they stand
 * @param setTags   called with the tags the text says, required ones included
 * @param check     takes tags, gives { tags, restored, refused }: with the required ones put
 *                  back, and the keys taken out for not being settable here, if any
 * @param getClash  what stops the rows being read as tags, if anything does
 * @param onChange  called when the mode, or whether the text can be read, changes
 */
export function createTagText({
    switcher,
    rows,
    text,
    mode,
    getTags,
    setTags,
    check,
    getClash = () => null,
    onChange = () => {},
}) {
    switcher.innerHTML = `
        <div class="btn-group" role="group" aria-label="Show tags as">
            <button type="button" class="btn btn-sm btn-light">Rows</button>
            <button type="button" class="btn btn-sm btn-light">Text</button>
        </div>`
    text.innerHTML = `
        <textarea class="form-control form-control-sm tag-textarea" spellcheck="false"
            aria-label="Tags, one key=value to a line"></textarea>
        <div class="mt-1 mb-2 text-xs text-slate-500">One <code>key=value</code> to a line. Leave a tag out to remove it.</div>`

    const [rowsButton, textButton] = switcher.querySelectorAll("button")
    const textarea = text.querySelector("textarea")

    const makeMessage = () => {
        const element = document.createElement("div")
        element.className = "new-stop-nearby"
        element.hidden = true
        text.after(element)
        return element
    }
    const restoredNote = makeMessage()
    const errorNote = makeMessage()

    const showMessage = (element, message) => {
        element.textContent = message
        element.hidden = !message
    }

    let broken = false

    // Reads the text into the tags. Text with a line that is not a tag changes nothing
    // until it is fixed, and says which line it is.
    function read() {
        const { tags, errors } = parseTagText(textarea.value)
        broken = errors.length > 0
        showMessage(errorNote, errors.map((error) => `Line ${error.line} ${error.message}.`).join(" "))

        if (broken) {
            showMessage(restoredNote, "")
        } else {
            const checked = check(tags)
            const restored = tagsToText(checked.restored).split("\n").join(", ")
            const refused = (checked.refused ?? []).join(", ")
            showMessage(
                restoredNote,
                [restored && `Required tags put back: ${restored}.`, refused && `Cannot be set here: ${refused}.`]
                    .filter(Boolean)
                    .join(" "),
            )
            setTags(checked.tags)
        }

        onChange()
        return !broken
    }

    // Reads the text and shows it again with the required tags in it, in the order typed.
    function commit() {
        if (!mode.text) return true
        if (!read()) return false

        if (!restoredNote.hidden) textarea.value = tagsToText(check(parseTagText(textarea.value).tags).tags)
        return true
    }

    function show() {
        rows.hidden = mode.text
        text.hidden = !mode.text
        rowsButton.classList.toggle("active", !mode.text)
        textButton.classList.toggle("active", mode.text)
        rowsButton.setAttribute("aria-pressed", `${!mode.text}`)
        textButton.setAttribute("aria-pressed", `${mode.text}`)
    }

    // shows the tags as they stand, after something other than the text changed them
    function refresh() {
        textarea.value = tagsToText(getTags())
        broken = false
        showMessage(restoredNote, "")
        showMessage(errorNote, "")
        show()
    }

    rowsButton.onclick = () => {
        if (!mode.text) return
        // text that is not tags yet keeps the mapper in the text until it is
        if (!commit()) return textarea.focus()
        mode.text = false
        show()
        onChange()
    }

    textButton.onclick = () => {
        if (mode.text) return
        const clash = getClash()
        if (clash) return showMessage(errorNote, clash)
        mode.text = true
        refresh()
        onChange()
        textarea.focus()
    }

    textarea.addEventListener("input", read)
    // once the browser has put the pasted text in the box
    textarea.addEventListener("paste", () => setTimeout(commit))

    refresh()

    return {
        refresh,
        commit,
        focus: () => textarea.focus(),
        textarea,
        get broken() {
            return mode.text && broken
        },
    }
}
