import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { addInclude, hasInclude, includeLineFor, SshInclude } from "./SshInclude.ts"

const home = "/Users/me"
const dir = "/Users/me/.ssh/berth"

describe("includeLineFor", () => {
  it("uses ~ for a directory under home", () => {
    assert.strictEqual(includeLineFor(dir, home), "Include ~/.ssh/berth/*.conf")
  })

  it("quotes an absolute path with a space", () => {
    assert.strictEqual(includeLineFor("/Volumes/My Disk/berth", home), "Include \"/Volumes/My Disk/berth/*.conf\"")
  })
})

describe("hasInclude", () => {
  it("finds the ~ form, the absolute form, any case and extra patterns", () => {
    assert.isTrue(hasInclude("Include ~/.ssh/berth/*.conf\n", dir, home))
    assert.isTrue(hasInclude("  include /Users/me/.ssh/berth/*.conf\n", dir, home))
    assert.isTrue(hasInclude("Include ~/.orbstack/ssh/config \"~/.ssh/berth/*.conf\"\n", dir, home))
  })

  it("does not count a comment, another directory, or an Include inside a Host block", () => {
    assert.isFalse(hasInclude("# Include ~/.ssh/berth/*.conf\n", dir, home))
    assert.isFalse(hasInclude("Include ~/.ssh/other/*.conf\n", dir, home))
    // ssh applies an Include under `Host x` only to x, so berth hosts stay invisible.
    assert.isFalse(hasInclude("Host work\n  User me\n  Include ~/.ssh/berth/*.conf\n", dir, home))
  })

  it("counts an Include after `Host *` or `Match all`, which apply to every host", () => {
    assert.isTrue(hasInclude("Host *\n  AddKeysToAgent yes\nInclude ~/.ssh/berth/*.conf\n", dir, home))
    assert.isTrue(hasInclude("Match all\nInclude ~/.ssh/berth/*.conf\n", dir, home))
  })
})

describe("addInclude", () => {
  it("puts the Include above the first Host block, so it applies to every host", () => {
    const before = "Host work\n  User me\n"
    const after = addInclude(before, dir, home)
    assert.isTrue(after.startsWith("# Added by berth"))
    assert.isTrue(after.indexOf("Include ~/.ssh/berth/*.conf") < after.indexOf("Host work"))
    assert.isTrue(after.endsWith(before))
    assert.isTrue(hasInclude(after, dir, home))
  })

  it("works on an empty file", () => {
    assert.isTrue(hasInclude(addInclude("", dir, home), dir, home))
  })
})

const withHome = <A, E>(body: (home: string, fs: FileSystem.FileSystem) => Effect.Effect<A, E, SshInclude>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const temp = yield* fs.makeTempDirectoryScoped()
    return yield* body(temp, fs).pipe(
      Effect.provide(SshInclude.layer({ home: temp, dir: `${temp}/.ssh/berth` }))
    )
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)))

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
        assert.include(yield* fs.readFileString(`${home}/dotfiles/ssh_config`), "Include ~/.ssh/berth/*.conf")
      })
    ))
})
