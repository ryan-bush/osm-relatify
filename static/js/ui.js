// The few interactive pieces Bootstrap's script used to provide: dialogs, the navbar's
// collapsed links on narrow screens, and dropdown menus. Every page loads this.

// <button data-dialog-open="#some-dialog"> opens that <dialog> as a modal
document.addEventListener("click", (e) => {
    const opener = e.target.closest("[data-dialog-open]")
    if (!opener) return
    e.preventDefault()
    document.querySelector(opener.dataset.dialogOpen)?.showModal()
})

// a click on a modal's backdrop closes it; the dialog box itself fills the rest, so a click
// that lands on the <dialog> element directly is outside its content
document.addEventListener("click", (e) => {
    if (e.target instanceof HTMLDialogElement && e.target.open) e.target.close()
})

// <button data-collapse-toggle="#id"> shows and hides links that are collapsed below the
// lg breakpoint
document.addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-collapse-toggle]")
    if (!toggle) return
    const target = document.querySelector(toggle.dataset.collapseToggle)
    if (!target) return
    const open = target.classList.toggle("max-lg:hidden") === false
    toggle.setAttribute("aria-expanded", `${open}`)
})

// Dropdown menus are popovers (<button popovertarget="x"> and <ul id="x" class="dropdown-menu"
// popover>), so the browser opens and closes them, draws them above everything (the
// scrolling menu included) and closes them on a click elsewhere or Escape. All that is left
// is placing one by its button: under it, right edges aligned, or above it when the button
// is in the lower half of the window. Translating by the menu's own size needs no measuring
// of a menu that is not drawn yet.
document.addEventListener(
    "beforetoggle",
    (e) => {
        const menu = e.target
        if (e.newState !== "open" || !(menu instanceof HTMLElement) || !menu.matches(".dropdown-menu")) return
        const toggle = document.querySelector(`[popovertarget="${menu.id}"]`)
        if (!toggle) return

        const button = toggle.getBoundingClientRect()
        const above = button.top + button.height / 2 > window.innerHeight / 2
        menu.style.left = `${button.right}px`
        menu.style.top = `${above ? button.top - 2 : button.bottom + 2}px`
        menu.style.translate = `-100% ${above ? "-100%" : "0"}`
    },
    true,
)

// choosing an item closes its menu, as Bootstrap's did
document.addEventListener("click", (e) => {
    e.target.closest(".dropdown-menu[popover] .dropdown-item")?.closest(".dropdown-menu").hidePopover()
})

// a menu that is open while the page scrolls or resizes would drift from its button
const closeOpenDropdowns = () => {
    for (const menu of document.querySelectorAll(".dropdown-menu:popover-open")) menu.hidePopover()
}
window.addEventListener("resize", closeOpenDropdowns)
document.addEventListener("scroll", closeOpenDropdowns, true)
