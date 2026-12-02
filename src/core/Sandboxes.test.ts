import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { ProviderAuthFailed, ProviderUnavailable, RateLimited, SshSetupFailed } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { makeFakeProvider } from "./FakeProvider.ts"
import type { ProviderShape } from "./Provider.ts"
import { Providers, Sandboxes } from "./Sandboxes.ts"
import { SshConfig } from "./SshConfig.ts"

const machine = (id: string, status: Machine["status"]): Machine => ({
  ref: { provider: "fake", id },
  name: id,
  status,
  providerState: status,
  createdAt: null,
  size: null
})

const brokenBoat: ProviderShape = {
  id: "boat",
  list: Effect.fail(new ProviderAuthFailed({ provider: "boat" })),
  get: () => Effect.fail(new ProviderAuthFailed({ provider: "boat" })),
  act: () => Effect.fail(new ProviderAuthFailed({ provider: "boat" })),
  ssh: { kind: "managed", access: () => Effect.fail(new ProviderAuthFailed({ provider: "boat" })) }
}

const recordingSsh = () => {
  const written: Array<string> = []
  const layer = Layer.succeed(SshConfig)({
    publicKey: () => Effect.succeed("ssh-ed25519 PUB"),
    write: (ref) => {
      written.push(ref.id)
      return Effect.succeed({ alias: `berth-${ref.provider}-${ref.id}`, configFile: `/tmp/${ref.id}.conf` })
    }
  })
  return { written, layer }
}

const setup = (providers: ReadonlyArray<ProviderShape>) => {
  const ssh = recordingSsh()
  const layer = Sandboxes.layer({ pollEvery: "1 second", waitAtMost: "30 seconds" }).pipe(
    Layer.provide(Layer.mergeAll(Providers.layerFrom(providers), ssh.layer))
  )
  return { ssh, layer }
}

describe("Sandboxes.listAll", () => {
  it.effect("keeps the machines of a provider that works when another fails", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "running"), machine("f2", "stopped")])
      const { layer } = setup([brokenBoat, fake])
      const snapshot = yield* Sandboxes.use((s) => s.listAll).pipe(Effect.provide(layer))
      assert.deepStrictEqual(snapshot.machines.map((m) => m.ref.id), ["f1", "f2"])
      assert.deepStrictEqual(snapshot.failures.map((f) => [f.provider, f.message]), [["boat", "boat: the API key was refused"]])
    }))

  it.effect("with no provider, the list is empty and nothing failed (the panel says how to add machines)", () =>
    Effect.gen(function*() {
      const { layer } = setup([])
      const snapshot = yield* Sandboxes.use((s) => s.listAll).pipe(Effect.provide(layer))
      assert.deepStrictEqual(snapshot, { machines: [], failures: [] })
    }))

  it.effect("sorts running machines first, then by name", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("b", "stopped"), machine("c", "running"), machine("a", "stopped")])
      const { layer } = setup([fake])
      const snapshot = yield* Sandboxes.use((s) => s.listAll).pipe(Effect.provide(layer))
      assert.deepStrictEqual(snapshot.machines.map((m) => m.ref.id), ["c", "a", "b"])
    }))
})

describe("Sandboxes.act", () => {
  it.effect("asks the provider, then waits until the machine reaches the target status", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "5 seconds" })
      const { layer } = setup([fake])
      const fiber = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.forkChild
      )
      yield* TestClock.adjust("4 seconds")
      assert.isUndefined(fiber.pollUnsafe())
      yield* TestClock.adjust("2 seconds")
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result.status, "running")
    }))

  it.effect("fails with WaitTimedOut when the status never comes", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "10 minutes" })
      const { layer } = setup([fake])
      const fiber = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.flip,
        Effect.forkChild
      )
      yield* TestClock.adjust("31 seconds")
      const error = yield* Fiber.join(fiber)
      assert.strictEqual(error._tag, "WaitTimedOut")
    }))

  it.effect("keeps waiting through a rate limit while it polls", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "3 seconds" })
      let gets = 0
      const flaky: ProviderShape = {
        ...fake,
        get: (id) => {
          gets++
          return gets === 2 ? Effect.fail(new RateLimited({ provider: "fake", retryAfterMs: 2000 })) : fake.get(id)
        }
      }
      const { layer } = setup([flaky])
      const fiber = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.forkChild
      )
      yield* TestClock.adjust("6 seconds")
      const result = yield* Fiber.join(fiber)
      assert.strictEqual(result.status, "running")
      assert.isAtLeast(gets, 3)
    }))

  it.effect("a rate limit that says retry in 0 s still waits the poll interval, so berth does not hammer the API", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "3 seconds" })
      let gets = 0
      const limited: ProviderShape = {
        ...fake,
        get: (id) => (gets++, gets >= 2 && gets <= 50 ? Effect.fail(new RateLimited({ provider: "fake", retryAfterMs: 0 })) : fake.get(id))
      }
      const { layer } = setup([limited])
      const fiber = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.forkChild
      )
      yield* TestClock.adjust("3 seconds")
      // Poll every 1 s: about 3 tries in 3 s, not 49.
      assert.isBelow(gets, 6)
      yield* Fiber.interrupt(fiber)
    }))

  it.effect("a refusal while polling fails at once with its reason", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "3 seconds" })
      let gets = 0
      const refusing: ProviderShape = {
        ...fake,
        get: () => (gets++, Effect.fail(new ProviderUnavailable({ provider: "fake", status: 403, detail: "api_key_action_forbidden" })))
      }
      const { layer } = setup([refusing])
      const error = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.flip
      )
      assert.strictEqual(error._tag, "ProviderUnavailable")
      assert.strictEqual(gets, 1)
    }))

  it.effect("stops waiting at once when the machine goes to error", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")])
      const broken: ProviderShape = {
        ...fake,
        get: (id) => Effect.map(fake.get(id), (m) => ({ ...m, status: "error" as const, providerState: "cancelled" }))
      }
      const { layer } = setup([broken])
      const error = yield* Sandboxes.use((s) => s.act({ provider: "fake", id: "f1" }, "resume")).pipe(
        Effect.provide(layer),
        Effect.flip
      )
      assert.strictEqual(error._tag, "ActionNotAllowed")
      assert.include(error._tag === "ActionNotAllowed" ? error.detail : "", "cancelled")
    }))

  it.effect("a provider that is not configured is ProviderNotConfigured", () =>
    Effect.gen(function*() {
      const { layer } = setup([])
      const error = yield* Sandboxes.use((s) => s.act({ provider: "boat", id: "bx_aaaaaaaa" }, "stop")).pipe(
        Effect.provide(layer),
        Effect.flip
      )
      assert.strictEqual(error._tag, "ProviderNotConfigured")
    }))
})

