// Is a directory safe for ssh files? OpenSSH trusts a config only when nobody
// else can change it, so berth checks the same way before it writes or
// includes files there.
import { Effect, FileSystem, Option, Path } from "effect"

export type PrivateDir =
  | { readonly _tag: "Safe"; readonly real: string }
  | { readonly _tag: "Unsafe"; readonly problem: string }

// The directory must be yours and writable only by you. Each directory above
// it must be yours or root's, and writable by nobody else unless it is sticky
// (like /tmp). A symlink must be yours. A directory that does not exist yet is
// checked from its nearest existing parent. `real` is the resolved path: use it,
// not `dir`, so a symlink that changes later cannot redirect ssh.
export const checkPrivateDir = (dir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const uid = process.getuid?.()
    const unsafe = (problem: string): PrivateDir => ({ _tag: "Unsafe", problem })

    let existing = path.resolve(dir)
    while (!(yield* fs.exists(existing)) && path.dirname(existing) !== existing) existing = path.dirname(existing)
    const missing = path.relative(existing, path.resolve(dir))

    const link = yield* fs.lstat(existing)
    if (link.type === "SymbolicLink" && Option.getOrUndefined(link.uid) !== uid) {
      return unsafe(`${existing} is a symlink of another user`)
    }
    const real = yield* fs.realPath(existing)
    if ((yield* fs.stat(real)).type !== "Directory") return unsafe(`${existing} is not a directory`)

    for (let current = real, isTarget = missing === "";; current = path.dirname(current), isTarget = false) {
      const info = yield* fs.stat(current)
      const owner = Option.getOrUndefined(info.uid)
      const sticky = (info.mode & 0o1000) !== 0
      if (owner !== undefined && owner !== uid && (isTarget || owner !== 0)) return unsafe(`${current} belongs to another user`)
      if ((info.mode & 0o022) !== 0 && (isTarget || !sticky)) return unsafe(`other users can write to ${current}; run chmod 700 on it`)
      if (path.dirname(current) === current) break
    }
    return { _tag: "Safe", real: missing === "" ? real : path.join(real, missing) } satisfies PrivateDir
  })
