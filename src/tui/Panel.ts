import { Head } from "@effect/ui"
import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui"
import { AsyncResult } from "effect/reactivity"
import { isOn, type Machine, type MachineStatus, sameRef } from "#domain/Machine"
import {
  appOf,
  initPanel,
  machinesOf,
  NO_MACHINES,
  PanelMessage,
  PanelModel,
  panelQueries,
  panelUpdate,
  selectedIndex
} from "#panel/Panel"

const GLYPH: Record<MachineStatus, { readonly mark: string; readonly color: string }> = {
  running: { mark: "●", color: "#4ade80" },
  busy: { mark: "◆", color: "#facc15" },
  starting: { mark: "◌", color: "#38bdf8" },
  stopping: { mark: "◌", color: "#38bdf8" },
  pausing: { mark: "◌", color: "#38bdf8" },
  paused: { mark: "◐", color: "#a3a3a3" },
  stopped: { mark: "○", color: "#737373" },
  error: { mark: "✕", color: "#f87171" },
  unknown: { mark: "?", color: "#a3a3a3" },
  host: { mark: "◇", color: "#a3a3a3" }
}

const MUTED = "#9ca3af"
const ACCENT = "#FFB23F"

const pad = (text: string, width: number): string =>
  text.length >= width ? `${text.slice(0, width - 1)}…` : text.padEnd(width)

const SHORTCUTS = [
  { key: "up", message: PanelMessage.MovedSelection({ delta: -1 }) },
  { key: "k", message: PanelMessage.MovedSelection({ delta: -1 }) },
  { key: "down", message: PanelMessage.MovedSelection({ delta: 1 }) },
  { key: "j", message: PanelMessage.MovedSelection({ delta: 1 }) },
  { key: "return", message: PanelMessage.PressedOpen() },
  { key: "o", message: PanelMessage.PressedOpen() },
  { key: "g", message: PanelMessage.PressedLaunch({ ref: null }) },
  { key: "a", message: PanelMessage.CycledApp() },
  { key: "w", message: PanelMessage.PressedResume({ ref: null }) },
  { key: "s", message: PanelMessage.PressedStop({ ref: null }) },
  { key: "y", message: PanelMessage.PressedConfirm() },
  { key: "escape", message: PanelMessage.PressedEscape() },
  { key: "r", message: PanelMessage.PressedRefresh() },
  { key: "q", message: PanelMessage.PressedQuit() }
]

export const PanelNoDeps = OpenTui.component({
  name: "Panel",
  model: PanelModel,
  message: PanelMessage,
  queries: panelQueries
}).make({
  init: initPanel,
  update: {
    ...panelUpdate,
    PressedQuit: ($) => $.run(OpenTuiCommand.quit())
  },
  subscriptions: () => [OpenTuiSubscription.shortcuts(SHORTCUTS)],
  head: ({ queries }) => {
    const on = machinesOf(queries).filter(isOn).length
    return [Head.title(on === 0 ? "berth" : `berth (${on} on)`)]
  },
  view: (h, model) => {
    const result = h.queries.machines
    const machines = machinesOf(h.queries)
    const index = selectedIndex(model, machines)
    const failures = AsyncResult.isSuccess(result) ? result.value.failures : []

    const Row = (machine: Machine, i: number) => {
      const glyph = GLYPH[machine.status]
      const pending = model.pending.find((p) => sameRef(p.ref, machine.ref))
      const selected = i === index
      const state = pending === undefined ? machine.providerState : `${pending.action}…`
      return h.text.key(`${machine.ref.provider}:${machine.ref.id}`)
        .style(selected ? { bg: "#2a2118" } : {})
        .children(
          h.span.style({ fg: ACCENT }).children(selected ? "› " : "  "),
          h.span.style({ fg: glyph.color }).children(`${glyph.mark} `),
          h.span.style(selected ? { fg: "#ffffff" } : {}).children(pad(machine.name, 26)),
          h.span.style({ fg: MUTED }).children(pad(machine.ref.provider, 9)),
          h.span.style({ fg: MUTED }).children(pad(machine.ref.id, 14)),
          h.span.style({ fg: pending === undefined ? glyph.color : ACCENT }).children(pad(state, 12)),
          h.span.style({ fg: MUTED }).children(machine.size ?? "")
        )
    }

    const body = AsyncResult.isInitial(result)
      ? [h.text.style({ fg: MUTED }).children("loading machines…")]
      : machines.length === 0
      ? [h.text.style({ fg: MUTED }).children(failures.length === 0 ? NO_MACHINES : "no machines from the working providers")]
      : machines.map(Row)

    const confirm = model.confirmStop === null
      ? null
      : machines.find((m) => sameRef(m.ref, model.confirmStop!))

    return h.box.style({ flexDirection: "column", padding: 1, gap: 1 }).children(
      h.text.children(
        h.b.style({ fg: ACCENT }).children("berth"),
        h.span.style({ fg: MUTED }).children(
          `  ${machines.length} machine${machines.length === 1 ? "" : "s"} · ${machines.filter(isOn).length} on`
        )
      ),
      h.box.style({ border: true, flexDirection: "column", paddingLeft: 1, paddingRight: 1 }).title("machines").children(
        ...body
      ),
      ...failures.map((f) => h.text.style({ fg: "#f87171" }).children(`! ${f.message}`)),
      confirm !== undefined && confirm !== null
        ? h.text.style({ fg: ACCENT }).children(`Stop ${confirm.name}? y = stop, Esc = keep running`)
        : null,
      model.notice === null
        ? null
        : h.text.style({ fg: model.notice.kind === "error" ? "#f87171" : "#d4d4d4" }).children(model.notice.text),
      h.text.style({ fg: MUTED }).children(
        h.b("↑↓"), " move  ", h.b("enter"), " ssh here  ", h.b("g"), ` ${appOf(model, h.queries)?.label ?? "no app"}  `,
        h.b("a"), " app  ", h.b("w"), " wake  ", h.b("s"), " stop  ",
        h.b("esc"), " cancel  ", h.b("r"), " refresh  ", h.b("q"), " quit"
      )
    )
  }
})