describe("Sandboxes.prepareSsh", () => {
  it.effect("resumes a stopped machine first, then writes the ssh config", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")], { transition: "3 seconds" })
      const { layer, ssh } = setup([fake])
      const fiber = yield* Sandboxes.use((s) => s.prepareSsh({ provider: "fake", id: "f1" })).pipe(
        Effect.provide(layer),
        Effect.forkChild
      )
      yield* TestClock.adjust("4 seconds")
      const target = yield* Fiber.join(fiber)
      assert.strictEqual(target.alias, "berth-fake-f1")
      assert.deepStrictEqual(ssh.written, ["f1"])
      assert.deepStrictEqual(fake.calls, ["act:f1:resume", "sshAccess:f1:ssh-ed25519 PUB"])
    }))

  it.effect("no public key: fails before it wakes the machine", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "stopped")])
      const noKey = Layer.succeed(SshConfig)({
        publicKey: (ref) => Effect.fail(new SshSetupFailed({ ref, detail: "no public key" })),
        write: () => Effect.die("must not write")
      })
      const layer = Sandboxes.layer({ pollEvery: "1 second", waitAtMost: "30 seconds" }).pipe(
        Layer.provide(Layer.mergeAll(Providers.layerFrom([fake]), noKey))
      )
      const error = yield* Effect.flip(Sandboxes.use((s) => s.prepareSsh({ provider: "fake", id: "f1" })).pipe(Effect.provide(layer)))
      assert.strictEqual(error._tag, "SshSetupFailed")
      assert.deepStrictEqual(fake.calls, [])
    }))

  it.effect("does not resume a machine that is already running", () =>
    Effect.gen(function*() {
      const fake = yield* makeFakeProvider([machine("f1", "running")])
      const { layer } = setup([fake])
      yield* Sandboxes.use((s) => s.prepareSsh({ provider: "fake", id: "f1" })).pipe(Effect.provide(layer))
      assert.deepStrictEqual(fake.calls, ["sshAccess:f1:ssh-ed25519 PUB"])
    }))

  it.effect("a host from your ssh config: no wake, no key, no config written; ssh uses your config", () =>
    Effect.gen(function*() {
      const acts: Array<string> = []
      const host: ProviderShape = {
        id: "ssh",
        list: Effect.succeed([]),
        get: (id) => Effect.succeed({ ...machine(id, "host"), ref: { provider: "ssh", id } }),
        act: (id, action) => Effect.sync(() => void acts.push(`${id}:${action}`)),
        ssh: { kind: "user-config" }
      }
      const written: Array<string> = []
      const noKey = Layer.succeed(SshConfig)({
        publicKey: () => Effect.die("must not read the key"),
        write: (ref) => Effect.sync(() => (written.push(ref.id), { alias: "x", configFile: "x" }))
      })
      const layer = Sandboxes.layer({ pollEvery: "1 second", waitAtMost: "30 seconds" }).pipe(
        Layer.provide(Layer.mergeAll(Providers.layerFrom([host]), noKey))
      )
      const target = yield* Sandboxes.use((s) => s.prepareSsh({ provider: "ssh", id: "work" })).pipe(Effect.provide(layer))
      assert.deepStrictEqual(target, { alias: "work", configFile: null })
      assert.deepStrictEqual(acts, [])
      assert.deepStrictEqual(written, [])
    }))
})
