import { Component } from "@effect/ui"
import { OpenTuiCommand } from "@effect/ui-opentui"
import { Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Machine } from "#domain/Machine"
import type { Snapshot } from "#core/Sandboxes"
import { ChangeMachineState, LaunchMachine, OpenMachine, PanelMessage, type PanelModel, RefreshMachines } from "#panel/Panel"
import { PanelNoDeps } from "./Panel.ts"

const machine = (id: string, status: Machine["status"]): Machine => ({
  ref: { provider: "boat", id },
  name: `name-${id}`,
  status,
  providerState: status,
  createdAt: null,
  size: null
})

const snapshot: Snapshot = {
  machines: [machine("bx_on", "running"), machine("bx_off", "stopped")],
  failures: []
}

const start: PanelModel = { selected: null, pending: [], confirmStop: null, notice: null, app: null }

const apps = [{ id: "ghostty", label: "Ghostty" }, { id: "t3code", label: "T3 Code" }]

const loaded = () =>
  Effect.map(Story.make(PanelNoDeps, {}), (s) => s.given(start, { machines: snapshot, apps }))

describe("Panel selection", () => {
  it.effect("starts on the first machine and moves within the list", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 }))
      assert.deepStrictEqual(s.model.selected, { provider: "boat", id: "bx_off" })
      s.send(PanelMessage.MovedSelection({ delta: 5 }))
      assert.deepStrictEqual(s.model.selected, { provider: "boat", id: "bx_off" })
      s.send(PanelMessage.MovedSelection({ delta: -9 }))
      assert.deepStrictEqual(s.model.selected, { provider: "boat", id: "bx_on" })
    }))
})

describe("Panel actions", () => {
  it.effect("resume on a stopped machine marks it pending and runs ChangeMachineState", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 }))
      s.send(PanelMessage.PressedResume({ ref: null }))
      assert.deepStrictEqual(s.model.pending, [{ ref: { provider: "boat", id: "bx_off" }, action: "resume" }])
      s.expectExact(ChangeMachineState)
      assert.deepStrictEqual(s.pending[0]?.command.args, { provider: "boat", id: "bx_off", action: "resume" })
      s.resolve(ChangeMachineState, PanelMessage.SucceededChangeMachineState({ ref: { provider: "boat", id: "bx_off" }, action: "resume" }))
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "name-bx_off is running" })
    }))

  it.effect("resume on a running machine only says so", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedResume({ ref: null }))
      s.expectNone()
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "name-bx_on is already running" })
    }))

  it.effect("an ssh host cannot be woken or stopped: berth says why and runs nothing", () =>
    Effect.gen(function*() {
      const host: Machine = { ...machine("work", "host"), ref: { provider: "ssh", id: "work" }, name: "work" }
      const s = yield* Effect.map(Story.make(PanelNoDeps, {}), (story) =>
        story.given(start, { machines: { machines: [host], failures: [] }, apps }))
      s.send(PanelMessage.PressedResume({ ref: null }))
      s.expectNone()
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "work is an ssh host: berth cannot wake or stop it" })
      s.send(PanelMessage.PressedStop({ ref: null }))
      s.expectNone()
      assert.strictEqual(s.model.confirmStop, null)
    }))

  it.effect("stop asks first, and runs only after the confirmation", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedStop({ ref: null }))
      s.expectNone()
      assert.deepStrictEqual(s.model.confirmStop, { provider: "boat", id: "bx_on" })
      s.send(PanelMessage.PressedConfirm())
      assert.strictEqual(s.model.confirmStop, null)
      s.expectExact(ChangeMachineState)
      assert.deepStrictEqual(s.pending[0]?.command.args, { provider: "boat", id: "bx_on", action: "stop" })
      s.resolve(ChangeMachineState, PanelMessage.FailedChangeMachineState({
        ref: { provider: "boat", id: "bx_on" },
        action: "stop",
        message: "bx_on: cannot stop (sandbox_stopping)"
      }))
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, { kind: "error", text: "bx_on: cannot stop (sandbox_stopping)" })
    }))

  it.effect("Escape closes the stop confirmation without stopping", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedStop({ ref: null })).send(PanelMessage.PressedEscape())
      assert.strictEqual(s.model.confirmStop, null)
      s.expectNone()
    }))

  it.effect("Escape stops waiting, says the provider may still finish, and refreshes", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedResume({ ref: null }))
      s.send(PanelMessage.PressedEscape())
      assert.deepStrictEqual(s.interrupted.map((c) => c.args), [{ provider: "boat", id: "bx_off", action: "resume" }])
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, {
        kind: "info",
        text: "stopped waiting for resume of name-bx_off; boat may still finish it"
      })
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("s, Enter, y: opening closes the stop question, so y stops nothing", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedStop({ ref: null })).send(PanelMessage.PressedOpen()).send(PanelMessage.PressedConfirm())
      assert.strictEqual(s.model.confirmStop, null)
      s.expectExact(OpenMachine)
      assert.deepStrictEqual(s.model.pending, [{ ref: { provider: "boat", id: "bx_on" }, action: "open" }])
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: { provider: "boat", id: "bx_on" }, exitCode: 0 }))
    }))

  it.effect("a second open waits for the first, because both need the terminal", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedOpen())
      assert.strictEqual(s.pending.length, 1)
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "another ssh session is starting; wait for it or press Esc on it" })
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: { provider: "boat", id: "bx_on" }, exitCode: 0 }))
    }))

  it.effect("Escape cancels an open whose row left the list, so it cannot block other opens", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.loaded("machines", { machines: [machine("bx_off", "stopped")], failures: [{ provider: "boat", message: "boat: HTTP 503" }] })
      s.send(PanelMessage.PressedEscape())
      assert.deepStrictEqual(s.interrupted.map((c) => c.args), [{ provider: "boat", id: "bx_on" }])
      assert.deepStrictEqual(s.model.pending, [])
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("Escape cancels a wake whose row left the list", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedResume({ ref: null }))
      s.loaded("machines", { machines: [machine("bx_on", "running")], failures: [{ provider: "boat", message: "boat: HTTP 503" }] })
      s.send(PanelMessage.PressedEscape())
      assert.deepStrictEqual(s.interrupted.map((c) => c.args), [{ provider: "boat", id: "bx_off", action: "resume" }])
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "stopped waiting for resume of bx_off; boat may still finish it" })
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("y does not stop a machine whose row left the list", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedStop({ ref: null }))
      s.loaded("machines", { machines: [machine("bx_off", "stopped")], failures: [] })
      s.send(PanelMessage.PressedConfirm())
      s.expectNone()
      assert.strictEqual(s.model.confirmStop, null)
      assert.deepStrictEqual(s.model.pending, [])
    }))

  it.effect("a result clears only its own pending action", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.send(PanelMessage.SucceededChangeMachineState({ ref: { provider: "boat", id: "bx_on" }, action: "stop" }))
      assert.deepStrictEqual(s.model.pending, [{ ref: { provider: "boat", id: "bx_on" }, action: "open" }])
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: { provider: "boat", id: "bx_on" }, exitCode: 0 }))
    }))

  it.effect("a second action on a busy machine is refused", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedResume({ ref: null }))
      s.send(PanelMessage.PressedResume({ ref: null }))
      assert.strictEqual(s.pending.length, 1)
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "name-bx_off is busy: resume" })
      s.send(PanelMessage.PressedEscape())
      s.resolve(RefreshMachines, Component.noop)
    }))
})

