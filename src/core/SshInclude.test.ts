import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { addInclude, hasInclude, includeLineFor, SshInclude } from "./SshInclude.ts"

const home = "/Users/me"
const dir = "/Users/me/.ssh/berth"
const line = "Include ~/.ssh/berth/berth-*.conf"

describe("includeLineFor", () => {
  it("uses ~ for a directory under home, and loads only berth files", () => {
    // Another .conf in the directory cannot change one of your aliases.
    assert.strictEqual(includeLineFor(dir, home), line)
  })

  it("quotes an absolute path with a space", () => {
    assert.strictEqual(includeLineFor("/Volumes/My Disk/berth", home), "Include \"/Volumes/My Disk/berth/berth-*.conf\"")
  })

  it("quotes a path with an apostrophe: OpenSSH reads a bare ' as a quote", () => {
    assert.strictEqual(includeLineFor("/Users/me/it's/berth", home), "Include \"~/it's/berth/berth-*.conf\"")
  })
})

describe("hasInclude", () => {
  it("finds the ~ form, the absolute form, any case, and an Include line with more patterns", () => {
    assert.isTrue(hasInclude(`${line}\n`, dir, home))
    assert.isTrue(hasInclude("  include /Users/me/.ssh/berth/berth-*.conf\n", dir, home))
    assert.isTrue(hasInclude("Include \"~/.ssh/berth/berth-*.conf\" ~/.orbstack/ssh/config\n", dir, home))
  })

  it("does not count a comment, another directory, or the old *.conf pattern", () => {
    assert.isFalse(hasInclude(`# ${line}\n`, dir, home))
    assert.isFalse(hasInclude("Include ~/.ssh/other/berth-*.conf\n", dir, home))
    assert.isFalse(hasInclude("Include ~/.ssh/berth/*.conf\n", dir, home))
  })

  it("counts it only above every setting: ssh keeps the first value, so a setting above it would win", () => {
    // `StrictHostKeyChecking no` above the Include would turn off the host key pin.
    assert.isFalse(hasInclude(`Host *\n  StrictHostKeyChecking no\n${line}\n`, dir, home))
    assert.isFalse(hasInclude(`User me\n${line}\n`, dir, home))
    assert.isFalse(hasInclude(`Host work\n  User me\n  ${line}\n`, dir, home))
    // Another Include above it could set options too, so only comments may come first.
    assert.isFalse(hasInclude(`# mine\nInclude ~/.orbstack/ssh/config\n${line}\n`, dir, home))
    assert.isTrue(hasInclude(`# mine\n\n${line}\nInclude ~/.orbstack/ssh/config\n`, dir, home))
  })
})

describe("addInclude", () => {
  it("puts the Include at the top, above every Host block and setting", () => {
    const before = "Host work\n  User me\n"
    const after = addInclude(before, dir, home)
    assert.isTrue(after.startsWith("# Added by berth"))
    assert.isTrue(after.indexOf(line) < after.indexOf("Host work"))
    assert.isTrue(after.endsWith(before))
    assert.isTrue(hasInclude(after, dir, home))
  })

  it("a berth Include lower in the file gets a new one at the top", () => {
    const before = `Host *\n  StrictHostKeyChecking no\n${line}\n`
    assert.isTrue(hasInclude(addInclude(before, dir, home), dir, home))
  })

  it("works on an empty file", () => {
    assert.isTrue(hasInclude(addInclude("", dir, home), dir, home))
  })
})

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer)

const withHome = <A, E>(body: (home: string, fs: FileSystem.FileSystem) => Effect.Effect<A, E, SshInclude>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const temp = yield* fs.makeTempDirectoryScoped()
    return yield* body(temp, fs).pipe(
      Effect.provide(SshInclude.layer({ home: temp, dir: `${temp}/.ssh/berth` }))
    )
  }).pipe(Effect.scoped, Effect.provide(platform))

