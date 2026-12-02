import { OpenTuiTest } from "@effect/ui-opentui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { makeFakeProvider } from "#core/FakeProvider"
import { Apps, makeApps } from "#core/Opener"
import { Providers, Sandboxes } from "#core/Sandboxes"
import { SshConfig } from "#core/SshConfig"
import type { Machine } from "#domain/Machine"
import { commandLayers, SshRunner } from "./layers.ts"
import { PanelNoDeps } from "./Panel.ts"

const machine = (id: string, name: string, status: Machine["status"]): Machine => ({
  ref: { provider: "fake", id },
  name,
  status,
  providerState: status,
  createdAt: null,
  size: "4 vCPU / 8 GB"
})

const layers = (opened: Array<string>) =>
  Effect.gen(function*() {
    const fake = yield* makeFakeProvider([machine("fk_a", "api-refactor", "running"), machine("fk_b", "old-experiment", "stopped")], {
      transition: "10 millis"
    })
    const sandboxes = Sandboxes.layer({ pollEvery: "5 millis", waitAtMost: "2 seconds" }).pipe(
      Layer.provide(Layer.mergeAll(
        Providers.layerFrom([fake]),
        Layer.succeed(SshConfig)({
          publicKey: () => Effect.succeed("ssh-ed25519 PUB"),
          write: (ref) => Effect.succeed({ alias: `berth-fake-${ref.id}`, configFile: `/tmp/${ref.id}.conf` })
        })
      ))
    )
    const runner = Layer.succeed(SshRunner)({ run: (_ref, target) => Effect.sync(() => (opened.push(target.alias), 0)) })
    const opener = Layer.succeed(Apps)(makeApps({
      apps: [{
        id: "ghostty",
        label: "Ghostty",
        installed: () => true,
        check: () => Effect.void,
        open: (_ref, target) => Effect.sync(() => (opened.push(`ghostty ${target.alias}`), null))
      }],
      preferred: undefined,
      problems: []
    }))
    return commandLayers.pipe(Layer.provide(Layer.mergeAll(sandboxes, runner, opener)))
  })

// OpenTUI refuses a capture with OutputBusy while it is writing a frame (seen
// under load, also before berth 0.1); that poll then sees no frame and tries again.
const capture = (app: { readonly captureFrame: () => string }): string => {
  try {
    return app.captureFrame()
  } catch (error) {
    if (String(error).includes("OutputBusy")) return ""
    throw error
  }
}

const waitForFrame = (app: { readonly captureFrame: () => string }, text: string) =>
  Effect.gen(function*() {
    for (let i = 0; i < 100; i++) {
      const frame = capture(app)
      if (frame.includes(text)) return frame
      yield* Effect.sleep("20 millis")
    }
    return assert.fail(`frame never showed ${JSON.stringify(text)}:\n${capture(app)}`)
  })

describe("Panel in a real terminal frame", () => {
  it.live("lists machines, wakes the stopped one and opens ssh", () =>
    Effect.gen(function*() {
      const opened: Array<string> = []
      const layer = yield* layers(opened)
      const app = yield* OpenTuiTest.mount(PanelNoDeps.pipe(), {}, { width: 100, height: 20 }).pipe(Effect.provide(layer))
      const first = yield* waitForFrame(app, "old-experiment")
      assert.include(first, "api-refactor")
      assert.include(first, "2 machines · 1 on")

      yield* app.pressKey("j")
      yield* app.pressKey("w")
      yield* waitForFrame(app, "old-experiment is running")

      yield* app.pressEnter
      yield* waitForFrame(app, "ssh to old-experiment ended (exit 0)")
      assert.deepStrictEqual(opened, ["berth-fake-fk_b"])

      yield* app.pressKey("k")
      yield* app.pressKey("g")
      yield* waitForFrame(app, "opened api-refactor in Ghostty")
      assert.deepStrictEqual(opened, ["berth-fake-fk_b", "ghostty berth-fake-fk_a"])
      assert.include(yield* waitForFrame(app, "g Ghostty  a app"), "g Ghostty  a app")
    }).pipe(Effect.scoped))
})