describe("Panel open", () => {
  it.effect("open runs OpenMachine and reports how ssh ended", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.expectExact(OpenMachine)
      assert.deepStrictEqual(s.pending[0]?.command.args, { provider: "boat", id: "bx_on" })
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: { provider: "boat", id: "bx_on" }, exitCode: 0 }))
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "ssh to name-bx_on ended (exit 0)" })
    }))

  it.effect("a failed open shows the reason", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.resolve(OpenMachine, PanelMessage.FailedOpenMachine({ ref: { provider: "boat", id: "bx_on" }, message: "bx_on: ssh setup failed (machine_not_running)" }))
      assert.deepStrictEqual(s.model.notice, { kind: "error", text: "bx_on: ssh setup failed (machine_not_running)" })
    }))
})

describe("Panel open in an app", () => {
  const on = { provider: "boat" as const, id: "bx_on" }
  const off = { provider: "boat" as const, id: "bx_off" }

  it.effect("g runs LaunchMachine and says where the session went", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.expectExact(LaunchMachine)
      assert.deepStrictEqual(s.pending[0]?.command.args, { ...on, app: "ghostty" })
      assert.deepStrictEqual(s.model.pending, [{ ref: on, action: "launch" }])
      s.resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: on, app: "Ghostty", next: null }))
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "opened name-bx_on in Ghostty" })
    }))

  it.effect("a Ghostty window does not need the terminal, so it runs beside an ssh here", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedOpen())
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedLaunch({ ref: null }))
      assert.deepStrictEqual(s.model.pending, [{ ref: on, action: "open" }, { ref: off, action: "launch" }])
      assert.strictEqual(s.pending.length, 2)
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: on, exitCode: 0 }))
      s.resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: off, app: "Ghostty", next: null }))
    }))

  it.effect("stop and a second g on a machine that is opening are refused", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.send(PanelMessage.PressedStop({ ref: null }))
      assert.strictEqual(s.model.confirmStop, null)
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "name-bx_on is busy: launch" })
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      assert.strictEqual(s.pending.length, 1)
      s.resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: on, app: "Ghostty", next: null }))
    }))

  it.effect("Escape while the machine wakes cancels the window and refreshes", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedLaunch({ ref: null }))
      s.send(PanelMessage.PressedEscape())
      assert.deepStrictEqual(s.interrupted.map((c) => c.args), [{ ...off, app: "ghostty" }])
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, {
        kind: "info",
        text: "cancelled opening name-bx_off; if the app was already opening, it may still appear"
      })
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("Escape cancels a launch whose row left the list", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.loaded("machines", { machines: [machine("bx_off", "stopped")], failures: [{ provider: "boat", message: "boat: HTTP 503" }] })
      s.send(PanelMessage.PressedEscape())
      assert.deepStrictEqual(s.interrupted.map((c) => c.args), [{ ...on, app: "ghostty" }])
      assert.deepStrictEqual(s.model.notice, {
        kind: "info",
        text: "cancelled opening bx_on; if the app was already opening, it may still appear"
      })
      assert.deepStrictEqual(s.model.pending, [])
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("a Ghostty error stays on screen when an ssh here ends after it", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.send(PanelMessage.MovedSelection({ delta: 1 })).send(PanelMessage.PressedOpen())
      s.resolve(LaunchMachine, PanelMessage.FailedLaunchMachine({ ref: on, message: "bx_on: cannot open Ghostty (boom)" }))
      s.resolve(OpenMachine, PanelMessage.SucceededOpenMachine({ ref: off, exitCode: 0 }))
      assert.deepStrictEqual(s.model.notice, { kind: "error", text: "bx_on: cannot open Ghostty (boom)" })
      // The next key the user presses clears it.
      s.send(PanelMessage.PressedEscape())
      assert.strictEqual(s.model.notice, null)
    }))

  it.effect("a failed launch shows the reason", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.resolve(LaunchMachine, PanelMessage.FailedLaunchMachine({ ref: on, message: "bx_on: cannot open Ghostty (not installed)" }))
      assert.deepStrictEqual(s.model.pending, [])
      assert.deepStrictEqual(s.model.notice, { kind: "error", text: "bx_on: cannot open Ghostty (not installed)" })
    }))

  it.effect("a changes the app; g then opens the machine in that app", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.CycledApp())
      assert.strictEqual(s.model.app, "t3code")
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.expectExact(LaunchMachine.make({ ...on, app: "t3code" }))
      s.resolve(
        LaunchMachine,
        PanelMessage.SucceededLaunchMachine({ ref: on, app: "T3 Code", next: "in T3 Code, add an SSH environment and pick berth-boat-bx_on" })
      )
      assert.deepStrictEqual(s.model.notice, {
        kind: "info",
        text: "name-bx_on is ready; in T3 Code, add an SSH environment and pick berth-boat-bx_on"
      })
      // a goes round the list.
      s.send(PanelMessage.CycledApp())
      assert.strictEqual(s.model.app, "ghostty")
    }))

  it.effect("a button picks an app by id; an id that is not in the list falls back to the first app", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.ChoseApp({ app: "t3code" }))
      assert.strictEqual(s.model.app, "t3code")
      s.send(PanelMessage.ChoseApp({ app: "gone" }))
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.expectExact(LaunchMachine.make({ ...on, app: "ghostty" }))
      s.resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: on, app: "Ghostty", next: null }))
    }))

  it.effect("with no app installed, g only says so", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(PanelNoDeps, {})
      s.given(start, { machines: snapshot, apps: [] })
      s.send(PanelMessage.PressedLaunch({ ref: null }))
      s.expectNone()
      assert.deepStrictEqual(s.model.notice, { kind: "info", text: "no app to open machines in; run `berth apps`" })
    }))
})

describe("Panel keys with no machine", () => {
  it.effect("actions do nothing while the list is empty", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(PanelNoDeps, {})
      s.given(start, { machines: { machines: [], failures: [] }, apps })
      s.send(PanelMessage.PressedResume({ ref: null })).send(PanelMessage.PressedOpen()).send(PanelMessage.PressedStop({ ref: null }))
        .send(PanelMessage.PressedLaunch({ ref: null }))
      s.expectNone()
      assert.strictEqual(s.model.confirmStop, null)
    }))
})

describe("Panel refresh and quit", () => {
  it.effect("r refreshes the list", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedRefresh())
      s.expectExact(RefreshMachines).resolve(RefreshMachines, Component.noop)
    }))

  it.effect("q quits", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.send(PanelMessage.PressedQuit())
      s.expectExact(OpenTuiCommand.quit())
      s.resolve(OpenTuiCommand.quit(), Component.noop)
    }))
})
