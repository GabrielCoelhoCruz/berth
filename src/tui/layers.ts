import type * as OT from "@opentui/core"
import { Context, Effect, Layer, Semaphore } from "effect"
import { describeFailure, SshSetupFailed } from "#domain/errors"
import type { MachineRef } from "#domain/Machine"
import { Sandboxes } from "#core/Sandboxes"
import type { SshTarget } from "#core/SshConfig"
import { ChangeMachineState, ListMachines, OpenMachine, PanelMessage, RefreshMachines } from "#panel/Panel"

// Runs an interactive `ssh` and returns its exit code.
export class SshRunner extends Context.Service<SshRunner, {
  readonly run: (ref: MachineRef, target: SshTarget) => Effect.Effect<number, SshSetupFailed>
}>()("berth/SshRunner") {}

// Spawns ssh on this terminal. A spawn error is SshSetupFailed. Interrupting the fiber kills ssh.
const spawnSsh = (binary: string, ref: MachineRef, target: SshTarget) =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn([binary, "-F", target.configFile, "-t", target.alias], {
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit"
        }),
      catch: (cause) => new SshSetupFailed({ ref, detail: `cannot start ${binary}: ${String(cause)}` })
    }),
    (proc) => Effect.promise(() => proc.exited),
    (proc) =>
      Effect.sync(() => {
        if (proc.exitCode === null) proc.kill()
      })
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

// How the panel gives the terminal away and takes it back.
export interface TerminalHandoff {
  readonly suspend: () => Promise<void>
  readonly resume: () => Promise<void>
}

// ssh takes the whole terminal, so one run holds the terminal from suspend to
// resume. A second run waits for it.
export const makeSshRunner = (options: { readonly binary?: string; readonly handoff?: TerminalHandoff }) => {
  const binary = options.binary ?? "ssh"
  const terminal = Semaphore.makeUnsafe(1)
  const run = (ref: MachineRef, target: SshTarget): Effect.Effect<number, SshSetupFailed> => {
    const ssh = Effect.scoped(Effect.andThen(shieldSigint, spawnSsh(binary, ref, target)))
    const handoff = options.handoff
    if (handoff === undefined) return terminal.withPermit(ssh)
    // The release always tries to resume, even after a failure or an interrupt.
    // A resume error is kept and reported after it, because a panel with no
    // keyboard must not look like a clean ssh exit.
    let resumeError: unknown = undefined
    return terminal.withPermit(
      Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => handoff.suspend(),
          catch: (cause) => new SshSetupFailed({ ref, detail: `cannot free the terminal: ${String(cause)}` })
        }),
        () => ssh,
        () =>
          Effect.tryPromise(() => handoff.resume()).pipe(
            Effect.catch((error) => Effect.sync(() => (resumeError = error)))
          )
      ).pipe(
        Effect.flatMap((exitCode) =>
          resumeError === undefined
            ? Effect.succeed(exitCode)
            : Effect.fail(new SshSetupFailed({ ref, detail: `cannot restore the terminal: ${String(resumeError)}` }))
        )
      )
    )
  }
  return { run }
}

// For the CLI: the terminal is already free.
export const SshRunnerPlain = Layer.sync(SshRunner)(() => makeSshRunner({}))

// For the panel: hand the terminal to ssh, then take it back.
export const SshRunnerOpenTui = (renderer: OT.CliRenderer) =>
  Layer.sync(SshRunner)(() =>
    makeSshRunner({
      handoff: {
        suspend: () => renderer.suspend(),
        // A renderer that cannot resume has no keyboard. Close the panel and say why.
        resume: () =>
          renderer.resume().catch((error: unknown) => {
            renderer.destroy()
            process.stderr.write(`berth: could not restore the terminal after ssh: ${String(error)}\n`)
            throw error
          })
      }
    })
  )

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
        Effect.flatMap((target) => runner.run({ provider, id }, target)),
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
