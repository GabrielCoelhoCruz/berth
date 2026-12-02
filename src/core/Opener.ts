// The apps that can open an ssh session to a machine: terminals (a new window
// runs ssh) and T3 Code (it connects to an SSH host by itself). berth lists the
// ones installed here; apps.json adds any other app as a command.
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Context, Duration, Effect, Option, Schema } from "effect"
import type { AppInfo } from "#domain/App"
import { OpenFailed } from "#domain/errors"
import type { MachineRef } from "#domain/Machine"
import { childEnv } from "./childEnv.ts"
import { sshArgs, type SshTarget } from "./SshConfig.ts"

export interface AppOpener {
  readonly id: string
  readonly label: string
  // Fails when an open cannot work. Run it before a machine wakes.
  readonly check: (ref: MachineRef) => Effect.Effect<void, OpenFailed>
  // Succeeds with the step the user still has to do in the app, or null.
  readonly open: (ref: MachineRef, target: SshTarget) => Effect.Effect<string | null, OpenFailed>
}

// An opener that can tell whether its app is on this computer.
export interface DetectableApp extends AppOpener {
  readonly installed: () => boolean
}

export class Apps extends Context.Service<Apps, {
  // Installed apps, the preferred one first.
  readonly list: ReadonlyArray<AppInfo>
  // Lines about apps.json entries that berth could not use.
  readonly problems: ReadonlyArray<string>
  readonly find: (ref: MachineRef, id: string) => Effect.Effect<AppOpener, OpenFailed>
}>()("berth/Apps") {}

export const makeApps = (options: {
  readonly apps: ReadonlyArray<DetectableApp>
  readonly preferred: string | undefined
  readonly problems: ReadonlyArray<string>
}): Apps["Service"] => {
  const installed = options.apps.filter((app) => app.installed())
  const ordered = [
    ...installed.filter((app) => app.id === options.preferred),
    ...installed.filter((app) => app.id !== options.preferred)
  ]
  return {
    list: ordered.map(({ id, label }) => ({ id, label })),
    problems: options.problems,
    find: (ref, id) => {
      const app = ordered.find((a) => a.id === id)
      if (app !== undefined) return Effect.succeed(app)
      const names = ordered.map((a) => a.id).join(", ")
      return Effect.fail(new OpenFailed({ ref, app: id, detail: `not installed here; installed: ${names === "" ? "none" : names}` }))
    }
  }
}

// One shell word. The single quote is the only character it must handle.
export const shellQuote = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

const sshCommand = (ssh: string, target: SshTarget) =>
  [ssh, ...sshArgs(target)].map((word) => (word === "-F" ? word : shellQuote(word))).join(" ")

// `open` and `osascript` end when macOS has done the work. macOS may first
// ask the user for permission, so they get time to answer.
const DEFAULT_WAIT = Duration.seconds(60)

// osascript's error when the user refused Automation for the app that runs berth.
const NOT_AUTHORIZED = "-1743"

const STDERR_LIMIT = 64 * 1024

// How long to wait for a launcher:
// - wait: it must exit with 0 within this time, or the open failed.
// - grace: a launcher still running after this time is the app itself (a
//   terminal from apps.json that runs in the foreground), so the open is done.
type Wait = { readonly wait: Duration.Input } | { readonly grace: Duration.Input }

// Starts a launcher and waits for it. An interrupt (Esc) kills a launcher that
// is still running; a window macOS already accepted may still appear, and the
// panel says so.
const launch = (
  fail: (detail: string) => OpenFailed,
  argv: ReadonlyArray<string>,
  options: { readonly stdin?: string } & Wait
): Effect.Effect<void, OpenFailed> =>
  Effect.suspend(() => {
    // A detached app keeps running after berth is done with it.
    let detached = false
    return Effect.acquireUseRelease(
      Effect.try({
        try: () =>
          Bun.spawn([...argv], {
            stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
            env: childEnv(),
            stdout: "ignore",
            stderr: "pipe"
          }),
        catch: (cause) => fail(`cannot start ${argv[0]}: ${String(cause)}`)
      }),
      (proc) =>
        Effect.gen(function*() {
          // Read stderr with a reader berth can cancel: an open read keeps Bun
          // running, and a detached app may never close its stderr.
          const reader = proc.stderr.getReader()
          const chunks: Array<Uint8Array> = []
          let size = 0
          const drained = (async () => {
            try {
              for (;;) {
                const { value, done } = await reader.read()
                if (done) return
                // Keep the start of the message; a noisy launcher cannot fill memory.
                if (size < STDERR_LIMIT) chunks.push(value)
                size += value.length
              }
            } catch {
              // Cancelled.
            }
          })()
          const stopReading = Effect.sync(() => void reader.cancel().catch(() => {}))
          const limit = "grace" in options ? options.grace : options.wait
          const exited = yield* Effect.promise(() => proc.exited).pipe(Effect.timeoutOption(limit))
          if (Option.isNone(exited)) {
            yield* stopReading
            if ("grace" in options) {
              detached = true
              proc.unref()
              return
            }
            return yield* Effect.fail(fail(
              `macOS did not answer in ${Duration.format(Duration.fromInputUnsafe(limit))}; it may be asking for permission in a dialog`
            ))
          }
          // A child of the launcher can keep stderr open, so the read has its own limit.
          yield* Effect.promise(() => drained).pipe(Effect.timeoutOption("1 second"))
          yield* stopReading
          if (exited.value === 0) return
          const text = Buffer.concat(chunks).subarray(0, STDERR_LIMIT).toString("utf8").trim()
          if (text.includes(NOT_AUTHORIZED)) {
            return yield* Effect.fail(fail(
              "macOS does not let the app that runs berth control it; allow it in System Settings > Privacy & Security > Automation"
            ))
          }
          return yield* Effect.fail(fail(text === "" ? `${argv[0]} exited with ${exited.value}` : text))
        }),
      (proc) =>
        Effect.sync(() => {
          if (!detached && proc.exitCode === null) proc.kill()
        })
    )
  })

