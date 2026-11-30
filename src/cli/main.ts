#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { describeFailure, MachineNotFound } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { Sandboxes } from "#core/Sandboxes"
import { SandboxesLive } from "../app/live.ts"
import { SshRunner, SshRunnerPlain } from "../tui/layers.ts"
import { runPanel } from "../tui/run.ts"

const row = (m: Machine) =>
  [m.ref.provider.padEnd(9), m.ref.id.padEnd(14), m.status.padEnd(9), m.providerState.padEnd(12), m.name].join(" ")

const list = Command.make(
  "list",
  { json: Flag.Boolean("json").pipe(Flag.withDescription("Print JSON"), Flag.withDefault(false)) },
  Effect.fn(function*({ json }) {
    const sandboxes = yield* Sandboxes
    const snapshot = yield* sandboxes.listAll
    if (json) {
      yield* Console.log(JSON.stringify(snapshot, null, 2))
    } else {
      for (const machine of snapshot.machines) yield* Console.log(row(machine))
      for (const failure of snapshot.failures) yield* Console.error(`! ${failure.message}`)
    }
    // Every provider failed: the lines above say why, so exit 1 without a stack trace.
    if (snapshot.failures.length > 0 && snapshot.machines.length === 0) {
      yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
  })
).pipe(Command.withDescription("List the machines of every provider"), Command.withAlias("ls"))

const open = Command.make(
  "open",
  { machine: Argument.String("machine").pipe(Argument.withDescription("Machine id or name")) },
  Effect.fn(function*({ machine }) {
    const sandboxes = yield* Sandboxes
    const runner = yield* SshRunner
    const snapshot = yield* sandboxes.listAll
    const found = snapshot.machines.find((m) => m.ref.id === machine) ??
      snapshot.machines.find((m) => m.name === machine)
    if (found === undefined) {
      for (const failure of snapshot.failures) yield* Console.error(`! ${failure.message}`)
      return yield* Effect.fail(new MachineNotFound({ ref: { provider: "boat", id: machine } }))
    }
    yield* Console.error(`opening ${found.name} (${found.ref.provider} ${found.ref.id})…`)
    const target = yield* sandboxes.prepareSsh(found.ref)
    const exitCode = yield* runner.run(found.ref, target)
    // Scripts see what ssh returned.
    if (exitCode !== 0) {
      yield* Console.error(`ssh ended with exit ${exitCode}`)
      yield* Effect.sync(() => {
        process.exitCode = exitCode
      })
    }
  }, (effect) => effect.pipe(Effect.tapError((failure) => Console.error(describeFailure(failure)))))
).pipe(Command.withDescription("Wake a machine if needed and ssh into it here"))

const berth = Command.make("berth", {}, () => runPanel).pipe(
  Command.withDescription("One panel for your cloud sandboxes. Run with no command to open the panel."),
  Command.withSubcommands([list, open])
)

berth.pipe(
  Command.run({ version: "0.0.0" }),
  Effect.provide(Layer.mergeAll(SandboxesLive, SshRunnerPlain).pipe(Layer.provideMerge(BunServices.layer))),
  BunRuntime.runMain
)
