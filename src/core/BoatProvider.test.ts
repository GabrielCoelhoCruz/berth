import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer, Redacted } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeBoatProvider, normalizeBoatState } from "./BoatProvider.ts"

interface Seen {
  readonly method: string
  readonly url: string
  readonly auth: string | undefined
  readonly body: unknown
}

// A fake boat API: each test gives a function from the request to a Response.
const fakeBoat = (respond: (req: Seen) => Response) => {
  const seen: Array<Seen> = []
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url: URL) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array"
        ? JSON.parse(new TextDecoder().decode(request.body.body))
        : undefined
      const req: Seen = {
        method: request.method,
        url: url.toString(),
        auth: request.headers["authorization"],
        body
      }
      seen.push(req)
      return HttpClientResponse.fromWeb(request, respond(req))
    })
  )
  return { seen, layer: Layer.succeed(HttpClient.HttpClient)(client) }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers }
  })

const sandbox = (id: string, state: string) => ({
  id,
  name: `box ${id}`,
  state,
  createdAt: "2026-11-30T10:00:00Z",
  type: "standard",
  desktopAvailable: false,
  snapshotAvailable: true
})

const key = Redacted.make("boat_test_key")

describe("normalizeBoatState", () => {
  it("maps every boat state to one berth status", () => {
    assert.deepStrictEqual(
      ["init", "provisioning", "provisioned", "cloning", "ready", "idle", "running", "archiving", "archived", "error", "cancelled", "new-thing"]
        .map(normalizeBoatState),
      ["starting", "starting", "starting", "starting", "running", "running", "busy", "stopping", "stopped", "error", "error", "unknown"]
    )
  })
})

describe("BoatProvider", () => {
  it.effect("lists every page and sends the bearer token", () =>
    Effect.gen(function*() {
      const api = fakeBoat((req) =>
        req.url.includes("cursor=c2")
          ? json(200, { ok: true, type: "sandbox.list", sandboxes: [sandbox("bx_bbbbbbbb", "archived")], pageInfo: { hasMore: false, nextCursor: null, limit: 200 } })
          : json(200, { ok: true, type: "sandbox.list", sandboxes: [sandbox("bx_aaaaaaaa", "idle")], pageInfo: { hasMore: true, nextCursor: "c2", limit: 200 } })
      )
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const machines = yield* boat.list
      assert.deepStrictEqual(machines.map((m) => [m.ref.id, m.status, m.providerState]), [
        ["bx_aaaaaaaa", "running", "idle"],
        ["bx_bbbbbbbb", "stopped", "archived"]
      ])
      assert.strictEqual(machines[0]?.ref.provider, "boat")
      assert.strictEqual(api.seen.length, 2)
      assert.strictEqual(api.seen[0]?.auth, "Bearer boat_test_key")
      assert.match(api.seen[0]?.url ?? "", /^https:\/\/boat\.dev\/api\/v1\/sandboxes\?limit=200$/)
    }))

  it.effect("turns 401 into ProviderAuthFailed", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(401, { ok: false, code: "unauthorized", message: "bad key" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const error = yield* Effect.flip(boat.list)
      assert.strictEqual(error._tag, "ProviderAuthFailed")
    }))

  it.effect("turns 429 into RateLimited with the Retry-After wait", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(429, { ok: false, code: "rate_limited", message: "slow down" }, { "retry-after": "7" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const error = yield* Effect.flip(boat.list)
      assert.strictEqual(error._tag, "RateLimited")
      assert.strictEqual(error._tag === "RateLimited" ? error.retryAfterMs : -1, 7000)
    }))

  it.effect("turns 5xx into ProviderUnavailable with the boat code", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(503, { ok: false, code: "service_unavailable", message: "later" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const error = yield* Effect.flip(boat.list)
      assert.strictEqual(error._tag, "ProviderUnavailable")
      assert.include(error._tag === "ProviderUnavailable" ? error.detail : "", "service_unavailable")
    }))

  it.effect("gets one sandbox, and 404 is MachineNotFound", () =>
    Effect.gen(function*() {
      const api = fakeBoat((req) =>
        req.url.endsWith("/bx_aaaaaaaa")
          ? json(200, { ok: true, type: "sandbox.info", sandbox: sandbox("bx_aaaaaaaa", "running") })
          : json(404, { ok: false, code: "not_found", message: "no" })
      )
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const machine = yield* boat.get("bx_aaaaaaaa")
      assert.strictEqual(machine.status, "busy")
      const missing = yield* Effect.flip(boat.get("bx_zzzzzzzz"))
      assert.strictEqual(missing._tag, "MachineNotFound")
    }))

  it.effect("stop and resume POST to the action path", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(202, { ok: true, type: "sandbox.stopping", id: "bx_aaaaaaaa", status: "archiving" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      yield* boat.act("bx_aaaaaaaa", "stop")
      yield* boat.act("bx_aaaaaaaa", "resume")
      assert.deepStrictEqual(api.seen.map((s) => [s.method, new URL(s.url).pathname]), [
        ["POST", "/api/v1/sandboxes/bx_aaaaaaaa/stop"],
        ["POST", "/api/v1/sandboxes/bx_aaaaaaaa/resume"]
      ])
    }))

  it.effect("409 on an action is ActionNotAllowed with the boat code", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(409, { ok: false, code: "sandbox_stopping", message: "wait" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const error = yield* Effect.flip(boat.act("bx_aaaaaaaa", "resume"))
      assert.strictEqual(error._tag, "ActionNotAllowed")
      assert.include(error._tag === "ActionNotAllowed" ? error.detail : "", "sandbox_stopping")
    }))

  it.effect("sshAccess sends the public key and reads machineIp", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() =>
        json(200, { ok: true, type: "ssh_key.configured", success: true, machineIp: "203.0.113.10", sshUser: "user", sshEndpoint: null, hostKey: "ssh-ed25519 HOSTKEY" })
      )
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const access = yield* boat.ssh.access("bx_aaaaaaaa", "ssh-ed25519 PUB me@mac")
      assert.deepStrictEqual(access, { host: "203.0.113.10", port: 22, user: "user", hostKey: "ssh-ed25519 HOSTKEY" })
      assert.deepStrictEqual(api.seen[0]?.body, { key: "ssh-ed25519 PUB me@mac" })
    }))

  it.effect("sshAccess prefers sshEndpoint host:port when set", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() =>
        json(200, { ok: true, type: "ssh_key.configured", success: true, machineIp: null, sshUser: "user", sshEndpoint: "198.51.100.4:22001", hostKey: "ssh-ed25519 HOSTKEY" })
      )
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const access = yield* boat.ssh.access("bx_aaaaaaaa", "ssh-ed25519 PUB")
      assert.strictEqual(access.host, "198.51.100.4")
      assert.strictEqual(access.port, 22001)
    }))

  it.effect("sshAccess on a stopped machine is SshSetupFailed", () =>
    Effect.gen(function*() {
      const api = fakeBoat(() => json(400, { ok: false, code: "machine_not_running", message: "resume first" }))
      const boat = yield* makeBoatProvider(key).pipe(Effect.provide(api.layer))
      const exit = yield* Effect.exit(boat.ssh.access("bx_aaaaaaaa", "ssh-ed25519 PUB"))
      assert.isTrue(Exit.isFailure(exit))
      const error = yield* Effect.flip(boat.ssh.access("bx_aaaaaaaa", "ssh-ed25519 PUB"))
      assert.strictEqual(error._tag, "SshSetupFailed")
      assert.include(error._tag === "SshSetupFailed" ? error.detail : "", "machine_not_running")
    }))
})
