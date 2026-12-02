import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Query } from "effect/ui"
import { ActionNotAllowed, OpenFailed, SshSetupFailed } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { Apps, makeApps } from "#core/Opener"
import { Sandboxes } from "#core/Sandboxes"
import { ChangeMachineState, LaunchMachine, ListApps, ListMachines, OpenMachine, PanelMessage } from "#panel/Panel"
import { commandLayers, SshRunner } from "./layers.ts"

const on: Machine = {
  ref: { provider: "boat", id: "bx_on" },
  name: "on",
  status: "running",
  providerState: "idle",
  createdAt: null,
  size: null
}

const fakeSandboxes = (overrides: Partial<Sandboxes["Service"]> = {}) =>
  Layer.succeed(Sandboxes)({
    listAll: Effect.succeed({ machines: [on], failures: [] }),
    act: () => Effect.succeed(on),
    prepareSsh: () => Effect.succeed({ alias: "berth-boat-bx_on", configFile: "/tmp/berth-boat-bx_on.conf" }),
    ...overrides
  })

const recordingRunner = (exitCode: number) => {
  const runs: Array<string> = []
  const layer = Layer.succeed(SshRunner)({
    run: (_ref, target) => Effect.sync(() => (runs.push(`${target.configFile} ${target.alias}`), exitCode))
  })
  return { runs, layer }
}

// One installed app, Ghostty, that records what it opens.
const recordingOpener = (fail?: string, checkFail?: string) => {
  const opens: Array<string> = []
  const layer = Layer.succeed(Apps)(makeApps({
    apps: [{
      id: "ghostty",
      label: "Ghostty",
      installed: () => true,
      check: (ref) =>
        checkFail === undefined ? Effect.void : Effect.fail(new OpenFailed({ ref, app: "Ghostty", detail: checkFail })),
      open: (ref, target) =>
        fail === undefined
          ? Effect.sync(() => (opens.push(`${target.configFile} ${target.alias}`), null))
          : Effect.fail(new OpenFailed({ ref, app: "Ghostty", detail: fail }))
    }],
    preferred: undefined,
    problems: []
  }))
  return { opens, layer }
}

const build = (
  sandboxes: Layer.Layer<Sandboxes>,
  runner: Layer.Layer<SshRunner>,
  opener: Layer.Layer<Apps> = recordingOpener().layer
) => commandLayers.pipe(Layer.provide(Layer.mergeAll(sandboxes, runner, opener)))

