// The panel's Model, Messages, queries and Commands. Host-neutral: the
// terminal panel and the browser panel share this update.
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppInfo } from "#domain/App"
import { Machine, MachineAction, MachineRef, ProviderId, sameRef } from "#domain/Machine"

export const MachinesTag = Query.Tag("machines")

export const Snapshot = Schema.Struct({
  machines: Schema.Array(Machine),
  // A provider id, or "berth" when the browser cannot reach `berth web`.
  failures: Schema.Array(Schema.Struct({ provider: Schema.String, message: Schema.String }))
})

export class ListMachines extends Query.Service<ListMachines>()("berth/ListMachines", {
  success: Snapshot,
  staleTime: "5 seconds",
  refetchInterval: "15 seconds",
  tags: [MachinesTag]
}) {}

// The apps installed on the computer that runs berth. The browser gets an empty
// list while the server is down, so the list refreshes like the machines.
export class ListApps extends Query.Service<ListApps>()("berth/ListApps", {
  success: Schema.Array(AppInfo),
  staleTime: "5 seconds",
  refetchInterval: "15 seconds",
  tags: [MachinesTag]
}) {}

// "open" is ssh in this terminal; "launch" opens the machine in an app.
export const PendingKind = Schema.Literals(["resume", "stop", "open", "launch"])
export type PendingKind = typeof PendingKind.Type

export const PanelModel = Schema.Struct({
  // null means "the first row".
  selected: Schema.NullOr(MachineRef),
  pending: Schema.Array(Schema.Struct({ ref: MachineRef, action: PendingKind })),
  confirmStop: Schema.NullOr(MachineRef),
  notice: Schema.NullOr(Schema.Struct({
    kind: Schema.Literals(["info", "error"]),
    text: Schema.String
  })),
  // The app that g opens; null means the first installed app.
  app: Schema.NullOr(Schema.String)
})
export type PanelModel = typeof PanelModel.Type

// What the panels and `berth list` say when no provider has a machine.
export const NO_MACHINES = "no machines: add a Host to ~/.ssh/config, set BOAT_API_KEY, or try BERTH_FAKE=1"

// One Message for every host: a host ignores the tags it has no key for.
// `ref: null` acts on the selected row (a key); a ref acts on that row (a row's button).
const Target = { ref: Schema.NullOr(MachineRef) }

export const PanelMessage = UiSchema.TaggedEnum({
  MovedSelection: { delta: Schema.Number },
  PressedResume: Target,
  PressedStop: Target,
  PressedConfirm: {},
  PressedEscape: {},
  PressedOpen: {},
  PressedLaunch: Target,
  CycledApp: {},
  ChoseApp: { app: Schema.String },
  PressedRefresh: {},
  PressedQuit: {},
  SucceededChangeMachineState: { ref: MachineRef, action: MachineAction },
  FailedChangeMachineState: { ref: MachineRef, action: MachineAction, message: Schema.String },
  SucceededOpenMachine: { ref: MachineRef, exitCode: Schema.Number },
  FailedOpenMachine: { ref: MachineRef, message: Schema.String },
  // `app` is the label; `next` is the step left for the user in the app, or null.
  SucceededLaunchMachine: { ref: MachineRef, app: Schema.String, next: Schema.NullOr(Schema.String) },
  FailedLaunchMachine: { ref: MachineRef, message: Schema.String }
})
export type PanelMessage = typeof PanelMessage.Type

const MachineArgs = { provider: ProviderId, id: Schema.String }

export class ChangeMachineState extends Command.Service<ChangeMachineState>()("berth/ChangeMachineState", {
  args: { ...MachineArgs, action: MachineAction },
  success: PanelMessage,
  group: ["provider", "id"],
  mode: "switch",
  invalidates: () => [MachinesTag]
}) {}

export class OpenMachine extends Command.Service<OpenMachine>()("berth/OpenMachine", {
  args: MachineArgs,
  success: PanelMessage,
  group: ["provider", "id"],
  mode: "switch",
  invalidates: () => [MachinesTag]
}) {}

export class LaunchMachine extends Command.Service<LaunchMachine>()("berth/LaunchMachine", {
  args: { ...MachineArgs, app: Schema.String },
  success: PanelMessage,
  group: ["provider", "id"],
  mode: "switch",
  invalidates: () => [MachinesTag]
}) {}

export class RefreshMachines extends Command.Service<RefreshMachines>()("berth/RefreshMachines", {
  invalidates: () => [MachinesTag]
}) {}

// Every host reads the same queries.
export const panelQueries = {
  machines: { query: ListMachines, args: () => ({}) },
  apps: { query: ListApps, args: () => ({}) }
}

export const PanelDef = Component.define({
  name: "Panel",
  model: PanelModel,
  message: PanelMessage,
  queries: panelQueries
})

export const initPanel = (): PanelModel => ({ selected: null, pending: [], confirmStop: null, notice: null, app: null })

