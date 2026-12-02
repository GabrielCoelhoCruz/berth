import type * as OT from "@opentui/core"
import { Context, Effect, Layer, Semaphore } from "effect"
import { describeFailure, SshSetupFailed } from "#domain/errors"
import type { MachineRef } from "#domain/Machine"
import { childEnv } from "#core/childEnv"
import { Apps } from "#core/Opener"
import { Sandboxes } from "#core/Sandboxes"
import type { SshTarget } from "#core/SshConfig"
import { ChangeMachineState, LaunchMachine, ListApps, ListMachines, OpenMachine, PanelMessage, RefreshMachines } from "#panel/Panel"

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
          stderr: "inherit",
          env: childEnv()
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
    // keyboard must not look like a clean ssh exit. The state is per run.
    return terminal.withPermit(Effect.suspend(() => {
      let resumeError: unknown = undefined
      const resume = Effect.tryPromise(async () => await handoff.resume()).pipe(
        Effect.catch((error) => Effect.sync(() => (resumeError = error)))
      )
      // A suspend can fail half way, after it already detached the keyboard,
      // so a failed suspend also tries to resume.
      const suspend = Effect.tryPromise({
        try: async () => await handoff.suspend(),
        catch: (cause) => new SshSetupFailed({ ref, detail: `cannot free the terminal: ${String(cause)}` })
      }).pipe(Effect.tapError(() => resume))
      return Effect.acquireUseRelease(suspend, () => ssh, () => resume).pipe(
        Effect.flatMap((exitCode) =>
          resumeError === undefined
            ? Effect.succeed(exitCode)
            : Effect.fail(new SshSetupFailed({ ref, detail: `cannot restore the terminal: ${String(resumeError)}` }))
        )
      )
    }))
  }
  return { run }
}

// For the CLI: the terminal is already free.
export const SshRunnerPlain = Layer.sync(SshRunner)(() => makeSshRunner({}))

// For the panel: hand the terminal to ssh, then take it back.
export const SshRunnerOpenTui = (renderer: OT.CliRenderer) => {
  // A renderer that cannot give the keyboard back is useless. Close the panel
  // and say why. `async` also catches a synchronous throw from OpenTUI.
  const closeOnFailure = (step: string, action: () => Promise<void>) => async () => {
    try {
      await action()
    } catch (error) {
      if (!renderer.isDestroyed) renderer.destroy()
      process.stderr.write(`berth: could not ${step} the terminal: ${String(error)}\n`)
      throw error
    }
  }
  return Layer.sync(SshRunner)(() =>
    makeSshRunner({
      handoff: {
        suspend: closeOnFailure("free", () => renderer.suspend()),
        resume: closeOnFailure("restore", () => renderer.resume())
      }
    })
  )
}

export const ChangeMachineStateLive = ChangeMachineState.toLayer(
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

export const LaunchMachineLive = LaunchMachine.toLayer(
  Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    const apps = yield* Apps
    // Check first: a launch that cannot work must not wake the machine.
    return ({ provider, id, app }) =>
      Effect.gen(function*() {
        const ref = { provider, id }
        const opener = yield* apps.find(ref, app)
        yield* opener.check(ref)
        const target = yield* sandboxes.prepareSsh(ref)
        const next = yield* opener.open(ref, target)
        return { label: opener.label, next }
      }).pipe(
        Effect.match({
          onSuccess: ({ label, next }) => PanelMessage.SucceededLaunchMachine({ ref: { provider, id }, app: label, next }),
          onFailure: (failure) => PanelMessage.FailedLaunchMachine({ ref: { provider, id }, message: describeFailure(failure) })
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

const ListAppsLive = ListApps.toLayer(
  Effect.gen(function*() {
    const apps = yield* Apps
    return () => Effect.succeed(apps.list)
  })
)

const RefreshMachinesLive = RefreshMachines.toLayer(() => Effect.void)

// Every Command and query the panel issues. Needs Sandboxes, SshRunner and Apps.
export const commandLayers = Layer.mergeAll(
  ChangeMachineStateLive,
  OpenMachineLive,
  LaunchMachineLive,
  ListMachinesLive,
  ListAppsLive,
  RefreshMachinesLive
)
