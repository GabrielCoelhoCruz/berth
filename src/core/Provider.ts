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
  // Authorizes the public key on the machine and returns how to reach it.
  readonly sshAccess: (
    id: string,
    publicKey: string
  ) => Effect.Effect<SshAccess, ProviderFailure | MachineNotFound | SshSetupFailed>
}
