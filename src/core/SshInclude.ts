// `berth setup ssh`: one Include line in ~/.ssh/config, so apps that read only
// that file (T3 Code, VS Code, plain `ssh`) can see the hosts berth writes.
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { SshIncludeFailed } from "#domain/errors"
import { checkPrivateDir } from "./PrivateDir.ts"

// Only berth's own files (SshConfig names them berth-<provider>-<id>.conf), so
// another .conf in the directory cannot change one of your aliases.
const patternFor = (dir: string) => `${dir}/berth-*.conf`

// Characters an ssh config line cannot hold in a path: OpenSSH has no escape
// for a double quote, and expands % and ${...}; T3 Code skips [ patterns.
const UNSAFE_DIR = /["\\%$[\u0000-\u001f]/

// `~/.ssh/berth/berth-*.conf` when the directory is under home: easier to read.
// A space or a ' needs double quotes: OpenSSH reads a bare ' as a quote.
export const includeLineFor = (dir: string, home: string): string => {
  const pattern = patternFor(dir)
  const short = pattern.startsWith(`${home}/`) ? `~/${pattern.slice(home.length + 1)}` : pattern
  return /[\s']/.test(short) ? `Include "${short}"` : `Include ${short}`
}

// One ssh config line: `Keyword args` or `Keyword=args`, the keyword in lower
// case, the arguments split into words, "quoted" or 'quoted'. A word that
// starts with # starts a comment, as in OpenSSH. Null for a blank line or a comment.
export const parseConfigLine = (raw: string): { readonly keyword: string; readonly args: Array<string> } | null => {
  const line = raw.trim()
  if (line === "" || line.startsWith("#")) return null
  const match = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line)
  if (match === null) return { keyword: line.toLowerCase(), args: [] }
  const args: Array<string> = []
  for (const word of match[2]!.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    if (word[3]?.startsWith("#")) break
    args.push(word[1] ?? word[2] ?? word[3]!)
  }
  return { keyword: match[1]!.toLowerCase(), args }
}

// True when the berth Include is the first thing ssh reads: only comments and
// blank lines above it, and first on its line. ssh keeps the first value it
// reads, so a setting above it (`StrictHostKeyChecking no` under `Host *`, or
// in another included file) would win over the berth file.
export const hasInclude = (config: string, dir: string, home: string): boolean => {
  const wanted = patternFor(dir)
  const expand = (arg: string) => (arg.startsWith("~/") ? `${home}/${arg.slice(2)}` : arg)
  for (const raw of config.split(/\r?\n/)) {
    const line = parseConfigLine(raw)
    if (line === null) continue
    return line.keyword === "include" && line.args[0] !== undefined && expand(line.args[0]) === wanted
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
          if (UNSAFE_DIR.test(dir)) {
            return yield* Effect.fail(new SshIncludeFailed({ file: configFile, detail: `BERTH_SSH_DIR ${JSON.stringify(dir)} has a character ssh config cannot hold` }))
          }
          // Another user who can write to the directory could drop a berth-*.conf there.
          const checked = yield* checkPrivateDir(dir).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            fail(`cannot read ${dir}`)
          )
          if (checked._tag === "Unsafe") {
            return yield* Effect.fail(new SshIncludeFailed({ file: configFile, detail: `${checked.problem}, or set BERTH_SSH_DIR to a private directory` }))
          }
          // A dotfiles symlink to a file that is not there yet: berth must not replace the link.
          const link = yield* fs.lstat(configFile).pipe(Effect.option)
          if (Option.isSome(link) && link.value.type === "SymbolicLink" && !(yield* fs.exists(configFile).pipe(fail("cannot read it")))) {
            return yield* Effect.fail(new SshIncludeFailed({ file: configFile, detail: "it is a symlink to a missing file; create that file first" }))
          }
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
