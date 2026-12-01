#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { describeFailure, MachineNotFound } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { Sandboxes } from "#core/Sandboxes"
import { TerminalOpener } from "#core/Opener"
import { SandboxesLive, TerminalOpenerLive } from "../app/live.ts"
import { SshRunner, SshRunnerPlain } from "../tui/layers.ts"
import { runPanel } from "../tui/run.ts"
import { serveWeb } from "../web/serve.ts"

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
  {
    machine: Argument.String("machine").pipe(Argument.withDescription("Machine id or name")),
    where: Flag.Literals("in", ["here", "ghostty"]).pipe(
      Flag.withDescription("here: ssh in this terminal. ghostty: ssh in a new Ghostty window (macOS)"),
      Flag.withDefault("here")
    )
  },
  Effect.fn(function*({ machine, where }) {
    const sandboxes = yield* Sandboxes
    const runner = yield* SshRunner
    const snapshot = yield* sandboxes.listAll
    const found = snapshot.machines.find((m) => m.ref.id === machine) ??
      snapshot.machines.find((m) => m.name === machine)
    if (found === undefined) {
      for (const failure of snapshot.failures) yield* Console.error(`! ${failure.message}`)
      return yield* Effect.fail(new MachineNotFound({ ref: { provider: "boat", id: machine } }))
    }
    const opener = yield* TerminalOpener
    // A launch that cannot work must not wake the machine.
    if (where === "ghostty") yield* opener.check(found.ref)
    yield* Console.error(`opening ${found.name} (${found.ref.provider} ${found.ref.id})…`)
    const target = yield* sandboxes.prepareSsh(found.ref)
    if (where === "ghostty") {
      yield* opener.open(found.ref, target)
      return yield* Console.error(`opened ${found.name} in Ghostty`)
    }
    const exitCode = yield* runner.run(found.ref, target)
    // Scripts see what ssh returned.
    if (exitCode !== 0) {
      yield* Console.error(`ssh ended with exit ${exitCode}`)
      yield* Effect.sync(() => {
        process.exitCode = exitCode
      })
    }
  }, (effect) => effect.pipe(Effect.tapError((failure) => Console.error(describeFailure(failure)))))
).pipe(Command.withDescription("Wake a machine if needed and ssh into it, here or in a new Ghostty window"))

const web = Command.make(
  "web",
  {
    port: Flag.Int("port").pipe(Flag.withDescription("Port on 127.0.0.1"), Flag.withDefault(4519)),
    noOpen: Flag.Boolean("no-open").pipe(Flag.withDescription("Print the URL, do not open a browser"), Flag.withDefault(false))
  },
  ({ port, noOpen }) =>
    serveWeb({ port, open: !noOpen }).pipe(
      // A bad port or a build error is one line and exit 1, not a stack trace.
      Effect.catch((error) =>
        Effect.andThen(Console.error(`berth web: ${error.message}`), Effect.sync(() => {
          process.exitCode = 1
        }))
      )
    )
).pipe(Command.withDescription("The same panel in your browser, served on 127.0.0.1"))

const berth = Command.make("berth", {}, () => runPanel).pipe(
  Command.withDescription("One panel for your cloud sandboxes. Run with no command to open the panel."),
  Command.withSubcommands([list, open, web])
)

berth.pipe(
  Command.run({ version: "0.0.0" }),
  Effect.provide(Layer.mergeAll(SandboxesLive, SshRunnerPlain, TerminalOpenerLive).pipe(Layer.provideMerge(BunServices.layer))),
  BunRuntime.runMain
)