type Queries = {
  readonly machines: AsyncResult.AsyncResult<typeof Snapshot.Type, unknown>
  readonly apps: AsyncResult.AsyncResult<ReadonlyArray<AppInfo>, unknown>
}

export const appsOf = (queries: Queries): ReadonlyArray<AppInfo> =>
  AsyncResult.isSuccess(queries.apps) ? queries.apps.value : []

// The chosen app, or the first one when the choice is not installed.
export const appOf = (model: PanelModel, queries: Queries): AppInfo | undefined => {
  const apps = appsOf(queries)
  return apps.find((a) => a.id === model.app) ?? apps[0]
}

export const machinesOf = (queries: Queries): ReadonlyArray<Machine> =>
  AsyncResult.isSuccess(queries.machines) ? queries.machines.value.machines : []

export const selectedIndex = (model: PanelModel, machines: ReadonlyArray<Machine>): number => {
  if (model.selected === null) return 0
  const selected = model.selected
  const index = machines.findIndex((m) => sameRef(m.ref, selected))
  return index === -1 ? 0 : index
}

export const selectedMachine = (model: PanelModel, machines: ReadonlyArray<Machine>): Machine | undefined =>
  machines[selectedIndex(model, machines)]

// The machine a key or a row's button acts on.
const targetOf = (model: PanelModel, machines: ReadonlyArray<Machine>, ref: MachineRef | null): Machine | undefined =>
  ref === null ? selectedMachine(model, machines) : machines.find((m) => sameRef(m.ref, ref))

const nameOf = (machines: ReadonlyArray<Machine>, ref: MachineRef): string =>
  machines.find((m) => sameRef(m.ref, ref))?.name ?? ref.id

const pendingOn = (model: PanelModel, ref: MachineRef) => model.pending.find((p) => sameRef(p.ref, ref))

const withoutPending = (ref: MachineRef, action: PendingKind) => (pending: PanelModel["pending"]) =>
  pending.filter((p) => !(sameRef(p.ref, ref) && p.action === action))

const info = (text: string) => ({ kind: "info" as const, text })
const error = (text: string) => ({ kind: "error" as const, text })

// A result that arrives later must not hide an error the user has not seen.
// Esc clears the error, and so does a new action.
const infoUnlessError = (model: PanelModel, text: string) => model.notice?.kind === "error" ? model.notice : info(text)

// Escape stops berth from waiting. A provider that already accepted a
// request may still finish it, so the text says so.
const cancelText = (action: PendingKind, name: string, provider: string): string =>
  action === "open"
    ? `cancelled ssh to ${name}`
    : action === "launch"
    ? `cancelled opening ${name}; if the app was already opening, it may still appear`
    : `stopped waiting for ${action} of ${name}; ${provider} may still finish it`

const interruptOf = (action: PendingKind, ref: MachineRef) =>
  action === "open"
    ? Command.interrupt(OpenMachine, ref)
    : action === "launch"
    ? Command.interrupt(LaunchMachine, ref)
    : Command.interrupt(ChangeMachineState, ref)

