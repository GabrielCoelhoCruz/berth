// The browser entry: mount the panel with the layers that call `berth web`.
import { Component } from "@effect/ui"
import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { webCommandLayers } from "./client.ts"
import { WebPanelNoDeps } from "./Panel.ts"
import { tokenFromHash } from "./protocol.ts"

const app = document.getElementById("app")!
const token = tokenFromHash(location.hash)

if (token === null) {
  app.textContent = "This page needs the URL that `berth web` printed (it ends with #t=…)."
} else {
  const WebPanel = WebPanelNoDeps.pipe(
    Component.provide(webCommandLayers({ token, baseUrl: location.origin }).pipe(Layer.provide(FetchHttpClient.layer)))
  )
  Layer.launch(BrowserHost.mount(WebPanel, {}, app)).pipe(Effect.runFork)
}
