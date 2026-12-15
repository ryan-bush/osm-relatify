const messageModal = document.getElementById("message-modal")
const messageModalHeader = messageModal.querySelector(".modal-header")
const messageModalTitle = messageModal.querySelector(".modal-title")
const messageModalBody = messageModal.querySelector(".modal-body")

// written out in full so Tailwind finds the class names when it scans this file
const HEADER_COLORS = {
    danger: "bg-red-600",
    warning: "bg-amber-500",
    success: "bg-green-600",
    info: "bg-sky-600",
    primary: "bg-blue-600",
}

export const showMessage = (color, title, body) => {
    messageModalHeader.classList.remove(...Object.values(HEADER_COLORS))
    messageModalHeader.classList.add(HEADER_COLORS[color] ?? HEADER_COLORS.primary)
    messageModalTitle.innerHTML = title
    messageModalBody.innerHTML = body
    if (!messageModal.open) messageModal.showModal()
}

window.showMessage = showMessage
