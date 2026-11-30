import type * as OT from "@opentui/core"
import { Context, Effect, Layer } from "effect"
import { describeFailure } from "#domain/errors"
import { Sandboxes } from "#core/Sandboxes"
import type { SshTarget } from "#core/SshConfig"
import { ChangeMachineState, ListMachines, OpenMachine, PanelMessage, RefreshMachines } from "#panel/Panel"

// Runs an interactive `ssh` and returns its exit code.
export class SshRunner extends Context.Service<SshRunner, {
  readonly run: (target: SshTarget) => Effect.Effect<number>
}>()("berth/SshRunner") {}

const sshArgs = (target: SshTarget) => ["ssh", "-F", target.configFile, "-t", target.alias]

// Spawns ssh on this terminal. Interrupting the fiber kills ssh.
const spawnSsh = (target: SshTarget) =>
  Effect.acquireUseRelease(
    Effect.sync(() => Bun.spawn(sshArgs(target), { stdin: "inherit", stdout: "inherit", stderr: "inherit" })),
    (proc) => Effect.promise(() => proc.exited),
    (proc) => Effect.sync(() => { if (proc.exitCode === null) proc.kill() })
  )

// The tty sends Ctrl-C to the whole foreground process group, so berth gets it
// too while ssh runs. Park every SIGINT listener until ssh exits (spike R2).
const shieldSigint = Effect.acquireRelease(
  Effect.sync(() => {
    const saved = process.listeners("SIGINT")
    process.removeAllListeners("SIGINT")
    const ignore = () => {}
    process.on("SIGINT", ignore)
    return { saved, ignore }
  }),
  ({ saved, ignore }) =>
    Effect.sync(() => {
      process.off("SIGINT", ignore)
      for (const listener of saved) process.on("SIGINT", listener)
    })
)

// For the CLI: the terminal is already free.
export const SshRunnerPlain = Layer.succeed(SshRunner)({
  run: (target) => Effect.scoped(Effect.andThen(shieldSigint, spawnSsh(target)))
})

// For the panel: hand the terminal to ssh, then take it back, even on failure.
export const SshRunnerOpenTui = (renderer: OT.CliRenderer) =>
  Layer.succeed(SshRunner)({
    run: (target) =>
      Effect.acquireUseRelease(
        Effect.promise(() => renderer.suspend()),
        () => Effect.scoped(Effect.andThen(shieldSigint, spawnSsh(target))),
        () => Effect.promise(() => renderer.resume())
      )
  })

const ChangeMachineStateLive = ChangeMachineState.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    return ({ provider, id, action }) =>
      sandboxes.act({ provider, id }, action).pipe(
        Effect.match({
          onSuccess: () => PanelMessage.SucceededChangeMachineState({ ref: { provider, id }, action }),
          onFailure: (failure) =>
            PanelMessage.FailedChangeMachineState({ ref: { provider, id }, action, message: describeFailure(failure) })
        })
      )
  })
)

const OpenMachineLive = OpenMachine.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    const runner = yield* SshRunner
    return ({ provider, id }) =>
      sandboxes.prepareSsh({ provider, id }).pipe(
        Effect.flatMap(runner.run),
        Effect.match({
          onSuccess: (exitCode) => PanelMessage.SucceededOpenMachine({ ref: { provider, id }, exitCode }),
          onFailure: (failure) => PanelMessage.FailedOpenMachine({ ref: { provider, id }, message: describeFailure(failure) })
        })
      )
  })
)

const ListMachinesLive = ListMachines.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    return () => sandboxes.listAll
  })
)

const RefreshMachinesLive = RefreshMachines.toLayer(() => Effect.void)

// Every Command and query the panel issues. Needs Sandboxes and SshRunner.
export const commandLayers = Layer.mergeAll(
  ChangeMachineStateLive,
  OpenMachineLive,
  ListMachinesLive,
  RefreshMachinesLive
)
