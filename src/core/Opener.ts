import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Context, Effect } from "effect"
import { OpenFailed } from "#domain/errors"
import type { MachineRef } from "#domain/Machine"
import type { SshTarget } from "./SshConfig.ts"

// Opens an ssh session in a new window of a terminal app. The panel keeps the
// current terminal, so many sessions can run at once.
export class TerminalOpener extends Context.Service<TerminalOpener, {
  // Fails when a launch cannot work. Run it before a machine wakes.
  readonly check: (ref: MachineRef) => Effect.Effect<void, OpenFailed>
  readonly open: (ref: MachineRef, target: SshTarget) => Effect.Effect<void, OpenFailed>
}>()("berth/TerminalOpener") {}

// macOS cannot start Ghostty from its CLI, so `open -na` asks for a new instance.
// Ghostty runs the words after `-e` as one argv, with no shell in between.
export const makeGhosttyOpener = (options: {
  readonly launcher?: string
  readonly platform?: string
  readonly hasApp?: () => boolean
  readonly findSsh?: () => string | null
}): TerminalOpener["Service"] => {
  const launcher = options.launcher ?? "/usr/bin/open"
  const platform = options.platform ?? process.platform
  const findSsh = options.findSsh ?? (() => Bun.which("ssh"))
  // The two places where a macOS app is normally installed.
  const hasApp = options.hasApp ??
    (() => ["/Applications", join(homedir(), "Applications")].some((dir) => existsSync(join(dir, "Ghostty.app"))))

  const failure = (ref: MachineRef, detail: string) => new OpenFailed({ ref, app: "Ghostty", detail })

  // The new window does not get this PATH, so pass the full path of the ssh berth would use.
  const resolveSsh = (ref: MachineRef) =>
    Effect.suspend(() => {
      if (platform !== "darwin") return Effect.fail(failure(ref, "the Ghostty opener needs macOS"))
      if (!hasApp()) return Effect.fail(failure(ref, "Ghostty is not installed in /Applications or ~/Applications"))
      const ssh = findSsh()
      return ssh === null ? Effect.fail(failure(ref, "no ssh in PATH")) : Effect.succeed(ssh)
    })

  const open = (ref: MachineRef, target: SshTarget) =>
    Effect.gen(function*() {
      const ssh = yield* resolveSsh(ref)
      const argv = [
        launcher,
        "-na",
        "Ghostty",
        "--args",
        // A user config with initial-window = false would open no window.
        "--initial-window=true",
        "-e",
        ssh,
        "-F",
        target.configFile,
        target.alias
      ]
      // Killing `open` cannot take back a request macOS already accepted, so
      // `open` always runs to the end. A cancel only stops what comes before it.
      const result = yield* Effect.uninterruptible(Effect.acquireUseRelease(
        Effect.try({
          try: () => Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" }),
          catch: (cause) => failure(ref, `cannot start ${launcher}: ${String(cause)}`)
        }),
        (proc) =>
          Effect.tryPromise({
            try: async () => {
              const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
              return { code, stderr: stderr.trim() }
            },
            catch: (cause) => failure(ref, `cannot read the result of ${launcher}: ${String(cause)}`)
          }),
        (proc) =>
          Effect.sync(() => {
            if (proc.exitCode === null) proc.kill()
          })
      ))
      if (result.code !== 0) {
        return yield* Effect.fail(failure(ref, result.stderr === "" ? `open exited with ${result.code}` : result.stderr))
      }
    })

  return { check: (ref) => Effect.asVoid(resolveSsh(ref)), open }
}
