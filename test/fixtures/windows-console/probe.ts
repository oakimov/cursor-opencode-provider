/** Windows only. Prints `window` when this process has a console window, `none` otherwise. */
import { hasConsoleWindow } from "./console-window.js"

process.stdout.write(hasConsoleWindow() ? "window" : "none")
