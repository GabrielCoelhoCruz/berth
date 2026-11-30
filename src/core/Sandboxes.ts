import { Context, Duration, Effect, Layer } from "effect"
import { isOn, type Machine, type MachineAction, type MachineRef, type MachineStatus, type ProviderId, targetStatus } from "#domain/Machine"
import { type ActionFailure, ActionNotAllowed, describeFailure, ProviderNotConfigured, WaitTimedOut } from "#domain/errors"
import type { ProviderShape } from "./Provider.ts"
import { SshConfig, type SshTarget } from "./SshConfig.ts"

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

        const noProvider: Snapshot = {
          machines: [],
          failures: [{ provider: "boat", message: "no provider configured: set BOAT_API_KEY (or BERTH_FAKE=1 for demo machines)" }]
        }

        const listAll: Effect.Effect<Snapshot> = all.length === 0 ? Effect.succeed(noProvider) : Effect.forEach(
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

        // Polls until the status is one of `wanted`. A rate limit or an outage while
        // polling waits and tries again; the provider already accepted the action.
        // Fails at once on `error`, and with WaitTimedOut after `waitAtMost`.
        const waitFor = (provider: ProviderShape, ref: MachineRef, action: MachineAction) =>
          Effect.gen(function*() {
            const wanted = targetStatus[action]
            let last: MachineStatus = "unknown"
            const poll: Effect.Effect<Machine, ActionFailure> = Effect.gen(function*() {
              while (true) {
                const answer = yield* Effect.result(provider.get(ref.id))
                if (answer._tag === "Failure") {
                  const failure = answer.failure
                  // Retry only what may pass: a rate limit, no answer, or a 5xx. A 4xx is a refusal.
                  const temporary = failure._tag === "RateLimited" ||
                    (failure._tag === "ProviderUnavailable" && (failure.status === 0 || failure.status >= 500))
                  if (!temporary) return yield* Effect.fail(failure)
                  const wait = failure._tag === "RateLimited" && failure.retryAfterMs !== null
                    ? Duration.millis(failure.retryAfterMs)
                    : Duration.fromInputUnsafe(options.pollEvery)
                  yield* Effect.sleep(wait)
                  continue
                }
                const machine = answer.success
                last = machine.status
                if (wanted.includes(machine.status)) return machine
                if (machine.status === "error") {
                  return yield* Effect.fail(
                    new ActionNotAllowed({ ref, action, detail: `machine went to ${machine.providerState}` })
                  )
                }
                yield* Effect.sleep(options.pollEvery)
              }
            })
            return yield* poll.pipe(
              Effect.timeoutOrElse({
                duration: options.waitAtMost,
                orElse: () => Effect.fail(new WaitTimedOut({ ref, action, lastStatus: last }))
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
            if (machine.status === "starting") {
              yield* waitFor(provider, ref, "resume")
            } else if (machine.status === "stopping") {
              yield* waitFor(provider, ref, "stop")
              yield* act(ref, "resume")
            } else if (!isOn(machine)) {
              yield* act(ref, "resume")
            }
            const publicKey = yield* ssh.publicKey
            const access = yield* provider.sshAccess(ref.id, publicKey)
            return yield* ssh.write(ref, access)
          }).pipe(Effect.withSpan("Sandboxes.prepareSsh", { attributes: { ref: `${ref.provider}:${ref.id}` } }))

        return { listAll, act, prepareSsh }
      })
    )
}
