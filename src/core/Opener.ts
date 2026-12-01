import { Context, Effect } from "effect"
import { OpenFailed } from "#domain/errors"
import type { MachineRef } from "#domain/Machine"
import type { SshTarget } from "./SshConfig.ts"

// Opens an ssh session in a new window of a terminal app. The panel keeps the
// current terminal, so many sessions can run at once.
export class TerminalOpener extends Context.Service<TerminalOpener, {
  readonly open: (ref: MachineRef, target: SshTarget) => Effect.Effect<void, OpenFailed>
}>()("berth/TerminalOpener") {}

// macOS cannot start Ghostty from its CLI, so `open -na` asks for a new instance.
// Ghostty runs the words after `-e` as one argv, with no shell in between.
export const makeGhosttyOpener = (options: {
  readonly launcher?: string
  readonly platform?: string
  readonly findSsh?: () => string | null
}): TerminalOpener["Service"] => {
  const launcher = options.launcher ?? "/usr/bin/open"
  const platform = options.platform ?? process.platform
  const findSsh = options.findSsh ?? (() => Bun.which("ssh"))

  const open = (ref: MachineRef, target: SshTarget) =>
    Effect.gen(function*() {
      const fail = (detail: string) => Effect.fail(new OpenFailed({ ref, app: "Ghostty", detail }))
      if (platform !== "darwin") return yield* fail("the Ghostty opener needs macOS")
      // The new window does not get this PATH, so pass the full path of the ssh berth would use.
      const ssh = findSsh()
      if (ssh === null) return yield* fail("no ssh in PATH")
      const argv = [launcher, "-na", "Ghostty", "--args", "-e", ssh, "-F", target.configFile, target.alias]
      const result = yield* Effect.acquireUseRelease(
        Effect.try({
          try: () => Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe" }),
          catch: (cause) => new OpenFailed({ ref, app: "Ghostty", detail: `cannot start ${launcher}: ${String(cause)}` })
        }),
        (proc) =>
          Effect.promise(async () => {
            const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
            return { code, stderr: stderr.trim() }
          }),
        (proc) =>
          Effect.sync(() => {
            if (proc.exitCode === null) proc.kill()
          })
      )
      if (result.code !== 0) return yield* fail(result.stderr === "" ? `open exited with ${result.code}` : result.stderr)
    })

  return { open }
}