describe("ChangeMachineState layer", () => {
  it.effect("reports success as SucceededChangeMachineState", () =>
    Effect.gen(function*() {
      const message = yield* ChangeMachineState.make({ provider: "boat", id: "bx_on", action: "stop" }).effect
      assert.deepStrictEqual(message, PanelMessage.SucceededChangeMachineState({ ref: { provider: "boat", id: "bx_on" }, action: "stop" }))
    }).pipe(Effect.provide(build(fakeSandboxes(), recordingRunner(0).layer))))

  it.effect("turns a typed failure into FailedChangeMachineState with a readable line", () =>
    Effect.gen(function*() {
      const message = yield* ChangeMachineState.make({ provider: "boat", id: "bx_on", action: "resume" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedChangeMachineState({
        ref: { provider: "boat", id: "bx_on" },
        action: "resume",
        message: "bx_on: cannot resume (sandbox_stopping)"
      }))
    }).pipe(Effect.provide(build(
      fakeSandboxes({ act: (ref, action) => Effect.fail(new ActionNotAllowed({ ref, action, detail: "sandbox_stopping" })) }),
      recordingRunner(0).layer
    ))))
})

describe("OpenMachine layer", () => {
  it.effect("prepares ssh, runs it and reports the exit code", () => {
    const runner = recordingRunner(130)
    return Effect.gen(function*() {
      const message = yield* OpenMachine.make({ provider: "boat", id: "bx_on" }).effect
      assert.deepStrictEqual(message, PanelMessage.SucceededOpenMachine({ ref: { provider: "boat", id: "bx_on" }, exitCode: 130 }))
      assert.deepStrictEqual(runner.runs, ["/tmp/berth-boat-bx_on.conf berth-boat-bx_on"])
    }).pipe(Effect.provide(build(fakeSandboxes(), runner.layer)))
  })

  it.effect("does not run ssh when the setup fails", () => {
    const runner = recordingRunner(0)
    return Effect.gen(function*() {
      const message = yield* OpenMachine.make({ provider: "boat", id: "bx_on" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedOpenMachine({
        ref: { provider: "boat", id: "bx_on" },
        message: "bx_on: ssh setup failed (machine_not_running)"
      }))
      assert.deepStrictEqual(runner.runs, [])
    }).pipe(Effect.provide(build(
      fakeSandboxes({ prepareSsh: (ref) => Effect.fail(new SshSetupFailed({ ref, detail: "machine_not_running" })) }),
      runner.layer
    )))
  })
})

describe("ListMachines layer", () => {
  it.effect("returns the snapshot of every provider", () =>
    Effect.gen(function*() {
      const snapshot = yield* ListMachines.use((fetch) => fetch({})).pipe(Effect.provide(Query.layer()))
      assert.deepStrictEqual(snapshot.machines.map((m) => m.ref.id), ["bx_on"])
    }).pipe(Effect.provide(build(fakeSandboxes(), recordingRunner(0).layer))))
})

describe("LaunchMachine layer", () => {
  it.effect("prepares ssh and opens it in a new window", () => {
    const opener = recordingOpener()
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ provider: "boat", id: "bx_on", app: "ghostty" }).effect
      assert.deepStrictEqual(message, PanelMessage.SucceededLaunchMachine({ ref: { provider: "boat", id: "bx_on" }, app: "Ghostty", next: null }))
      assert.deepStrictEqual(opener.opens, ["/tmp/berth-boat-bx_on.conf berth-boat-bx_on"])
    }).pipe(Effect.provide(build(fakeSandboxes(), recordingRunner(0).layer, opener.layer)))
  })

  it.effect("opens no window when the setup fails", () => {
    const opener = recordingOpener()
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ provider: "boat", id: "bx_on", app: "ghostty" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedLaunchMachine({
        ref: { provider: "boat", id: "bx_on" },
        message: "bx_on: ssh setup failed (machine_not_running)"
      }))
      assert.deepStrictEqual(opener.opens, [])
    }).pipe(Effect.provide(build(
      fakeSandboxes({ prepareSsh: (ref) => Effect.fail(new SshSetupFailed({ ref, detail: "machine_not_running" })) }),
      recordingRunner(0).layer,
      opener.layer
    )))
  })

  it.effect("turns an opener failure into a readable line", () =>
    Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ provider: "boat", id: "bx_on", app: "ghostty" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedLaunchMachine({
        ref: { provider: "boat", id: "bx_on" },
        message: "bx_on: cannot open Ghostty (not installed)"
      }))
    }).pipe(Effect.provide(build(fakeSandboxes(), recordingRunner(0).layer, recordingOpener("not installed").layer))))

describe("LaunchMachine layer, before the wake", () => {
  it.effect("a launch that cannot work does not wake the machine", () => {
    const prepared: Array<string> = []
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ provider: "boat", id: "bx_on", app: "ghostty" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedLaunchMachine({
        ref: { provider: "boat", id: "bx_on" },
        message: "bx_on: cannot open Ghostty (the Ghostty opener needs macOS)"
      }))
      assert.deepStrictEqual(prepared, [])
    }).pipe(Effect.provide(build(
      fakeSandboxes({
        prepareSsh: (ref) => Effect.sync(() => (prepared.push(ref.id), { alias: "a", configFile: "/tmp/a.conf" }))
      }),
      recordingRunner(0).layer,
      recordingOpener(undefined, "the Ghostty opener needs macOS").layer
    )))
  })

  it.effect("an app that is not installed does not wake the machine either", () => {
    const prepared: Array<string> = []
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ provider: "boat", id: "bx_on", app: "t3code" }).effect
      assert.deepStrictEqual(message, PanelMessage.FailedLaunchMachine({
        ref: { provider: "boat", id: "bx_on" },
        message: "bx_on: cannot open t3code (not installed here; installed: ghostty)"
      }))
      assert.deepStrictEqual(prepared, [])
    }).pipe(Effect.provide(build(
      fakeSandboxes({
        prepareSsh: (ref) => Effect.sync(() => (prepared.push(ref.id), { alias: "a", configFile: "/tmp/a.conf" }))
      }),
      recordingRunner(0).layer
    )))
  })
})

describe("ListApps layer", () => {
  it.effect("lists the installed apps", () =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* ListApps.use((fetch) => fetch({})).pipe(Effect.provide(Query.layer())), [{ id: "ghostty", label: "Ghostty" }])
    }).pipe(Effect.provide(build(fakeSandboxes(), recordingRunner(0).layer))))
})
})
