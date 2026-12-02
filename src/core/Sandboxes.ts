import { Context, Duration, Effect, Layer, Ref, Schedule } from "effect"
import { isOn, type Machine, type MachineAction, type MachineRef, type MachineStatus, type ProviderId, targetStatus } from "#domain/Machine"
import {
  type ActionFailure,
  ActionNotAllowed,
  describeFailure,
  type MachineNotFound,
  type ProviderFailure,
  ProviderNotConfigured,
  WaitTimedOut
} from "#domain/errors"
import type { ProviderShape } from "./Provider.ts"
import { SshConfig, type SshTarget } from "./SshConfig.ts"

// A rate limit, no answer or a 5xx may pass on the next try. A 4xx is a refusal.
const isTemporary = (failure: ProviderFailure | MachineNotFound): boolean =>
  failure._tag === "RateLimited" || (failure._tag === "ProviderUnavailable" && (failure.status === 0 || failure.status >= 500))

// The providers that have credentials. A provider without a key is left out.
export class Providers extends Context.Service<Providers, {
  readonly all: ReadonlyArray<ProviderShape>
}>()("berth/Providers") {
  static readonly layerFrom = (all: ReadonlyArray<ProviderShape>) => Layer.succeed(Providers)({ all })
}

export interface ProviderProblem {
  readonly provider: ProviderId
  readonly message: string
}

export interface Snapshot {
  readonly machines: ReadonlyArray<Machine>
  readonly failures: ReadonlyArray<ProviderProblem>
}

const order = (a: Machine, b: Machine): number =>
  Number(isOn(b)) - Number(isOn(a)) || a.name.localeCompare(b.name)

export class Sandboxes extends Context.Service<Sandboxes, {
  // Never fails: a provider that fails goes to `failures`, and the others still show.
  readonly listAll: Effect.Effect<Snapshot>
  // Asks for the action, then waits until the machine reaches its target status.
  readonly act: (ref: MachineRef, action: MachineAction) => Effect.Effect<Machine, ActionFailure>
  // Makes sure the machine runs, authorizes our key and writes its ssh config.
  readonly prepareSsh: (ref: MachineRef) => Effect.Effect<SshTarget, ActionFailure>
}>()("berth/Sandboxes") {
  static readonly layer = (options: { readonly pollEvery: Duration.Input; readonly waitAtMost: Duration.Input }) =>
    Layer.effect(
      Sandboxes,
      Effect.gen(function*() {
        const { all } = yield* Providers
        const ssh = yield* SshConfig

        const providerFor = (ref: MachineRef) =>
          Effect.suspend(() => {
            const provider = all.find((p) => p.id === ref.provider)
            return provider === undefined
              ? Effect.fail(new ProviderNotConfigured({ provider: ref.provider }))
              : Effect.succeed(provider)
          })

        const listAll: Effect.Effect<Snapshot> = Effect.forEach(
          all,
          (provider) => Effect.result(provider.list),
          { concurrency: "unbounded" }
        ).pipe(
          Effect.map((results) => {
            const machines: Array<Machine> = []
            const failures: Array<ProviderProblem> = []
            results.forEach((result, i) => {
              if (result._tag === "Success") machines.push(...result.success)
              else failures.push({ provider: all[i]!.id, message: describeFailure(result.failure) })
            })
            return { machines: machines.sort(order), failures }
          }),
          Effect.withSpan("Sandboxes.listAll")
        )

        // A temporary failure waits and asks again: the provider already
        // accepted the action. A rate limit waits as long as the provider asks.
        const retryTemporary = Schedule.spaced(options.pollEvery).pipe(
          Schedule.modifyDelay(({ duration, input }: Schedule.Metadata<number, ProviderFailure | MachineNotFound>) =>
            Effect.succeed(
              // Never less than the poll interval: "retry in 0 s" must not become a tight loop.
              input._tag === "RateLimited" && input.retryAfterMs !== null
                ? Duration.max(duration, Duration.millis(input.retryAfterMs))
                : duration
            ))
        )

        // Polls until the status is one of `wanted`. Fails at once on a refusal
        // or on `error`, and with WaitTimedOut after `waitAtMost`.
        const waitFor = (provider: ProviderShape, ref: MachineRef, action: MachineAction) =>
          Effect.gen(function*() {
            const wanted = targetStatus[action]
            const last = yield* Ref.make<MachineStatus>("unknown")
            // A new request on each poll.
            const check = Effect.suspend(() => provider.get(ref.id)).pipe(
              Effect.retry({ schedule: retryTemporary, while: isTemporary }),
              Effect.tap((machine) => Ref.set(last, machine.status)),
              Effect.filterOrFail(
                (machine) => machine.status !== "error",
                (machine) => new ActionNotAllowed({ ref, action, detail: `machine went to ${machine.providerState}` })
              )
            )
            return yield* check.pipe(
              Effect.repeat({ schedule: Schedule.spaced(options.pollEvery), until: (machine) => wanted.includes(machine.status) }),
              Effect.timeoutOrElse({
                duration: options.waitAtMost,
                orElse: () => Effect.flatMap(Ref.get(last), (lastStatus) => Effect.fail(new WaitTimedOut({ ref, action, lastStatus })))
              })
            )
          })

        const act = (ref: MachineRef, action: MachineAction) =>
          Effect.gen(function*() {
            const provider = yield* providerFor(ref)
            yield* provider.act(ref.id, action)
            return yield* waitFor(provider, ref, action)
          }).pipe(Effect.withSpan("Sandboxes.act", { attributes: { ref: `${ref.provider}:${ref.id}`, action } }))

        const prepareSsh = (ref: MachineRef) =>
          Effect.gen(function*() {
            const provider = yield* providerFor(ref)
            const machine = yield* provider.get(ref.id)
            // A Host from your ssh config: ssh reads your config as it is.
            if (provider.ssh.kind === "user-config") {
              return { alias: ref.id, configFile: null } satisfies SshTarget
            }
            // Read the key first: a key that is missing must not wake the machine.
            const publicKey = yield* ssh.publicKey(ref)
            if (machine.status === "starting") {
              yield* waitFor(provider, ref, "resume")
            } else if (machine.status === "stopping") {
              yield* waitFor(provider, ref, "stop")
              yield* act(ref, "resume")
            } else if (!isOn(machine)) {
              yield* act(ref, "resume")
            }
            const access = yield* provider.ssh.access(ref.id, publicKey)
            return yield* ssh.write(ref, access)
          }).pipe(Effect.withSpan("Sandboxes.prepareSsh", { attributes: { ref: `${ref.provider}:${ref.id}` } }))

        return { listAll, act, prepareSsh }
      })
    )
}
