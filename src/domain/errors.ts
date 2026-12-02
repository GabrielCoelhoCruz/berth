import { Schema } from "effect"
import { MachineAction, MachineRef, MachineStatus, ProviderId } from "./Machine.ts"

export class ProviderNotConfigured extends Schema.TaggedError<ProviderNotConfigured>()("ProviderNotConfigured", {
  provider: ProviderId
}) {}

export class ProviderAuthFailed extends Schema.TaggedError<ProviderAuthFailed>()("ProviderAuthFailed", {
  provider: ProviderId
}) {}

export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()("ProviderUnavailable", {
  provider: ProviderId,
  status: Schema.Number,
  detail: Schema.String
}) {}

export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  provider: ProviderId,
  retryAfterMs: Schema.NullOr(Schema.Number)
}) {}

export class MachineNotFound extends Schema.TaggedError<MachineNotFound>()("MachineNotFound", {
  ref: MachineRef
}) {}

export class ActionNotAllowed extends Schema.TaggedError<ActionNotAllowed>()("ActionNotAllowed", {
  ref: MachineRef,
  action: Schema.String,
  detail: Schema.String
}) {}

export class WaitTimedOut extends Schema.TaggedError<WaitTimedOut>()("WaitTimedOut", {
  ref: MachineRef,
  action: MachineAction,
  lastStatus: MachineStatus
}) {}

export class SshSetupFailed extends Schema.TaggedError<SshSetupFailed>()("SshSetupFailed", {
  ref: MachineRef,
  detail: Schema.String
}) {}

// An app (Ghostty, T3 Code, ...) could not open the session.
export class OpenFailed extends Schema.TaggedError<OpenFailed>()("OpenFailed", {
  ref: MachineRef,
  app: Schema.String,
  detail: Schema.String
}) {}

// `berth setup ssh` could not add its Include to ~/.ssh/config.
export class SshIncludeFailed extends Schema.TaggedError<SshIncludeFailed>()("SshIncludeFailed", {
  file: Schema.String,
  detail: Schema.String
}) {}

export type ProviderFailure = ProviderNotConfigured | ProviderAuthFailed | ProviderUnavailable | RateLimited

export const ProviderFailure = Schema.Union([
  ProviderNotConfigured,
  ProviderAuthFailed,
  ProviderUnavailable,
  RateLimited
])

export type ActionFailure =
  | ProviderFailure
  | MachineNotFound
  | ActionNotAllowed
  | WaitTimedOut
  | SshSetupFailed
  | OpenFailed

export const ActionFailure = Schema.Union([
  ProviderNotConfigured,
  ProviderAuthFailed,
  ProviderUnavailable,
  RateLimited,
  MachineNotFound,
  ActionNotAllowed,
  WaitTimedOut,
  SshSetupFailed,
  OpenFailed
])

// One line a person can read, for the panel and the CLI.
export const describeFailure = (failure: ActionFailure): string => {
  switch (failure._tag) {
    case "ProviderNotConfigured":
      return `${failure.provider}: not turned on (see berth --help and the README)`
    case "ProviderAuthFailed":
      return `${failure.provider}: the API key was refused`
    case "ProviderUnavailable":
      return `${failure.provider}: HTTP ${failure.status} ${failure.detail}`
    case "RateLimited":
      return failure.retryAfterMs === null
        ? `${failure.provider}: rate limited`
        : `${failure.provider}: rate limited, retry in ${Math.ceil(failure.retryAfterMs / 1000)} s`
    case "MachineNotFound":
      return `${failure.ref.id}: not found`
    case "ActionNotAllowed":
      return `${failure.ref.id}: cannot ${failure.action} (${failure.detail})`
    case "WaitTimedOut":
      return `${failure.ref.id}: still ${failure.lastStatus} after waiting for ${failure.action}`
    case "SshSetupFailed":
      return `${failure.ref.id}: ssh setup failed (${failure.detail})`
    case "OpenFailed":
      return `${failure.ref.id}: cannot open ${failure.app} (${failure.detail})`
  }
}
