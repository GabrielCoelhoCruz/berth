import { Renderer } from "@effect/ui"
import { OpenTuiHost } from "@effect/ui-opentui"
import * as OT from "@opentui/core"
import { Deferred, Effect, Exit, Layer } from "effect"
import { TerminalOpener } from "#core/Opener"
import { Sandboxes } from "#core/Sandboxes"
import { commandLayers, SshRunnerOpenTui } from "./layers.ts"
import { PanelNoDeps } from "./Panel.ts"

// Owns the renderer, so `ssh` can take the terminal and give it back (spike R2).
export const runPanel = Effect.gen(function*() {
  const sandboxes = yield* Sandboxes
  const opener = yield* TerminalOpener
  const done = yield* Deferred.make<void>()
  const renderer = yield* Effect.acquireRelease(
    Effect.promise(() =>
      OT.createCliRenderer({
        exitOnCtrlC: true,
        onDestroy: () => Deferred.doneUnsafe(done, Exit.void)
      })
    ),
    (r) =>
      Effect.promise(async () => {
        if (!r.isDestroyed) r.destroy()
        await r.closed
      })
  )
  const layers = Layer.mergeAll(
    OpenTuiHost.layerFromRenderer(renderer),
    commandLayers.pipe(Layer.provide(Layer.mergeAll(
      Layer.succeed(Sandboxes)(sandboxes),
      Layer.succeed(TerminalOpener)(opener),
      SshRunnerOpenTui(renderer)
    )))
  )
  // Build the Layers in this Scope: `Effect.provide` would close them as soon as
  // `mount` returns, and that interrupts every fetch the panel starts.
  const context = yield* Layer.build(layers)
  yield* Renderer.mount(PanelNoDeps, {}, renderer.root).pipe(Effect.provideContext(context))
  yield* Deferred.await(done)
}).pipe(Effect.scoped)
