import { Clock, Duration, Effect } from "effect"
import type { Machine, MachineAction, MachineStatus } from "#domain/Machine"
import { MachineNotFound } from "#domain/errors"
import type { ProviderShape } from "./Provider.ts"

interface Entry {
  machine: Machine
  // A change in progress: the status it reaches, and when.
  pending: { readonly to: MachineStatus; readonly at: number } | null
}

// An in-memory provider, for tests and for `BERTH_FAKE=1`. An action moves the
// machine to a middle status and finishes after `transition`.
export const makeFakeProvider = (
  machines: ReadonlyArray<Machine>,
  options: { readonly transition?: Duration.Input } = {}
) =>
  Effect.sync(() => {
    const transitionMs = Duration.toMillis(Duration.fromInputUnsafe(options.transition ?? "2 seconds"))
    const entries = new Map<string, Entry>(machines.map((m) => [m.ref.id, { machine: m, pending: null }]))
    const calls: Array<string> = []

    const settle = (entry: Entry, now: number): Machine => {
      if (entry.pending !== null && now >= entry.pending.at) {
        entry.machine = { ...entry.machine, status: entry.pending.to, providerState: entry.pending.to }
        entry.pending = null
      }
      return entry.machine
    }

    const find = (id: string) =>
      Effect.suspend(() => {
        const entry = entries.get(id)
        return entry === undefined
          ? Effect.fail(new MachineNotFound({ ref: { provider: "fake", id } }))
          : Effect.succeed(entry)
      })

    const list: ProviderShape["list"] = Effect.map(
      Clock.currentTimeMillis,
      (now) => [...entries.values()].map((entry) => settle(entry, now))
    )

    const get: ProviderShape["get"] = (id) =>
      Effect.flatMap(find(id), (entry) => Effect.map(Clock.currentTimeMillis, (now) => settle(entry, now)))

    const act: ProviderShape["act"] = (id, action: MachineAction) =>
      Effect.gen(function*() {
        calls.push(`act:${id}:${action}`)
        const entry = yield* find(id)
        const now = yield* Clock.currentTimeMillis
        const middle: MachineStatus = action === "resume" ? "starting" : "stopping"
        const to: MachineStatus = action === "resume" ? "running" : "stopped"
        entry.machine = { ...entry.machine, status: middle, providerState: middle }
        entry.pending = { to, at: now + transitionMs }
      })

    const sshAccess = (id: string, publicKey: string) =>
      Effect.gen(function*() {
        calls.push(`sshAccess:${id}:${publicKey}`)
        yield* find(id)
        return { host: "127.0.0.1", port: 22, user: process.env.USER ?? "user", hostKey: "ssh-ed25519 AAAAFAKEHOSTKEYFAKEHOSTKEY" }
      })

    const provider: ProviderShape & { readonly calls: Array<string> } = {
      id: "fake",
      list,
      get,
      act,
      ssh: { kind: "managed", access: sshAccess },
      calls
    }
    return provider
  })

// Demo machines for `BERTH_FAKE=1`.
export const demoMachines: ReadonlyArray<Machine> = [
  { ref: { provider: "fake", id: "fk_api" }, name: "api-refactor", status: "running", providerState: "running", createdAt: "2026-11-29T14:02:00Z", size: "4 vCPU / 8 GB" },
  { ref: { provider: "fake", id: "fk_docs" }, name: "docs-agent", status: "busy", providerState: "busy", createdAt: "2026-11-29T18:40:00Z", size: "2 vCPU / 4 GB" },
  { ref: { provider: "fake", id: "fk_old" }, name: "old-experiment", status: "stopped", providerState: "stopped", createdAt: "2026-11-20T09:15:00Z", size: "4 vCPU / 8 GB" }
]