interface MacOptions {
  readonly platform?: string
  // How long macOS may take, a permission dialog included.
  readonly waitAtMost?: Duration.Input
  readonly hasApp?: () => boolean
  readonly findSsh?: () => string | null
}

// The two places where a macOS app is normally installed.
const APP_DIRS = () => ["/Applications", join(homedir(), "Applications")]

// A new window does not get this PATH, so the window gets the full path of ssh.
const macTerminal = (
  id: string,
  label: string,
  options: MacOptions,
  defaultHasApp: () => boolean,
  run: (fail: (detail: string) => OpenFailed, ssh: string, target: SshTarget) => Effect.Effect<void, OpenFailed>
): DetectableApp => {
  const platform = options.platform ?? process.platform
  const findSsh = options.findSsh ?? (() => Bun.which("ssh"))
  const hasApp = options.hasApp ?? defaultHasApp
  const failure = (ref: MachineRef) => (detail: string) => new OpenFailed({ ref, app: label, detail })
  const resolveSsh = (ref: MachineRef) =>
    Effect.suspend(() => {
      if (platform !== "darwin") return Effect.fail(failure(ref)(`the ${label} opener needs macOS`))
      if (!hasApp()) return Effect.fail(failure(ref)(`${label} is not installed in /Applications or ~/Applications`))
      const ssh = findSsh()
      return ssh === null ? Effect.fail(failure(ref)("no ssh in PATH")) : Effect.succeed(ssh)
    })
  return {
    id,
    label,
    installed: () => platform === "darwin" && hasApp(),
    check: (ref) => Effect.asVoid(resolveSsh(ref)),
    open: (ref, target) =>
      resolveSsh(ref).pipe(
        Effect.flatMap((ssh) => run(failure(ref), ssh, target)),
        Effect.as(null)
      )
  }
}

// macOS cannot start Ghostty from its CLI, so `open -na` asks for a new instance.
// Ghostty runs the words after `-e` as one argv, with no shell in between.
export const makeGhosttyOpener = (options: MacOptions & { readonly launcher?: string }): DetectableApp =>
  macTerminal(
    "ghostty",
    "Ghostty",
    options,
    () => APP_DIRS().some((dir) => existsSync(join(dir, "Ghostty.app"))),
    (fail, ssh, target) =>
      launch(fail, [
        options.launcher ?? "/usr/bin/open",
        "-na",
        "Ghostty",
        "--args",
        // A user config with initial-window = false would open no window.
        "--initial-window=true",
        "-e",
        ssh,
        ...sshArgs(target)
      ], { wait: options.waitAtMost ?? DEFAULT_WAIT })
  )

