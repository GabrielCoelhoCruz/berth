import { isAbsolute, relative } from "node:path"
import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer } from "effect"
import { renderSshConfig, SshConfig } from "./SshConfig.ts"

const access = { host: "203.0.113.10", port: 22001, user: "user", hostKey: "ssh-ed25519 HOSTKEY" }

describe("renderSshConfig", () => {
  it("pins the host key under the alias and uses only our identity", () => {
    const text = renderSshConfig({
      alias: "berth-boat-bx_aaaaaaaa",
      access,
      identityFile: "/home/me/.ssh/id_ed25519",
      knownHostsFile: "/home/me/.ssh/berth/berth-boat-bx_aaaaaaaa.known_hosts"
    })
    assert.strictEqual(
      text,
      [
        "Host berth-boat-bx_aaaaaaaa",
        "  HostName 203.0.113.10",
        "  Port 22001",
        "  User user",
        "  IdentityFile \"/home/me/.ssh/id_ed25519\"",
        "  IdentitiesOnly yes",
        "  HostKeyAlias berth-boat-bx_aaaaaaaa",
        "  UserKnownHostsFile \"/home/me/.ssh/berth/berth-boat-bx_aaaaaaaa.known_hosts\"",
        "  GlobalKnownHostsFile none",
        "  StrictHostKeyChecking yes",
        ""
      ].join("\n")
    )
  })
})

const tempLayer = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped()
  yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
  return { dir, layer: SshConfig.layer({ dir: `${dir}/berth`, identityFile: `${dir}/id_test` }) }
})

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer)

