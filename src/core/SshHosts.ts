// The ssh hosts provider: each concrete Host alias in ~/.ssh/config, and in the
// files it includes, is a machine. berth cannot wake or stop these machines;
// ssh reaches them with your own config, so jump hosts and keys keep working.
import { Effect, FileSystem, Path } from "effect"
import { ActionNotAllowed, MachineNotFound } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import type { ProviderShape } from "./Provider.ts"
import { parseConfigLine } from "./SshInclude.ts"

// OpenSSH stops at 16 nested Include files. A loop stops here too.
const MAX_DEPTH = 16

const GLOB = /[*?[]/

// An alias that ssh gets as one plain argument: no pattern (* ? !), no quote or
// space, no leading "-" (an option), and no "@" (ssh reads user@host).
const SAFE_ALIAS = /^[A-Za-z0-9_.:+][A-Za-z0-9_.:+-]*$/

// The files an Include argument names. A glob gives its matches in sorted
// order, as OpenSSH reads them. The fixed part of the path is not scanned, so
// a symlink in it (macOS /var, a dotfiles link) works.
const filesFor = (pattern: string): Array<string> => {
  if (!GLOB.test(pattern)) return [pattern]
  const parts = pattern.split("/")
  const firstGlob = parts.findIndex((part) => GLOB.test(part))
  const base = parts.slice(0, firstGlob).join("/") || "/"
  try {
    // OpenSSH uses glob(3), where ** is the same as *: one folder level.
    const glob = new Bun.Glob(parts.slice(firstGlob).join("/").replace(/\*\*+/g, "*"))
    return [...glob.scanSync({ cwd: base, absolute: true, onlyFiles: true, followSymlinks: true })].sort()
  } catch {
    // The fixed part does not exist.
    return []
  }
}

// Every alias, once, in the order ssh reads them. A file berth cannot read has no hosts.
export const readHostAliases = (options: { readonly home: string }) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sshDir = path.join(options.home, ".ssh")
    // OpenSSH reads a relative Include path from ~/.ssh.
    const resolve = (arg: string) =>
      arg.startsWith("~/")
        ? path.join(options.home, arg.slice(2))
        : path.isAbsolute(arg)
        ? arg
        : path.join(sshDir, arg)
    const aliases: Array<string> = []
    // A file that two Includes name is read once, so a loop cannot multiply the reads.
    const read = new Set<string>()

    const readFile = (file: string, depth: number): Effect.Effect<void> =>
      Effect.gen(function*() {
        if (depth > MAX_DEPTH || read.has(file)) return
        read.add(file)
        const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
        // ssh applies an Include inside a Host or Match block only to the hosts
        // that block matches. Follow it only where it applies to every host:
        // outside a block, under `Host *` alone, or under `Match all`.
        let everyHost = true
        for (const raw of text.split(/\r?\n/)) {
          const line = parseConfigLine(raw)
          if (line?.keyword === "host") {
            everyHost = line.args.length === 1 && line.args[0] === "*"
            for (const alias of line.args) {
              if (SAFE_ALIAS.test(alias) && !alias.startsWith("berth-") && !aliases.includes(alias)) aliases.push(alias)
            }
          } else if (line?.keyword === "match") {
            everyHost = line.args.length === 1 && line.args[0]!.toLowerCase() === "all"
          } else if (line?.keyword === "include" && everyHost) {
            for (const arg of line.args) {
              for (const included of filesFor(resolve(arg))) yield* readFile(included, depth + 1)
            }
          }
        }
      })

    yield* readFile(path.join(sshDir, "config"), 0)
    return aliases
  })

export const makeSshHostsProvider = (options: { readonly home: string }) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // Read on each list, so a Host you add shows with no restart.
    const read = readHostAliases(options).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    )
    const machine = (alias: string): Machine => ({
      ref: { provider: "ssh", id: alias },
      name: alias,
      status: "host",
      providerState: "ssh host",
      createdAt: null,
      size: null
    })
    return {
      id: "ssh",
      list: Effect.map(read, (aliases) => aliases.map(machine)),
      get: (id) =>
        Effect.flatMap(read, (aliases) =>
          aliases.includes(id)
            ? Effect.succeed(machine(id))
            : Effect.fail(new MachineNotFound({ ref: { provider: "ssh", id } }))),
      act: (id, action) =>
        Effect.fail(new ActionNotAllowed({ ref: { provider: "ssh", id }, action, detail: "berth cannot wake or stop an ssh host" })),
      ssh: { kind: "user-config" }
    } satisfies ProviderShape
  })
