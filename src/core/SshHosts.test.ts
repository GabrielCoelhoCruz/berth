import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { makeSshHostsProvider, readHostAliases } from "./SshHosts.ts"

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer)

// A temporary home with ~/.ssh/config and other files under it.
const withHome = <A, E>(
  files: Record<string, string>,
  body: (home: string) => Effect.Effect<A, E, FileSystem.FileSystem>
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped()
    for (const [name, text] of Object.entries(files)) {
      const file = `${home}/${name}`
      yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), { recursive: true })
      yield* fs.writeFileString(file, text)
    }
    return yield* body(home)
  }).pipe(Effect.scoped, Effect.provide(platform))

const aliases = (home: string) => readHostAliases({ home }).pipe(Effect.provide(platform))

describe("readHostAliases", () => {
  it.effect("lists each concrete Host alias once, in file order", () =>
    withHome({
      ".ssh/config": [
        "# mine",
        "Host work pi",
        "  HostName 192.0.2.1",
        "host=vps",
        "Host \"quoted\"",
        "Host work",
        ""
      ].join("\n")
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["work", "pi", "vps", "quoted"]))))

  it.effect("skips patterns, negations and berth's own aliases", () =>
    withHome({
      ".ssh/config": "Host * !bad dev-? berth-boat-bx_1 real\nMatch host x\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["real"]))))

  it.effect("skips an alias ssh would read as an option, or that has a quote or a space", () =>
    withHome({
      ".ssh/config": "Host -oProxyCommand=x \"a b\" ok\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["ok"]))))

  it.effect("follows Include: relative to ~/.ssh, ~/, absolute, and globs in sorted order", () =>
    withHome({
      ".ssh/config": "Include config.d/*\nInclude ~/other/hosts\nHost last\n",
      ".ssh/config.d/b": "Host from-b\n",
      ".ssh/config.d/a": "Host from-a\n",
      "other/hosts": "Host from-other\n"
    }, (home) =>
      Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["from-a", "from-b", "from-other", "last"]))))

  it.effect("a comment at the end of a line is not a host; single quotes work, as in OpenSSH", () =>
    withHome({
      ".ssh/config": "Host work # staging comment\nHost 'quoted' \"double\"\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["work", "quoted", "double"]))))

  it.effect("skips user@host: ssh would read it as a user and another host", () =>
    withHome({
      ".ssh/config": "Host deploy@prod prod\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["prod"]))))

  it.effect("follows an Include only where ssh applies it to every host", () =>
    withHome({
      ".ssh/config": [
        "Host a b",
        "  Include only-for-a-b",
        "Host * !c",
        "  Include not-for-c",
        "Host *",
        "  Include for-all",
        "Match host x",
        "  Include only-for-x",
        "Match all",
        "  Include also-for-all",
        ""
      ].join("\n"),
      ".ssh/only-for-a-b": "Host staging\n",
      ".ssh/for-all": "Host from-star\n",
      ".ssh/not-for-c": "Host c\n",
      ".ssh/only-for-x": "Host from-match\n",
      ".ssh/also-for-all": "Host from-match-all\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["a", "b", "from-star", "from-match-all"]))))

  it.effect("follows a symlinked file in an Include glob (dotfiles)", () =>
    withHome({
      ".ssh/config": "Include config.d/*\n",
      "dotfiles/work.conf": "Host linked\n"
    }, (home) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${home}/.ssh/config.d`)
        yield* fs.symlink(`${home}/dotfiles/work.conf`, `${home}/.ssh/config.d/work.conf`)
        assert.deepStrictEqual(yield* aliases(home), ["linked"])
      })))

  it.effect("** in an Include matches one folder level, as in OpenSSH, not every depth", () =>
    withHome({
      ".ssh/config": "Include conf.d/**\n",
      ".ssh/conf.d/top.conf": "Host top\n",
      ".ssh/conf.d/sub/deep.conf": "Host deep\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["top"]))))

  it.effect("a file that includes itself twice is read once, not 2^16 times", () =>
    withHome({
      ".ssh/config": "Include config\nInclude config\nHost once\n"
    }, (home) =>
      Effect.gen(function*() {
        const started = Date.now()
        assert.deepStrictEqual(yield* aliases(home), ["once"])
        assert.isBelow(Date.now() - started, 1000)
      })))

  it.effect("an Include that loops stops instead of hanging", () =>
    withHome({
      ".ssh/config": "Include config\nHost once\n"
    }, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, ["once"]))))

  it.effect("no ~/.ssh/config, or an Include that matches nothing, is no hosts", () =>
    Effect.gen(function*() {
      yield* withHome({}, (home) => Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, [])))
      yield* withHome({ ".ssh/config": "Include nothing-*.conf\n" }, (home) =>
        Effect.map(aliases(home), (list) => assert.deepStrictEqual(list, [])))
    }))
})

describe("ssh hosts provider", () => {
  it.effect("each alias is a machine berth cannot wake or stop", () =>
    withHome({ ".ssh/config": "Host work\n" }, (home) =>
      Effect.gen(function*() {
        const provider = yield* makeSshHostsProvider({ home }).pipe(Effect.provide(platform))
        const [machine] = yield* provider.list
        assert.deepStrictEqual(machine, {
          ref: { provider: "ssh", id: "work" },
          name: "work",
          status: "host",
          providerState: "ssh host",
          createdAt: null,
          size: null
        })
        assert.deepStrictEqual(yield* provider.get("work"), machine)
        assert.strictEqual((yield* Effect.flip(provider.get("gone")))._tag, "MachineNotFound")
        const refused = yield* Effect.flip(provider.act("work", "stop"))
        assert.strictEqual(refused._tag, "ActionNotAllowed")
      })))

  it.effect("ssh reads your own config for these machines", () =>
    withHome({ ".ssh/config": "Host work\n" }, (home) =>
      Effect.gen(function*() {
        const provider = yield* makeSshHostsProvider({ home }).pipe(Effect.provide(platform))
        assert.deepStrictEqual(provider.ssh, { kind: "user-config" })
      })))

  it.effect("a new Host shows on the next list, with no restart", () =>
    withHome({ ".ssh/config": "Host one\n" }, (home) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const provider = yield* makeSshHostsProvider({ home }).pipe(Effect.provide(platform))
        yield* fs.writeFileString(`${home}/.ssh/config`, "Host one\nHost two\n")
        const names = (yield* provider.list).map((m) => m.name)
        assert.deepStrictEqual(names, ["one", "two"])
      })))
})