describe("SshConfig", () => {
  it.effect("reads the public key next to the identity file", () =>
    Effect.gen(function*() {
      const { layer } = yield* tempLayer
      const key = yield* SshConfig.use((ssh) => ssh.publicKey({ provider: "boat", id: "bx_aaaaaaaa" })).pipe(Effect.provide(layer))
      assert.strictEqual(key, "ssh-ed25519 PUBKEY me@mac")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("a missing public key is SshSetupFailed", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      const error = yield* SshConfig.use((ssh) => ssh.publicKey({ provider: "boat", id: "bx_aaaaaaaa" })).pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/berth`, identityFile: `${dir}/missing` })),
        Effect.flip
      )
      assert.strictEqual(error._tag, "SshSetupFailed")
      // The error names the machine, and says how to fix it.
      assert.deepStrictEqual(error.ref, { provider: "boat", id: "bx_aaaaaaaa" })
      assert.include(error.detail, "BERTH_SSH_KEY")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("writes the config and known_hosts, private to the user", () =>
    Effect.gen(function*() {
      const { dir, layer } = yield* tempLayer
      const fs = yield* FileSystem.FileSystem
      const target = yield* SshConfig.use((ssh) =>
        ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(Effect.provide(layer))
      assert.strictEqual(target.alias, "berth-boat-bx_aaaaaaaa")
      assert.strictEqual(target.configFile, `${yield* fs.realPath(dir)}/berth/berth-boat-bx_aaaaaaaa.conf`)
      const config = yield* fs.readFileString(target.configFile)
      assert.include(config, "HostName 203.0.113.10")
      const pin = /UserKnownHostsFile "([^"]+)"/.exec(config)?.[1] ?? ""
      assert.match(pin, /^.+\/berth\/berth-boat-bx_aaaaaaaa\.[0-9a-f]{12}\.known_hosts$/)
      const known = yield* fs.readFileString(pin)
      assert.strictEqual(known, "berth-boat-bx_aaaaaaaa ssh-ed25519 HOSTKEY\n")
      const info = yield* fs.stat(target.configFile)
      assert.strictEqual(info.mode & 0o777, 0o600)
      const dirInfo = yield* fs.stat(`${dir}/berth`)
      assert.strictEqual(dirInfo.mode & 0o777, 0o700)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("rejects a machine id that could escape the directory", () =>
    Effect.gen(function*() {
      const { layer } = yield* tempLayer
      const error = yield* SshConfig.use((ssh) =>
        ssh.write({ provider: "boat", id: "../../evil" }, access)).pipe(Effect.provide(layer), Effect.flip)
      assert.strictEqual(error._tag, "SshSetupFailed")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("rejects a host or key with a newline, which would inject ssh options", () =>
    Effect.gen(function*() {
      const { layer } = yield* tempLayer
      const error = yield* SshConfig.use((ssh) =>
        ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, { ...access, host: "1.2.3.4\n  ProxyCommand evil" })).pipe(
          Effect.provide(layer),
          Effect.flip
        )
      assert.strictEqual(error._tag, "SshSetupFailed")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("leaves the mode of a directory that already exists", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      yield* fs.makeDirectory(`${dir}/shared`)
      yield* fs.chmod(`${dir}/shared`, 0o755)
      yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/shared`, identityFile: `${dir}/id_test` }))
      )
      const info = yield* fs.stat(`${dir}/shared`)
      assert.strictEqual(info.mode & 0o777, 0o755)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a directory other users can write: they could replace a config or a host key pin", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      for (const mode of [0o777, 0o775]) {
        yield* fs.makeDirectory(`${dir}/open`, { recursive: true })
        yield* fs.chmod(`${dir}/open`, mode)
        const error = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
          Effect.provide(SshConfig.layer({ dir: `${dir}/open`, identityFile: `${dir}/id_test` })),
          Effect.flip
        )
        assert.strictEqual(error._tag, "SshSetupFailed")
        assert.include(error.detail, "other users can write")
        assert.isFalse(yield* fs.exists(`${dir}/open/berth-boat-bx_aaaaaaaa.conf`))
      }
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a private directory under a parent other users can write: they could swap it", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      yield* fs.makeDirectory(`${dir}/open/berth`, { recursive: true })
      yield* fs.chmod(`${dir}/open`, 0o777)
      yield* fs.chmod(`${dir}/open/berth`, 0o700)
      const write = SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access))
      const error = yield* write.pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/open/berth`, identityFile: `${dir}/id_test` })),
        Effect.flip
      )
      assert.include(error.detail, "other users can write to")
      assert.include(error.detail, "/open")
      // A sticky directory (like /tmp) lets nobody swap what another user owns.
      yield* fs.chmod(`${dir}/open`, 0o1777)
      yield* write.pipe(Effect.provide(SshConfig.layer({ dir: `${dir}/open/berth`, identityFile: `${dir}/id_test` })))
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("ssh gets the real path berth checked, not a symlink that could change later", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      yield* fs.makeDirectory(`${dir}/private`, { mode: 0o700 })
      yield* fs.symlink(`${dir}/private`, `${dir}/link`)
      const target = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/link`, identityFile: `${dir}/id_test` }))
      )
      const real = yield* fs.realPath(`${dir}/private`)
      assert.strictEqual(target.configFile, `${real}/berth-boat-bx_aaaaaaaa.conf`)
      assert.include(yield* fs.readFileString(target.configFile), `UserKnownHostsFile "${real}/`)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a BERTH_SSH_DIR that is a file, not a directory", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      yield* fs.writeFileString(`${dir}/file`, "", { mode: 0o600 })
      const error = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/file`, identityFile: `${dir}/id_test` })),
        Effect.flip
      )
      assert.include(error.detail, "is not a directory")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses % and $ in a path: ssh expands them even inside quotes", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      for (const paths of [{ dir: `${dir}/a%h`, identityFile: `${dir}/id_test` }, { dir: `${dir}/berth`, identityFile: `${dir}/$HOME` }]) {
        const error = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
          Effect.provide(SshConfig.layer(paths)),
          Effect.flip
        )
        assert.strictEqual(error._tag, "SshSetupFailed")
      }
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a path with a quote, which ssh cannot parse", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id"q.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      const error = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
        Effect.provide(SshConfig.layer({ dir: `${dir}/berth`, identityFile: `${dir}/id"q` })),
        Effect.flip
      )
      assert.strictEqual(error._tag, "SshSetupFailed")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("a new host key gets its own pin file, and the old config keeps its old pin", () =>
    Effect.gen(function*() {
      const { dir, layer } = yield* tempLayer
      const fs = yield* FileSystem.FileSystem
      const write = (host: string, hostKey: string) =>
        SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, { ...access, host, hostKey })).pipe(Effect.provide(layer))
      const pinOf = (config: string) => /UserKnownHostsFile "([^"]+)"/.exec(config)?.[1] ?? ""

      const first = yield* write("198.51.100.1", "ssh-ed25519 FIRSTKEYFIRSTKEY")
      const oldConfig = yield* fs.readFileString(first.configFile)
      const oldPin = pinOf(oldConfig)

      yield* write("198.51.100.2", "ssh-ed25519 SECONDKEYSECONDKEY")
      const newConfig = yield* fs.readFileString(first.configFile)
      const newPin = pinOf(newConfig)

      // Different keys never share a pin file, so a config written before a
      // crash still points at the key that came with its endpoint.
      assert.notStrictEqual(newPin, oldPin)
      assert.include(newConfig, "HostName 198.51.100.2")
      assert.strictEqual(yield* fs.readFileString(newPin), "berth-boat-bx_aaaaaaaa ssh-ed25519 SECONDKEYSECONDKEY\n")
      // An ssh that read the old config a moment ago still finds its pin.
      assert.isTrue(yield* fs.exists(oldPin))
      // A pin older than a minute is cleaned up by the next write.
      yield* fs.utimes(oldPin, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
      yield* write("198.51.100.2", "ssh-ed25519 SECONDKEYSECONDKEY")
      assert.isFalse(yield* fs.exists(oldPin))
      const pins = (yield* fs.readDirectory(`${dir}/berth`)).filter((f) => f.endsWith(".known_hosts"))
      assert.strictEqual(pins.length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("relative BERTH_SSH_DIR and BERTH_SSH_KEY become absolute, so ssh from any directory finds them", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${dir}/id_test.pub`, "ssh-ed25519 PUBKEY me@mac\n")
      const rel = relative(process.cwd(), dir)
      const target = yield* SshConfig.use((ssh) => ssh.write({ provider: "boat", id: "bx_aaaaaaaa" }, access)).pipe(
        Effect.provide(SshConfig.layer({ dir: `${rel}/berth`, identityFile: `${rel}/id_test` }))
      )
      assert.isTrue(isAbsolute(target.configFile))
      const config = yield* fs.readFileString(target.configFile)
      assert.include(config, `IdentityFile "${dir}/id_test"`)
      assert.include(config, `UserKnownHostsFile "${yield* fs.realPath(dir)}/berth/`)
    }).pipe(Effect.scoped, Effect.provide(platform)))
})
