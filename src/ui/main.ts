import "./styles/tokens.css"
import "./styles/layout.css"
import "./styles/chat.css"
import "./styles/settings.css"
import "./styles/components.css"
import { App } from "./app.js"

const root = document.getElementById("app")
if (root) {
  // The bridge registers its window message listener in the App constructor,
  // before start() sends ui/initialize.
  const app = new App(root)
  void app.start()
}
