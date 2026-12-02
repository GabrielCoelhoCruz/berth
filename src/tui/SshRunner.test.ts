import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { makeSshRunner } from "./layers.ts"

const ref = { provider: "boat" as const, id: "bx_aaaaaaaa" }
const target = { alias: "berth-boat-bx_aaaaaaaa", configFile: "/tmp/none.conf" }

// A stand-in for ssh: sleeps a little, then exits with the given code.
const fakeSsh = (exitCode: number) => {
  const dir = mkdtempSync(join(tmpdir(), "berth-ssh-"))
  const file = join(dir, "ssh")
  writeFileSync(file, `#!/bin/sh\nsleep 0.1\nexit ${exitCode}\n`)
  chmodSync(file, 0o755)
  return file
}

describe("SshRunner", () => {
  it.live("runs the binary and returns its exit code", () =>
    Effect.gen(function*() {
      const runner = makeSshRunner({ binary: fakeSsh(255) })
      assert.strictEqual(yield* runner.run(ref, target), 255)
    }))

  it.live("passes -F and -t only for a machine berth wrote a config for; your config decides RequestTTY for a host", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-ssh-args-"))
      const file = join(dir, "ssh")
      writeFileSync(file, `#!/bin/sh\necho "$@" >> "${dir}/args"\n`)
      chmodSync(file, 0o755)
      const runner = makeSshRunner({ binary: file })
      yield* runner.run(ref, target)
      yield* runner.run({ provider: "ssh", id: "work" }, { alias: "work", configFile: null })
      assert.strictEqual(readFileSync(join(dir, "args"), "utf8"), "-t -F /tmp/none.conf berth-boat-bx_aaaaaaaa\nwork\n")
    }))

  it.live("a missing ssh binary is SshSetupFailed, not a crash", () =>
    Effect.gen(function*() {
      const runner = makeSshRunner({ binary: "/nonexistent/berth/ssh" })
      const error = yield* Effect.flip(runner.run(ref, target))
      assert.strictEqual(error._tag, "SshSetupFailed")
    }))

  it.live("a renderer that cannot suspend is SshSetupFailed, ssh does not start, and resume is tried", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const runner = makeSshRunner({
        binary: fakeSsh(0),
        handoff: {
          suspend: () => Promise.reject(new Error("native transition")),
          resume: () => (events.push("resume"), Promise.resolve())
        }
      })
      const error = yield* Effect.flip(runner.run(ref, target))
      assert.strictEqual(error._tag, "SshSetupFailed")
      // ssh never started; the runner still tries to give the terminal back.
      assert.deepStrictEqual(events, ["resume"])
    }))

  it.live("two runs at once take the terminal one after the other", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const runner = makeSshRunner({
        binary: fakeSsh(0),
        handoff: {
          suspend: () => (events.push("suspend"), Promise.resolve()),
          resume: () => (events.push("resume"), Promise.resolve())
        }
      })
      yield* Effect.all([runner.run(ref, target), runner.run(ref, target)], { concurrency: "unbounded" })
      assert.deepStrictEqual(events, ["suspend", "resume", "suspend", "resume"])
    }))

  it.live("Ctrl-C listeners come back after ssh exits", () =>
    Effect.gen(function*() {
      const listener = () => {}
      process.on("SIGINT", listener)
      const before = process.listeners("SIGINT").length
      const runner = makeSshRunner({ binary: fakeSsh(0) })
      yield* runner.run(ref, target)
      assert.strictEqual(process.listeners("SIGINT").length, before)
      assert.include(process.listeners("SIGINT"), listener)
      process.off("SIGINT", listener)
    }))

  it.live("a terminal that cannot come back is SshSetupFailed, not a quiet success", () =>
    Effect.gen(function*() {
      const runner = makeSshRunner({
        binary: fakeSsh(0),
        handoff: {
          suspend: () => Promise.resolve(),
          resume: () => Promise.reject(new Error("raw mode"))
        }
      })
      const error = yield* Effect.flip(runner.run(ref, target))
      assert.strictEqual(error._tag, "SshSetupFailed")
      assert.include(error._tag === "SshSetupFailed" ? error.detail : "", "restore the terminal")
    }))

  it.live("a suspend that fails half way still tries to give the terminal back", () =>
    Effect.gen(function*() {
      const events: Array<string> = []
      const runner = makeSshRunner({
        binary: fakeSsh(0),
        handoff: {
          suspend: () => (events.push("suspend"), Promise.reject(new Error("half way"))),
          resume: () => (events.push("resume"), Promise.resolve())
        }
      })
      const error = yield* Effect.flip(runner.run(ref, target))
      assert.strictEqual(error._tag, "SshSetupFailed")
      assert.deepStrictEqual(events, ["suspend", "resume"])
    }))

  it.live("a resume error belongs to one run, not the next", () =>
    Effect.gen(function*() {
      let resumes = 0
      const runner = makeSshRunner({
        binary: fakeSsh(0),
        handoff: {
          suspend: () => Promise.resolve(),
          resume: () => (resumes++ === 0 ? Promise.reject(new Error("first only")) : Promise.resolve())
        }
      })
      const run = runner.run(ref, target)
      const first = yield* Effect.flip(run)
      assert.strictEqual(first._tag, "SshSetupFailed")
      assert.strictEqual(yield* run, 0)
    }))
})
