import { icon } from "../dom.js"

export interface ConfirmOptions {
  title: string
  message: string
  detail?: string
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}

let activeConfirm: HTMLDialogElement | null = null

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  if (activeConfirm) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const dialog = document.createElement("dialog")
    dialog.className = "confirm-dialog"
    dialog.setAttribute("aria-labelledby", "confirm-title")
    dialog.setAttribute("aria-describedby", "confirm-description")

    const body = document.createElement("div")
    body.className = "confirm-body"
    const mark = document.createElement("div")
    mark.className = options.danger ? "confirm-mark is-danger" : "confirm-mark"
    mark.appendChild(icon(options.danger ? "alert" : "shield", 18))

    const title = document.createElement("h2")
    title.id = "confirm-title"
    title.textContent = options.title
    const message = document.createElement("p")
    message.id = "confirm-description"
    message.textContent = options.message
    body.append(mark, title, message)

    if (options.detail) {
      const detail = document.createElement("pre")
      detail.className = "confirm-detail"
      detail.textContent = options.detail
      body.appendChild(detail)
    }

    const actions = document.createElement("div")
    actions.className = "confirm-actions"
    const cancel = document.createElement("button")
    cancel.type = "button"
    cancel.className = "btn btn-quiet"
    cancel.textContent = options.cancelLabel ?? "取消"
    cancel.addEventListener("click", () => dialog.close("cancel"))
    const confirm = document.createElement("button")
    confirm.type = "button"
    confirm.className = options.danger ? "btn btn-danger" : "btn btn-primary"
    confirm.textContent = options.confirmLabel
    confirm.addEventListener("click", () => dialog.close("confirm"))
    actions.append(cancel, confirm)
    body.appendChild(actions)

    dialog.appendChild(body)
    document.body.appendChild(dialog)
    activeConfirm = dialog
    dialog.addEventListener(
      "close",
      () => {
        const accepted = dialog.returnValue === "confirm"
        activeConfirm = null
        dialog.remove()
        resolve(accepted)
      },
      { once: true },
    )
    dialog.showModal()
    // 危险确认默认聚焦“取消”，避免回车误触发不可逆操作；非危险仍聚焦确认。
    window.setTimeout(() => (options.danger ? cancel : confirm).focus(), 0)
  })
}