describe("SshInclude service", () => {
  it.effect("creates ~/.ssh (0700) and ~/.ssh/config (0600) when they do not exist", () =>
    withHome((home, fs) =>
      Effect.gen(function*() {
        const include = yield* SshInclude
        assert.isFalse(yield* include.configured)
        assert.strictEqual(yield* include.install, "added")
        assert.isTrue(yield* include.configured)
        assert.strictEqual((yield* fs.stat(`${home}/.ssh`)).mode & 0o777, 0o700)
        assert.strictEqual((yield* fs.stat(`${home}/.ssh/config`)).mode & 0o777, 0o600)
      })
    ))

  it.effect("a second install changes nothing", () =>
    withHome((home, fs) =>
      Effect.gen(function*() {
        const include = yield* SshInclude
        yield* include.install
        const once = yield* fs.readFileString(`${home}/.ssh/config`)
        assert.strictEqual(yield* include.install, "already")
        assert.strictEqual(yield* fs.readFileString(`${home}/.ssh/config`), once)
      })
    ))

  it.effect("keeps the existing text and file mode", () =>
    withHome((home, fs) =>
      Effect.gen(function*() {
        yield* fs.makeDirectory(`${home}/.ssh`, { mode: 0o700 })
        yield* fs.writeFileString(`${home}/.ssh/config`, "Host work\n  User me\n", { mode: 0o644 })
        yield* fs.chmod(`${home}/.ssh/config`, 0o644)
        yield* (yield* SshInclude).install
        const text = yield* fs.readFileString(`${home}/.ssh/config`)
        assert.isTrue(text.endsWith("Host work\n  User me\n"))
        assert.strictEqual((yield* fs.stat(`${home}/.ssh/config`)).mode & 0o777, 0o644)
      })
    ))

  it.effect("a config that is a symlink (dotfiles) stays a symlink; its target gets the Include", () =>
    withHome((home, fs) =>
      Effect.gen(function*() {
        yield* fs.makeDirectory(`${home}/.ssh`, { mode: 0o700 })
        yield* fs.makeDirectory(`${home}/dotfiles`)
        yield* fs.writeFileString(`${home}/dotfiles/ssh_config`, "Host work\n")
        yield* fs.symlink(`${home}/dotfiles/ssh_config`, `${home}/.ssh/config`)
        yield* (yield* SshInclude).install
        assert.strictEqual((yield* fs.lstat(`${home}/.ssh/config`)).type, "SymbolicLink")
        assert.include(yield* fs.readFileString(`${home}/dotfiles/ssh_config`), line)
      })
    ))

  it.effect("refuses a directory other users can write to: they could drop a berth-*.conf", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const temp = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(`${temp}/shared`)
      yield* fs.chmod(`${temp}/shared`, 0o777)
      const install = Effect.flatMap(SshInclude, (include) => include.install).pipe(
        Effect.provide(SshInclude.layer({ home: temp, dir: `${temp}/shared/berth` }))
      )
      const error = yield* Effect.flip(install)
      assert.include(error.detail, "other users can write to")
      assert.isFalse(yield* fs.exists(`${temp}/.ssh/config`))
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("a config symlink to a missing file stays a symlink: berth says so and writes nothing", () =>
    withHome((home, fs) =>
      Effect.gen(function*() {
        yield* fs.makeDirectory(`${home}/.ssh`, { mode: 0o700 })
        yield* fs.symlink(`${home}/dotfiles/missing`, `${home}/.ssh/config`)
        const error = yield* Effect.flip((yield* SshInclude).install)
        assert.include(error.detail, "missing file")
        assert.strictEqual((yield* fs.lstat(`${home}/.ssh/config`)).type, "SymbolicLink")
      })
    ))

  it.effect("refuses a directory that an ssh config line cannot hold, and writes nothing", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const temp = yield* fs.makeTempDirectoryScoped()
      for (const bad of ["a\"b", "a$b", "a%b", "a\\b", "a[b"]) {
        const install = Effect.flatMap(SshInclude, (include) => include.install).pipe(
          Effect.provide(SshInclude.layer({ home: temp, dir: `${temp}/${bad}` }))
        )
        assert.strictEqual((yield* Effect.flip(install))._tag, "SshIncludeFailed")
      }
      assert.isFalse(yield* fs.exists(`${temp}/.ssh/config`))
    }).pipe(Effect.scoped, Effect.provide(platform)))
})
