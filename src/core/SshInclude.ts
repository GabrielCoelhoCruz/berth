// `berth setup ssh`: one Include line in ~/.ssh/config, so apps that read only
// that file (T3 Code, VS Code, plain `ssh`) can see the hosts berth writes.
import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { SshIncludeFailed } from "#domain/errors"

const patternFor = (dir: string) => `${dir}/*.conf`

// `~/.ssh/berth/*.conf` when the directory is under home: easier to read.
export const includeLineFor = (dir: string, home: string): string => {
  const pattern = patternFor(dir)
  const short = pattern.startsWith(`${home}/`) ? `~/${pattern.slice(home.length + 1)}` : pattern
  return /\s/.test(short) ? `Include "${short}"` : `Include ${short}`
}

// ssh config arguments: words, or "quoted words".
const words = (text: string): Array<string> => [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)

// True when an Include of the berth directory applies to every host: before
// the first Host block, or after `Host *` or `Match all`.
export const hasInclude = (config: string, dir: string, home: string): boolean => {
  const wanted = patternFor(dir)
  const expand = (arg: string) => (arg.startsWith("~/") ? `${home}/${arg.slice(2)}` : arg)
  let everyHost = true
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === "" || line.startsWith("#")) continue
    const match = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line)
    if (match === null) continue
    const keyword = match[1]!.toLowerCase()
    const args = words(match[2]!)
    if (keyword === "host") everyHost = args.length === 1 && args[0] === "*"
    else if (keyword === "match") everyHost = args.length === 1 && args[0]!.toLowerCase() === "all"
    else if (keyword === "include" && everyHost && args.some((arg) => expand(arg) === wanted)) return true
  }
  return false
}

// ssh reads the first value it finds, and an Include below a Host block
// belongs to that host, so the Include goes at the top.
export const addInclude = (config: string, dir: string, home: string): string =>
  [
    "# Added by berth: lets T3 Code and other apps see berth machines. Delete these two lines to undo.",
    includeLineFor(dir, home),
    "",
    config
  ].join("\n")

export class SshInclude extends Context.Service<SshInclude, {
  readonly configured: Effect.Effect<boolean>
  readonly install: Effect.Effect<"added" | "already", SshIncludeFailed>
}>()("berth/SshInclude") {
  static readonly layer = (options: { readonly home: string; readonly dir: string }) =>
    Layer.effect(
      SshInclude,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = path.resolve(options.home)
        const dir = path.resolve(options.dir)
        const sshDir = path.join(home, ".ssh")
        const configFile = path.join(sshDir, "config")
        const fail = (detail: string) => Effect.mapError(() => new SshIncludeFailed({ file: configFile, detail }))

        const read = fs.exists(configFile).pipe(
          Effect.flatMap((exists) => (exists ? fs.readFileString(configFile) : Effect.succeed(""))),
          fail("cannot read it")
        )

        const configured = read.pipe(
          Effect.map((text) => hasInclude(text, dir, home)),
          Effect.orElseSucceed(() => false)
        )

        const install = Effect.gen(function*() {
          const text = yield* read
          if (hasInclude(text, dir, home)) return "already" as const
          if (!(yield* fs.exists(sshDir).pipe(fail(`cannot read ${sshDir}`)))) {
            yield* fs.makeDirectory(sshDir, { mode: 0o700 }).pipe(fail(`cannot create ${sshDir}`))
            yield* fs.chmod(sshDir, 0o700).pipe(fail(`cannot set the mode of ${sshDir}`))
          }
          // A dotfiles symlink stays a symlink: write to the file it points at.
          const exists = yield* fs.exists(configFile).pipe(fail("cannot read it"))
          const real = exists ? yield* fs.realPath(configFile).pipe(fail("cannot follow it")) : configFile
          const mode = exists ? (yield* fs.stat(real).pipe(fail("cannot read its mode"))).mode & 0o777 : 0o600
          // Write a temporary file, then rename it, so ssh never reads half a file.
          const temp = `${real}.berth-${process.pid}.tmp`
          yield* fs.writeFileString(temp, addInclude(text, dir, home), { mode }).pipe(
            Effect.andThen(fs.chmod(temp, mode)),
            Effect.andThen(fs.rename(temp, real)),
            Effect.tapError(() => Effect.ignore(fs.remove(temp))),
            fail("cannot write it")
          )
          return "added" as const
        })

        return { configured, install }
      })
    )
}
