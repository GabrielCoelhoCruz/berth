import type { Effect } from "effect"
import type { Machine, MachineAction, ProviderId } from "#domain/Machine"
import type {
  ActionNotAllowed,
  MachineNotFound,
  ProviderFailure,
  SshSetupFailed
} from "#domain/errors"

// What `ssh` needs to reach a machine. A provider may change it after each resume.
export interface SshAccess {
  readonly host: string
  readonly port: number
  readonly user: string
  // The server's public host key, to pin in known_hosts.
  readonly hostKey: string
}

export interface ProviderShape {
  readonly id: ProviderId
  readonly list: Effect.Effect<ReadonlyArray<Machine>, ProviderFailure>
  readonly get: (id: string) => Effect.Effect<Machine, ProviderFailure | MachineNotFound>
  // Asks for the change and returns once the provider accepts it.
  readonly act: (
    id: string,
    action: MachineAction
  ) => Effect.Effect<void, ProviderFailure | MachineNotFound | ActionNotAllowed>
  readonly ssh: SshRoute
}

// How ssh reaches the machines of a provider.
export type SshRoute =
  // berth authorizes its key on the machine, writes a config and pins the host key.
  | {
    readonly kind: "managed"
    readonly access: (
      id: string,
      publicKey: string
    ) => Effect.Effect<SshAccess, ProviderFailure | MachineNotFound | SshSetupFailed>
  }
  // The machine id is a Host in your own ssh config; ssh reads that config as it is.
  | { readonly kind: "user-config"; readonly configFile: string }