export const panelUpdate = {
  MovedSelection: PanelDef.update("MovedSelection", ($, { delta }) => {
    const machines = machinesOf($.queries)
    if (machines.length === 0) return $.model
    const next = Math.max(0, Math.min(machines.length - 1, selectedIndex($.model, machines) + delta))
    return $.evolve({ selected: machines[next]!.ref, confirmStop: null })
  }),

  PressedResume: PanelDef.update("PressedResume", ($, { ref }) => {
    const machine = targetOf($.model, machinesOf($.queries), ref)
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    if (machine.status === "host") return $.evolve({ notice: info(`${machine.name} is an ssh host: berth cannot wake or stop it`) })
    if (machine.status === "running" || machine.status === "busy") {
      return $.evolve({ notice: info(`${machine.name} is already running`) })
    }
    return $.evolve({
      selected: machine.ref,
      pending: (p) => [...p, { ref: machine.ref, action: "resume" as const }],
      confirmStop: null,
      notice: null
    })
      .run(ChangeMachineState.make({ ...machine.ref, action: "resume" }))
  }),

  PressedStop: PanelDef.update("PressedStop", ($, { ref }) => {
    const machine = targetOf($.model, machinesOf($.queries), ref)
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    if (machine.status === "host") return $.evolve({ notice: info(`${machine.name} is an ssh host: berth cannot wake or stop it`) })
    if (machine.status === "stopped") return $.evolve({ notice: info(`${machine.name} is already stopped`) })
    return $.evolve({ selected: machine.ref, confirmStop: machine.ref, notice: null })
  }),

  PressedConfirm: PanelDef.update("PressedConfirm", ($) => {
    const ref = $.model.confirmStop
    if (ref === null) return $.model
    // The question is only on screen while its row is. A hidden question stops nothing.
    if (!machinesOf($.queries).some((m) => sameRef(m.ref, ref))) return $.evolve({ confirmStop: null })
    // Something may have started on this machine while the question was open.
    const busy = pendingOn($.model, ref)
    if (busy !== undefined) return $.evolve({ confirmStop: null, notice: info(`not stopping: ${busy.action} is in progress`) })
    return $.evolve({ confirmStop: null, pending: (p) => [...p, { ref, action: "stop" as const }] })
      .run(ChangeMachineState.make({ ...ref, action: "stop" }))
  }),

  PressedEscape: PanelDef.update("PressedEscape", ($) => {
    if ($.model.confirmStop !== null) return $.evolve({ confirmStop: null })
    const machines = machinesOf($.queries)
    // An action whose row left the list (its provider failed) cannot be
    // selected, and an open would block every other open. Escape cancels it.
    const orphan = $.model.pending.find((p) => !machines.some((m) => sameRef(m.ref, p.ref)))
    if (orphan !== undefined) {
      return $.evolve({ pending: withoutPending(orphan.ref, orphan.action), notice: info(cancelText(orphan.action, orphan.ref.id, orphan.ref.provider)) })
        .run(interruptOf(orphan.action, orphan.ref))
        .run(RefreshMachines.make())
    }
    const machine = selectedMachine($.model, machines)
    if (machine === undefined) return $.evolve({ notice: null })
    const busy = pendingOn($.model, machine.ref)
    if (busy === undefined) return $.evolve({ notice: null })
    // Escape stops berth from waiting. A provider that already accepted the
    // request may still finish it, so say so and refresh the list.
    return $.evolve({
      pending: withoutPending(machine.ref, busy.action),
      notice: info(cancelText(busy.action, machine.name, machine.ref.provider))
    }).run(interruptOf(busy.action, machine.ref)).run(RefreshMachines.make())
  }),

  PressedOpen: PanelDef.update("PressedOpen", ($) => {
    const machine = selectedMachine($.model, machinesOf($.queries))
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    // ssh takes the whole terminal, so only one open can be in flight.
    if ($.model.pending.some((p) => p.action === "open")) {
      return $.evolve({ confirmStop: null, notice: info("another ssh session is starting; wait for it or press Esc on it") })
    }
    return $.evolve({ pending: (p) => [...p, { ref: machine.ref, action: "open" as const }], confirmStop: null, notice: null })
      .run(OpenMachine.make(machine.ref))
  }),

  // An app does not need this terminal, so it can run beside an ssh here.
  PressedLaunch: PanelDef.update("PressedLaunch", ($, { ref }) => {
    const machine = targetOf($.model, machinesOf($.queries), ref)
    if (machine === undefined) return $.model
    const app = appOf($.model, $.queries)
    if (app === undefined) return $.evolve({ notice: info("no app to open machines in; run `berth apps`") })
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    return $.evolve({
      selected: machine.ref,
      pending: (p) => [...p, { ref: machine.ref, action: "launch" as const }],
      confirmStop: null,
      notice: null
    })
      .run(LaunchMachine.make({ ...machine.ref, app: app.id }))
  }),

  CycledApp: PanelDef.update("CycledApp", ($) => {
    const apps = appsOf($.queries)
    if (apps.length === 0) return $.model
    const index = apps.findIndex((a) => a.id === appOf($.model, $.queries)?.id)
    return $.evolve({ app: apps[(index + 1) % apps.length]!.id })
  }),

  ChoseApp: PanelDef.update("ChoseApp", ($, { app }) => $.evolve({ app })),

  PressedRefresh: PanelDef.update("PressedRefresh", ($) => $.run(RefreshMachines.make())),

  SucceededChangeMachineState: PanelDef.update("SucceededChangeMachineState", ($, { ref, action }) =>
    $.evolve({
      pending: withoutPending(ref, action),
      notice: infoUnlessError($.model, `${nameOf(machinesOf($.queries), ref)} is ${action === "resume" ? "running" : "stopped"}`)
    })),

  FailedChangeMachineState: PanelDef.update("FailedChangeMachineState", ($, { ref, action, message }) =>
    $.evolve({ pending: withoutPending(ref, action), notice: error(message) })),

  SucceededOpenMachine: PanelDef.update("SucceededOpenMachine", ($, { ref, exitCode }) =>
    $.evolve({
      pending: withoutPending(ref, "open"),
      notice: infoUnlessError($.model, `ssh to ${nameOf(machinesOf($.queries), ref)} ended (exit ${exitCode})`)
    })),

  FailedOpenMachine: PanelDef.update("FailedOpenMachine", ($, { ref, message }) =>
    $.evolve({ pending: withoutPending(ref, "open"), notice: error(message) })),

  SucceededLaunchMachine: PanelDef.update("SucceededLaunchMachine", ($, { ref, app, next }) => {
    const name = nameOf(machinesOf($.queries), ref)
    return $.evolve({
      pending: withoutPending(ref, "launch"),
      notice: infoUnlessError($.model, next === null ? `opened ${name} in ${app}` : `${name} is ready; ${next}`)
    })
  }),

  FailedLaunchMachine: PanelDef.update("FailedLaunchMachine", ($, { ref, message }) =>
    $.evolve({ pending: withoutPending(ref, "launch"), notice: error(message) }))
}

