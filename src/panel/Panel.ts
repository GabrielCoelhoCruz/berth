// The panel's Model, Messages, query and Commands. Host-neutral: the terminal
// panel uses it today, and a browser panel can use the same update later.
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Machine, MachineAction, MachineRef, ProviderId, sameRef } from "#domain/Machine"

export const MachinesTag = Query.Tag("machines")

export const Snapshot = Schema.Struct({
  machines: Schema.Array(Machine),
  failures: Schema.Array(Schema.Struct({ provider: ProviderId, message: Schema.String }))
})

export class ListMachines extends Query.Service<ListMachines>()("berth/ListMachines", {
  success: Snapshot,
  staleTime: "5 seconds",
  refetchInterval: "15 seconds",
  tags: [MachinesTag]
}) {}

export const PendingKind = Schema.Literals(["resume", "stop", "open"])
export type PendingKind = typeof PendingKind.Type

export const PanelModel = Schema.Struct({
  // null means "the first row".
  selected: Schema.NullOr(MachineRef),
  pending: Schema.Array(Schema.Struct({ ref: MachineRef, action: PendingKind })),
  confirmStop: Schema.NullOr(MachineRef),
  notice: Schema.NullOr(Schema.Struct({
    kind: Schema.Literals(["info", "error"]),
    text: Schema.String
  }))
})
export type PanelModel = typeof PanelModel.Type

// One Message for every host (see the R1 spike): a host ignores the tags it has no key for.
export const PanelMessage = UiSchema.TaggedEnum({
  MovedSelection: { delta: Schema.Number },
  PressedResume: {},
  PressedStop: {},
  PressedConfirm: {},
  PressedEscape: {},
  PressedOpen: {},
  PressedRefresh: {},
  PressedQuit: {},
  SucceededChangeMachineState: { ref: MachineRef, action: MachineAction },
  FailedChangeMachineState: { ref: MachineRef, action: MachineAction, message: Schema.String },
  SucceededOpenMachine: { ref: MachineRef, exitCode: Schema.Number },
  FailedOpenMachine: { ref: MachineRef, message: Schema.String }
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

export class RefreshMachines extends Command.Service<RefreshMachines>()("berth/RefreshMachines", {
  invalidates: () => [MachinesTag]
}) {}

export const PanelDef = Component.define({
  name: "Panel",
  model: PanelModel,
  message: PanelMessage,
  queries: { machines: { query: ListMachines, args: () => ({}) } }
})

export const initPanel = (): PanelModel => ({ selected: null, pending: [], confirmStop: null, notice: null })

type Queries = { readonly machines: AsyncResult.AsyncResult<typeof Snapshot.Type, unknown> }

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

const nameOf = (machines: ReadonlyArray<Machine>, ref: MachineRef): string =>
  machines.find((m) => sameRef(m.ref, ref))?.name ?? ref.id

const pendingOn = (model: PanelModel, ref: MachineRef) => model.pending.find((p) => sameRef(p.ref, ref))

const withoutPending = (ref: MachineRef) => (pending: PanelModel["pending"]) => pending.filter((p) => !sameRef(p.ref, ref))

const info = (text: string) => ({ kind: "info" as const, text })
const error = (text: string) => ({ kind: "error" as const, text })

export const panelUpdate = {
  MovedSelection: PanelDef.update("MovedSelection", ($, { delta }) => {
    const machines = machinesOf($.queries)
    if (machines.length === 0) return $.model
    const next = Math.max(0, Math.min(machines.length - 1, selectedIndex($.model, machines) + delta))
    return $.evolve({ selected: machines[next]!.ref, confirmStop: null })
  }),

  PressedResume: PanelDef.update("PressedResume", ($) => {
    const machine = selectedMachine($.model, machinesOf($.queries))
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    if (machine.status === "running" || machine.status === "busy") {
      return $.evolve({ notice: info(`${machine.name} is already running`) })
    }
    return $.evolve({ pending: (p) => [...p, { ref: machine.ref, action: "resume" as const }], notice: null })
      .run(ChangeMachineState.make({ ...machine.ref, action: "resume" }))
  }),

  PressedStop: PanelDef.update("PressedStop", ($) => {
    const machine = selectedMachine($.model, machinesOf($.queries))
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    if (machine.status === "stopped") return $.evolve({ notice: info(`${machine.name} is already stopped`) })
    return $.evolve({ confirmStop: machine.ref, notice: null })
  }),

  PressedConfirm: PanelDef.update("PressedConfirm", ($) => {
    const ref = $.model.confirmStop
    if (ref === null) return $.model
    return $.evolve({ confirmStop: null, pending: (p) => [...p, { ref, action: "stop" as const }] })
      .run(ChangeMachineState.make({ ...ref, action: "stop" }))
  }),

  PressedEscape: PanelDef.update("PressedEscape", ($) => {
    if ($.model.confirmStop !== null) return $.evolve({ confirmStop: null })
    const machines = machinesOf($.queries)
    const machine = selectedMachine($.model, machines)
    if (machine === undefined) return $.evolve({ notice: null })
    const busy = pendingOn($.model, machine.ref)
    if (busy === undefined) return $.evolve({ notice: null })
    const step = $.evolve({
      pending: withoutPending(machine.ref),
      notice: info(`cancelled ${busy.action} of ${machine.name}`)
    })
    return busy.action === "open"
      ? step.run(Command.interrupt(OpenMachine, machine.ref))
      : step.run(Command.interrupt(ChangeMachineState, machine.ref))
  }),

  PressedOpen: PanelDef.update("PressedOpen", ($) => {
    const machine = selectedMachine($.model, machinesOf($.queries))
    if (machine === undefined) return $.model
    const busy = pendingOn($.model, machine.ref)
    if (busy !== undefined) return $.evolve({ notice: info(`${machine.name} is busy: ${busy.action}`) })
    return $.evolve({ pending: (p) => [...p, { ref: machine.ref, action: "open" as const }], notice: null })
      .run(OpenMachine.make(machine.ref))
  }),

  PressedRefresh: PanelDef.update("PressedRefresh", ($) => $.run(RefreshMachines.make())),

  SucceededChangeMachineState: PanelDef.update("SucceededChangeMachineState", ($, { ref, action }) =>
    $.evolve({
      pending: withoutPending(ref),
      notice: info(`${nameOf(machinesOf($.queries), ref)} is ${action === "resume" ? "running" : "stopped"}`)
    })),

  FailedChangeMachineState: PanelDef.update("FailedChangeMachineState", ($, { ref, message }) =>
    $.evolve({ pending: withoutPending(ref), notice: error(message) })),

  SucceededOpenMachine: PanelDef.update("SucceededOpenMachine", ($, { ref, exitCode }) =>
    $.evolve({
      pending: withoutPending(ref),
      notice: info(`ssh to ${nameOf(machinesOf($.queries), ref)} ended (exit ${exitCode})`)
    })),

  FailedOpenMachine: PanelDef.update("FailedOpenMachine", ($, { ref, message }) =>
    $.evolve({ pending: withoutPending(ref), notice: error(message) }))
}

