import { Schema } from "effect"

export const ProviderId = Schema.Literals(["boat", "ssh", "fake"])
export type ProviderId = typeof ProviderId.Type

export const MachineRef = Schema.Struct({
  provider: ProviderId,
  id: Schema.String
})
export type MachineRef = typeof MachineRef.Type

export const sameRef = (a: MachineRef, b: MachineRef): boolean =>
  a.provider === b.provider && a.id === b.id

export const refKey = (ref: MachineRef): string => `${ref.provider}:${ref.id}`

// One status for every provider. The provider's own word stays in `providerState`.
export const MachineStatus = Schema.Literals([
  "starting",
  "running",
  "busy",
  "pausing",
  "paused",
  "stopping",
  "stopped",
  "error",
  "unknown",
  // A Host from your ssh config: berth cannot wake or stop it, or know if it is up.
  "host"
])
export type MachineStatus = typeof MachineStatus.Type

export const MachineAction = Schema.Literals(["resume", "stop"])
export type MachineAction = typeof MachineAction.Type

// The status an action waits for before it counts as done.
export const targetStatus: Record<MachineAction, ReadonlyArray<MachineStatus>> = {
  resume: ["running", "busy"],
  stop: ["stopped"]
}

export const Machine = Schema.Struct({
  ref: MachineRef,
  name: Schema.String,
  status: MachineStatus,
  providerState: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
  size: Schema.NullOr(Schema.String)
})
export type Machine = typeof Machine.Type

export const isOn = (machine: Machine): boolean =>
  machine.status === "running" || machine.status === "busy"
