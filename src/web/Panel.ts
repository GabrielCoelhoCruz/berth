// The browser panel: the same Model, Messages and update as the terminal
// panel, with an HTML view. g opens the chosen app, because a browser has no
// terminal to hand to ssh. Enter is left to the focused button.
import { Head } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import { isOn, type Machine, sameRef } from "#domain/Machine"
import {
  appOf,
  appsOf,
  initPanel,
  machinesOf,
  NO_MACHINES,
  PanelMessage,
  PanelModel,
  panelQueries,
  panelUpdate,
  selectedIndex
} from "#panel/Panel"

const SHORTCUTS = [
  { key: "ArrowUp", message: PanelMessage.MovedSelection({ delta: -1 }) },
  { key: "k", message: PanelMessage.MovedSelection({ delta: -1 }) },
  { key: "ArrowDown", message: PanelMessage.MovedSelection({ delta: 1 }) },
  { key: "j", message: PanelMessage.MovedSelection({ delta: 1 }) },
  { key: "g", message: PanelMessage.PressedLaunch({ ref: null }) },
  { key: "a", message: PanelMessage.CycledApp() },
  { key: "w", message: PanelMessage.PressedResume({ ref: null }) },
  { key: "s", message: PanelMessage.PressedStop({ ref: null }) },
  { key: "y", message: PanelMessage.PressedConfirm() },
  { key: "Escape", message: PanelMessage.PressedEscape() },
  { key: "r", message: PanelMessage.PressedRefresh() }
]

const CAN_WAKE: ReadonlySet<Machine["status"]> = new Set(["stopped", "paused", "error", "unknown"])
const CAN_STOP: ReadonlySet<Machine["status"]> = new Set(["running", "busy", "error"])

const KEYS: ReadonlyArray<readonly [string, string]> = [
  ["↑↓", "move"],
  ["g", "open"],
  ["a", "app"],
  ["w", "wake"],
  ["s", "stop"],
  ["esc", "cancel"],
  ["r", "refresh"]
]

export const WebPanelNoDeps = Html.component({
  name: "WebPanel",
  model: PanelModel,
  message: PanelMessage,
  queries: panelQueries
}).make({
  init: initPanel,
  update: {
    ...panelUpdate,
    // Closing the tab quits; the server keeps running until Ctrl-C.
    PressedQuit: ($) => $.model
  },
  subscriptions: () => [HtmlSubscription.shortcuts(SHORTCUTS)],
  head: ({ queries }) => {
    const on = machinesOf(queries).filter(isOn).length
    return [Head.title(on === 0 ? "berth" : `berth (${on} on)`)]
  },
  view: (h, model) => {
    const result = h.queries.machines
    const machines = machinesOf(h.queries)
    const index = selectedIndex(model, machines)
    const failures = AsyncResult.isSuccess(result) ? result.value.failures : []
    const on = machines.filter(isOn).length
    const apps = appsOf(h.queries)
    const app = appOf(model, h.queries)

    const Row = (machine: Machine, i: number) => {
      const pending = model.pending.find((p) => sameRef(p.ref, machine.ref))
      const selected = i === index
      const state = pending === undefined ? machine.providerState : `${pending.action}…`
      return h.li.key(`${machine.ref.provider}:${machine.ref.id}`)
        .class("row", selected && "selected", `status-${machine.status}`)
        .attr("aria-current", selected ? "true" : "false")
        .on("click", PanelMessage.MovedSelection({ delta: i - index }))
        .children(
          h.span.class("dot").attr("aria-hidden", "true"),
          h.span.class("name").children(machine.name),
          h.span.class("meta").children(`${machine.ref.provider} · ${machine.ref.id}`),
          h.span.class("state", pending !== undefined && "busy").children(state),
          h.span.class("meta").children(machine.size ?? ""),
          h.span.class("actions").children(
            // A machine on its way up or down gets neither button.
            !CAN_WAKE.has(machine.status)
              ? null
              : h.button.attr("aria-label", `Wake ${machine.name}`)
                .on("click", PanelMessage.PressedResume({ ref: machine.ref })).children("Wake"),
            !CAN_STOP.has(machine.status)
              ? null
              : h.button.attr("aria-label", `Stop ${machine.name}`)
                .on("click", PanelMessage.PressedStop({ ref: machine.ref })).children("Stop"),
            app === undefined
              ? null
              : h.button.class("primary").attr("aria-label", `Open ${machine.name} in ${app.label}`)
                .on("click", PanelMessage.PressedLaunch({ ref: machine.ref })).children(app.label)
          )
        )
    }

    const confirm = model.confirmStop === null
      ? undefined
      : machines.find((m) => sameRef(m.ref, model.confirmStop!))

    return h.main.class("panel").children(
      h.h1.children(
        h.span.class("brand").children("berth"),
        h.span.class("count").children(`${machines.length} machine${machines.length === 1 ? "" : "s"} · ${on} on`)
      ),
      apps.length === 0
        ? h.p.class("apps empty").children("no app to open machines in; run `berth apps` in a terminal")
        : h.div.class("apps").attr("role", "group").attr("aria-label", "Open machines in").children(
          h.span.class("apps-label").children("Open in"),
          ...apps.map((a) =>
            h.button.key(a.id).attr("aria-label", `Open in ${a.label}`).attr("aria-pressed", a.id === app?.id ? "true" : "false")
              .on("click", PanelMessage.ChoseApp({ app: a.id })).children(a.label)
          )
        ),
      AsyncResult.isInitial(result)
        ? h.p.class("empty").children("loading machines…")
        : machines.length === 0
        ? h.p.class("empty").children(failures.length === 0 ? NO_MACHINES : "no machines from the working providers")
        : h.ul.class("machines").attr("aria-label", "machines").children(...machines.map(Row)),
      failures.length === 0
        ? null
        : h.div.attr("role", "alert").class("failures").children(
          ...failures.map((f) => h.p.children(`! ${f.message}`))
        ),
      confirm === undefined
        ? null
        : h.div.class("confirm").children(
          h.span.class("question").children(`Stop ${confirm.name}? boat keeps the disk unless snapshots are off.`),
          h.span.class("actions").children(
            h.button.class("danger").on("click", PanelMessage.PressedConfirm()).children(`Yes, stop ${confirm.name}`),
            h.button.on("click", PanelMessage.PressedEscape()).children("Keep running")
          )
        ),
      h.p.attr("role", "status").class("notice", model.notice?.kind === "error" && "error").children(model.notice?.text ?? ""),
      h.footer.class("keys").children(...KEYS.map(([key, what]) => h.span.children(h.kbd.children(key), ` ${what}`)))
    )
  }
})
