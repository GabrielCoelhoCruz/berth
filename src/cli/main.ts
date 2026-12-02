#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { describeFailure } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { Sandboxes } from "#core/Sandboxes"
import { Apps } from "#core/Opener"
import { SshInclude } from "#core/SshInclude"
import { NO_MACHINES } from "#panel/Panel"
import { AppsLive, SandboxesLive, SshIncludeLive } from "../app/live.ts"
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
      if (snapshot.machines.length === 0 && snapshot.failures.length === 0) yield* Console.error(NO_MACHINES)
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
    where: Flag.String("in").pipe(
      Flag.withDescription("here: ssh in this terminal. Or an app id from `berth apps`, such as ghostty or t3code"),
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
      yield* Console.error(`${machine}: no machine has this id or name; \`berth list\` shows them`)
      return yield* Effect.sync(() => {
        process.exitCode = 1
      })
    }
    // A launch that cannot work must not wake the machine.
    const opener = where === "here" ? null : yield* (yield* Apps).find(found.ref, where)
    if (opener !== null) yield* opener.check(found.ref)
    yield* Console.error(`opening ${found.name} (${found.ref.provider} ${found.ref.id})…`)
    const target = yield* sandboxes.prepareSsh(found.ref)
    if (opener !== null) {
      const next = yield* opener.open(found.ref, target)
      return yield* Console.error(next === null ? `opened ${found.name} in ${opener.label}` : `${found.name} is ready; ${next}`)
    }
    const exitCode = yield* runner.run(found.ref, target)
    // Scripts see what ssh returned.
    if (exitCode !== 0) {
      yield* Console.error(`ssh ended with exit ${exitCode}`)
      yield* Effect.sync(() => {
        process.exitCode = exitCode
      })
    }
  }, (effect) =>
    // The line says why; exit 1 without a stack trace.
    effect.pipe(Effect.catch((failure) =>
      Effect.andThen(Console.error(describeFailure(failure)), Effect.sync(() => {
        process.exitCode = 1
      }))
    )))
).pipe(Command.withDescription("Wake a machine if needed and ssh into it, here or in an app"))

const apps = Command.make(
  "apps",
  {},
  Effect.fn(function*() {
    const found = yield* Apps
    for (const [i, app] of found.list.entries()) yield* Console.log(`${app.id.padEnd(12)} ${app.label}${i === 0 ? "  (default)" : ""}`)
    if (found.list.length === 0) yield* Console.error("no app found; berth knows Ghostty, Terminal and T3 Code on macOS, and apps.json")
    for (const problem of found.problems) yield* Console.error(`! ${problem}`)
  })
).pipe(Command.withDescription("List the apps that can open a machine; BERTH_APP picks the default"))

const setupSsh = Command.make(
  "ssh",
  {},
  Effect.fn(function*() {
    const include = yield* SshInclude
    const result = yield* include.install
    yield* Console.error(
      result === "added"
        ? "added one Include line to the top of ~/.ssh/config; T3 Code and plain ssh now see berth machines"
        : "~/.ssh/config already includes the berth machines"
    )
  }, (effect) =>
    effect.pipe(Effect.catch((failure) =>
      Effect.andThen(Console.error(`berth setup ssh: cannot change ${failure.file} (${failure.detail})`), Effect.sync(() => {
        process.exitCode = 1
      }))
    )))
).pipe(Command.withDescription("Add one Include line to ~/.ssh/config, so T3 Code and other apps can reach berth machines"))

const setup = Command.make("setup").pipe(
  Command.withDescription("One-time setup steps"),
  Command.withSubcommands([setupSsh])
)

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
  Command.withDescription("One panel for your dev machines: ssh hosts and cloud sandboxes. Run with no command to open the panel."),
  Command.withSubcommands([list, open, apps, web, setup])
)

berth.pipe(
  Command.run({ version: "0.1.0" }),
  Effect.provide(Layer.mergeAll(SandboxesLive, SshRunnerPlain, AppsLive, SshIncludeLive).pipe(Layer.provideMerge(BunServices.layer))),
  BunRuntime.runMain
)