// AppleScript string: escape \ and ".
const appleString = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`

// Terminal.app runs a shell command line, so each word is shell quoted. The
// script goes through stdin: argv is visible to every user in `ps`.
export const makeTerminalAppOpener = (options: MacOptions & { readonly osascript?: string }): DetectableApp =>
  macTerminal(
    "terminal",
    "Terminal",
    options,
    () => existsSync("/System/Applications/Utilities/Terminal.app"),
    (fail, ssh, target) =>
      launch(fail, [options.osascript ?? "/usr/bin/osascript", "-"], {
        stdin: [
          "tell application \"Terminal\"",
          "  activate",
          `  do script ${appleString(sshCommand(ssh, target))}`,
          "end tell",
          ""
        ].join("\n"),
        wait: options.waitAtMost ?? DEFAULT_WAIT
      })
  )

// T3 Code connects to an SSH host by itself and installs its server there. It
// reads only ~/.ssh/config, so a machine berth writes a config for needs the
// Include from `berth setup ssh`.
// It has no link that picks a host, so berth opens the app and says which host.
export const T3_CODE_BUNDLE = "com.t3tools.t3code"

export const makeT3CodeOpener = (options: {
  readonly platform?: string
  readonly hasApp?: () => boolean
  readonly launcher?: string
  readonly includeConfigured: Effect.Effect<boolean>
}): DetectableApp => {
  const label = "T3 Code"
  const platform = options.platform ?? process.platform
  // Stable and Nightly have the same bundle id and different names.
  const hasApp = options.hasApp ??
    (() =>
      APP_DIRS().some((dir) => {
        try {
          return readdirSync(dir).some((name) => /^T3 Code.*\.app$/.test(name))
        } catch {
          return false
        }
      }))
  const fail = (ref: MachineRef) => (detail: string) => new OpenFailed({ ref, app: label, detail })
  const check = (ref: MachineRef) =>
    Effect.gen(function*() {
      if (platform !== "darwin") return yield* Effect.fail(fail(ref)("the T3 Code opener needs macOS"))
      if (!hasApp()) return yield* Effect.fail(fail(ref)("T3 Code is not installed in /Applications or ~/Applications"))
      // A host from your own ssh config is already in the file T3 Code reads.
      if (ref.provider !== "ssh" && !(yield* options.includeConfigured)) {
        return yield* Effect.fail(fail(ref)("T3 Code reads only ~/.ssh/config; run `berth setup ssh` once"))
      }
    })
  return {
    id: "t3code",
    label,
    installed: () => platform === "darwin" && hasApp(),
    check,
    open: (ref, target) =>
      check(ref).pipe(
        Effect.andThen(launch(fail(ref), [options.launcher ?? "/usr/bin/open", "-b", T3_CODE_BUNDLE], { wait: DEFAULT_WAIT })),
        Effect.as(`in T3 Code, add an SSH environment and pick ${target.alias}`)
      )
  }
}

// An app from apps.json: a program and its arguments, with placeholders.
export interface CommandSpec {
  readonly id: string
  readonly label: string
  readonly argv: ReadonlyArray<string>
}

const isExecutable = (file: string) => {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

export const makeCommandOpener = (
  spec: CommandSpec,
  options: { readonly findSsh?: () => string | null; readonly grace?: Duration.Input } = {}
): DetectableApp => {
  const findSsh = options.findSsh ?? (() => Bun.which("ssh"))
  const program = spec.argv[0]!
  const fail = (ref: MachineRef) => (detail: string) => new OpenFailed({ ref, app: spec.label, detail })
  const resolveSsh = (ref: MachineRef) =>
    Effect.suspend(() => {
      if (!isExecutable(program)) return Effect.fail(fail(ref)(`${program} is not an executable file`))
      const ssh = findSsh()
      return ssh === null ? Effect.fail(fail(ref)("no ssh in PATH")) : Effect.succeed(ssh)
    })
  return {
    id: spec.id,
    label: spec.label,
    installed: () => isExecutable(program),
    check: (ref) => Effect.asVoid(resolveSsh(ref)),
    open: (ref, target) =>
      resolveSsh(ref).pipe(
        Effect.flatMap((ssh) => {
          const values: Record<string, string> = { ssh, alias: target.alias, command: sshCommand(ssh, target) }
          // `{target}` alone is the ssh arguments (`-F <config> <alias>` or `<alias>`);
          // the other placeholders fill in inside any argument.
          const argv = spec.argv.flatMap((arg) =>
            arg === "{target}"
              ? sshArgs(target)
              : [arg.replace(/\{(ssh|alias|command)\}/g, (_, name: string) => values[name]!)]
          )
          return launch(fail(ref), argv, { grace: options.grace ?? Duration.seconds(3) })
        }),
        Effect.as(null)
      )
  }
}

const SpecSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  argv: Schema.Array(Schema.String)
})
const FileSchema = Schema.Struct({ apps: Schema.Array(Schema.Unknown) })

const SAFE_APP_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

// Reads apps.json. A bad entry is one problem line and is left out; the other
// entries still work.
export const appsFromConfig = (
  text: string,
  options: { readonly file: string; readonly reserved: ReadonlyArray<string> }
): { readonly specs: ReadonlyArray<CommandSpec>; readonly problems: ReadonlyArray<string> } => {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (error) {
    return { specs: [], problems: [`${options.file}: not valid JSON (${String(error)})`] }
  }
  const file = Schema.decodeUnknownOption(FileSchema)(json)
  if (Option.isNone(file)) return { specs: [], problems: [`${options.file}: needs {"apps": [...]}`] }
  const specs: Array<CommandSpec> = []
  const problems: Array<string> = []
  file.value.apps.forEach((entry, index) => {
    const where = `${options.file}: app ${index + 1}`
    const spec = Schema.decodeUnknownOption(SpecSchema)(entry)
    if (Option.isNone(spec)) return problems.push(`${where}: needs id, label and argv (strings)`)
    const { id, label, argv } = spec.value
    if (!SAFE_APP_ID.test(id)) return problems.push(`${where}: id "${id}" must be lowercase letters, digits and -`)
    if ([...options.reserved, ...specs.map((s) => s.id)].includes(id)) return problems.push(`${where}: id "${id}" is taken`)
    if (label.trim() === "" || label.length > 32) return problems.push(`${where}: label must be 1 to 32 characters`)
    if (argv.length === 0 || !argv[0]!.startsWith("/")) return problems.push(`${where}: argv[0] must be an absolute path`)
    specs.push({ id, label, argv })
  })
  return { specs, problems }
}
