// The Settings dialog, opened from the navbar. A change is saved as it is made.
import { getSetting, reloadSettings, setSetting } from "./settings.js"

const inputs = document.querySelectorAll("#settings-modal [data-setting]")

const render = () => {
    for (const input of inputs) input.checked = getSetting(input.dataset.setting)
}

for (const input of inputs) input.addEventListener("change", () => setSetting(input.dataset.setting, input.checked))

window.addEventListener("storage", () => {
    reloadSettings()
    render()
})

render()
