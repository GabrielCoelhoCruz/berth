import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Machine } from "#domain/Machine"
import { ChangeMachineState, LaunchMachine, PanelMessage, type PanelModel, RefreshMachines } from "#panel/Panel"
import { WebPanelNoDeps } from "./Panel.ts"

const machine = (id: string, name: string, status: Machine["status"]): Machine => ({
  ref: { provider: "boat", id },
  name,
  status,
  providerState: status,
  createdAt: null,
  size: "4 vCPU / 8 GB"
})

const start: PanelModel = { selected: null, pending: [], confirmStop: null, notice: null, app: null }
const apps = [{ id: "ghostty", label: "Ghostty" }, { id: "t3code", label: "T3 Code" }]
const snapshot = { machines: [machine("bx_on", "api", "running"), machine("bx_off", "old", "stopped")], failures: [] }

const loaded = () => Effect.map(HtmlScene.make(WebPanelNoDeps, {}), (s) => s.given(start, { machines: snapshot, apps }))
const button = (name: string) => HtmlLocator.role("button", { name })

describe("Web panel", () => {
  it.effect("shows every machine with its state", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.expect(Locator.text("api")).toExist()
        .expect(Locator.text("old")).toExist()
        .expect(HtmlLocator.role("heading", { name: /2 machines · 1 on/ })).toExist()
    }).pipe(Effect.scoped))

  it.effect("the Ghostty button of a row opens that machine", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.click(button("Open old in Ghostty"))
        .expectExact(LaunchMachine.make({ provider: "boat", id: "bx_off", app: "ghostty" }))
        .resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: { provider: "boat", id: "bx_off" }, app: "Ghostty", next: null }))
        .expect(HtmlLocator.role("status")).toHaveText("opened old in Ghostty")
    }).pipe(Effect.scoped))

  it.effect("g opens the selected machine in the chosen app: a browser has no terminal for ssh here", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.fireDocument("keydown", { key: "j" }).fireDocument("keydown", { key: "g" })
        .expectExact(LaunchMachine.make({ provider: "boat", id: "bx_off", app: "ghostty" }))
        .resolve(LaunchMachine, PanelMessage.SucceededLaunchMachine({ ref: { provider: "boat", id: "bx_off" }, app: "Ghostty", next: null }))
    }).pipe(Effect.scoped))

  it.effect("Stop asks first; the confirm button stops, Keep running does not", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.click(button("Stop api"))
        .expectNone()
        .expect(Locator.text("Stop api?", { exact: false })).toExist()
        .click(button("Keep running"))
        .expectNone()
        .expect(Locator.text("Stop api?", { exact: false })).toBeAbsent()
        .click(button("Stop api"))
        .click(button("Yes, stop api"))
        .expectExact(ChangeMachineState.make({ provider: "boat", id: "bx_on", action: "stop" }))
        .resolve(ChangeMachineState, PanelMessage.SucceededChangeMachineState({ ref: { provider: "boat", id: "bx_on" }, action: "stop" }))
    }).pipe(Effect.scoped))

  it.effect("a running machine has no Wake button, a stopped one has no Stop button", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.expect(button("Wake api")).toBeAbsent()
        .expect(button("Stop old")).toBeAbsent()
        .click(button("Wake old"))
        .expectExact(ChangeMachineState.make({ provider: "boat", id: "bx_off", action: "resume" }))
        .expect(Locator.text("resume…")).toExist()
        .resolve(ChangeMachineState, PanelMessage.SucceededChangeMachineState({ ref: { provider: "boat", id: "bx_off" }, action: "resume" }))
    }).pipe(Effect.scoped))

  it.effect("Escape cancels the action in flight and refreshes", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.click(button("Wake old"))
        .fireDocument("keydown", { key: "Escape" })
        .expect(HtmlLocator.role("status")).toHaveText(/stopped waiting for resume of old/)
        .expectExact(RefreshMachines.make())
        .resolve(RefreshMachines, Component.noop)
    }).pipe(Effect.scoped))

  it.effect("a provider failure and an unreachable server are shown", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(WebPanelNoDeps, {})
      s.given(start, { machines: { machines: [], failures: [{ provider: "berth", message: "cannot reach the berth server" }] }, apps })
        .expect(HtmlLocator.role("alert")).toHaveText(/cannot reach the berth server/)
    }).pipe(Effect.scoped))
})

describe("Web panel buttons on a machine in transition", () => {
  it.effect("a starting machine has neither Wake nor Stop, only the open button", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(WebPanelNoDeps, {})
      s.given(start, { machines: { machines: [machine("bx_up", "booting", "starting")], failures: [] }, apps })
        .expect(button("Wake booting")).toBeAbsent()
        .expect(button("Stop booting")).toBeAbsent()
        .expect(button("Open booting in Ghostty")).toExist()
    }).pipe(Effect.scoped))
})

describe("Web panel keys and focused buttons", () => {
  it.effect("Enter is not a page shortcut, so a focused button keeps its own Enter", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.fireDocument("keydown", { key: "Enter" }).expectIgnored().expectNone()
    }).pipe(Effect.scoped))
})

describe("Web panel app choice", () => {
  const appButton = (name: string) => HtmlLocator.role("button", { name: `Open in ${name}` })

  it.effect("the app buttons show the choice; a click changes what the row button opens", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.expect(appButton("Ghostty")).toHaveAttribute("aria-pressed", "true")
        .expect(appButton("T3 Code")).toHaveAttribute("aria-pressed", "false")
        .click(appButton("T3 Code"))
        .expect(appButton("T3 Code")).toHaveAttribute("aria-pressed", "true")
        .click(button("Open old in T3 Code"))
        .expectExact(LaunchMachine.make({ provider: "boat", id: "bx_off", app: "t3code" }))
        .resolve(
          LaunchMachine,
          PanelMessage.SucceededLaunchMachine({
            ref: { provider: "boat", id: "bx_off" },
            app: "T3 Code",
            next: "in T3 Code, add an SSH environment and pick berth-boat-bx_off"
          })
        )
        .expect(HtmlLocator.role("status")).toHaveText("old is ready; in T3 Code, add an SSH environment and pick berth-boat-bx_off")
    }).pipe(Effect.scoped))

  it.effect("a changes the app from the keyboard", () =>
    Effect.gen(function*() {
      const s = yield* loaded()
      s.fireDocument("keydown", { key: "a" })
        .expect(button("Open old in T3 Code")).toExist()
    }).pipe(Effect.scoped))

  it.effect("with no app installed the page says so and has no open buttons", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(WebPanelNoDeps, {})
      s.given(start, { machines: snapshot, apps: [] })
        .expect(Locator.text("no app to open machines in", { exact: false })).toExist()
        .expect(button("Open old in Ghostty")).toBeAbsent()
    }).pipe(Effect.scoped))
})
