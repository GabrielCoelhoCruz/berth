import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { makeGhosttyOpener } from "./Opener.ts"

const ref = { provider: "fake" as const, id: "fk_api" }
const target = { alias: "berth-fake-fk_api", configFile: "/tmp/my dir/berth-fake-fk_api.conf" }

// A stand-in for `open`: writes one argument per line, prints to stderr, exits with the code.
const fakeLauncher = (exitCode: number, stderr = "") => {
  const dir = mkdtempSync(join(tmpdir(), "berth-open-"))
  const file = join(dir, "open")
  const out = join(dir, "argv.txt")
  writeFileSync(
    file,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${out}"\nprintf '%s' "${stderr}" >&2\nexit ${exitCode}\n`
  )
  chmodSync(file, 0o755)
  return { file, argv: () => readFileSync(out, "utf8").trimEnd().split("\n") }
}

describe("Ghostty opener", () => {
  it.live("asks macOS for a new Ghostty window that runs ssh with the berth config", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => true, findSsh: () => "/usr/bin/ssh" })
      yield* opener.open(ref, target)
      // Each value is one argument, so a path with a space stays whole.
      assert.deepStrictEqual(launcher.argv(), [
        "-na",
        "Ghostty",
        "--args",
        // A user config with initial-window = false would open no window.
        "--initial-window=true",
        "-e",
        "/usr/bin/ssh",
        "-F",
        "/tmp/my dir/berth-fake-fk_api.conf",
        "berth-fake-fk_api"
      ])
    }))

  it.live("Ghostty not installed is OpenFailed with the reason from macOS", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(1, "Unable to find application named 'Ghostty'")
      const opener = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => true, findSsh: () => "/usr/bin/ssh" })
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
      assert.include(error.detail, "Unable to find application named 'Ghostty'")
    }))

  it.live("a launcher that cannot start is OpenFailed, not a crash", () =>
    Effect.gen(function*() {
      const opener = makeGhosttyOpener({ launcher: "/nonexistent/berth/open", platform: "darwin", hasApp: () => true, findSsh: () => "/usr/bin/ssh" })
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
    }))

  it.live("no ssh in PATH is OpenFailed, and no window opens", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => true, findSsh: () => null })
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
      assert.include(error.detail, "ssh")
      assert.throws(() => launcher.argv())
    }))

  it.live("check finds the problems that make a launch fail, before any machine wakes", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const linux = makeGhosttyOpener({ launcher: launcher.file, platform: "linux", findSsh: () => "/usr/bin/ssh" })
      assert.include((yield* Effect.flip(linux.check(ref))).detail, "macOS")
      const noSsh = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => true, findSsh: () => null })
      assert.include((yield* Effect.flip(noSsh.check(ref))).detail, "ssh")
      const noApp = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => false, findSsh: () => "/usr/bin/ssh" })
      assert.include((yield* Effect.flip(noApp.check(ref))).detail, "Ghostty is not installed")
      const ok = makeGhosttyOpener({ launcher: launcher.file, platform: "darwin", hasApp: () => true, findSsh: () => "/usr/bin/ssh" })
      yield* ok.check(ref)
    }))

  it.live("outside macOS it is OpenFailed, and no window opens", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeGhosttyOpener({ launcher: launcher.file, platform: "linux", findSsh: () => "/usr/bin/ssh" })
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
      assert.include(error.detail, "macOS")
      assert.throws(() => launcher.argv())
    }))
})
