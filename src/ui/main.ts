import "./styles.css"
import "./styles-features.css"
import { App } from "./app.js"

const root = document.getElementById("app")
if (root) {
  // The bridge registers its window message listener in the App constructor,
  // before start() sends ui/initialize.
  const app = new App(root)
  void app.start()
}
