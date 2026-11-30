import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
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

  it.live("a missing ssh binary is SshSetupFailed, not a crash", () =>
    Effect.gen(function*() {
      const runner = makeSshRunner({ binary: "/nonexistent/berth/ssh" })
      const error = yield* Effect.flip(runner.run(ref, target))
      assert.strictEqual(error._tag, "SshSetupFailed")
    }))

  it.live("a renderer that cannot suspend is SshSetupFailed, and ssh does not start", () =>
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
      assert.deepStrictEqual(events, [])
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
})
