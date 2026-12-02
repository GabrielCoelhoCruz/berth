import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { makeFakeProvider } from "#core/FakeProvider"
import { Apps, makeApps } from "#core/Opener"
import { Providers, Sandboxes } from "#core/Sandboxes"
import { SshConfig } from "#core/SshConfig"
import { OpenFailed } from "#domain/errors"
import type { Machine } from "#domain/Machine"
import { Paths, TOKEN_HEADER } from "./protocol.ts"
import { webApp } from "./server.ts"

const port = 4519
const token = "test-token-0123456789abcdef"
const host = `127.0.0.1:${port}`

const machine = (id: string, name: string, status: Machine["status"]): Machine => ({
  ref: { provider: "fake", id },
  name,
  status,
  providerState: status,
  createdAt: null,
  size: null
})

const setup = (options: { readonly checkFails?: boolean; readonly transition?: string } = {}) =>
  Effect.gen(function*() {
    const fake = yield* makeFakeProvider([machine("fk_a", "api", "running"), machine("fk_b", "old", "stopped")], {
      transition: (options.transition ?? "10 millis") as "10 millis"
    })
    const prepared: Array<string> = []
    const opened: Array<string> = []
    const sandboxes = Sandboxes.layer({ pollEvery: "5 millis", waitAtMost: "2 seconds" }).pipe(
      Layer.provide(Layer.mergeAll(
        Providers.layerFrom([fake]),
        Layer.succeed(SshConfig)({
          publicKey: () => Effect.succeed("ssh-ed25519 PUB"),
          write: (ref) =>
            Effect.sync(() => (prepared.push(ref.id), { alias: `berth-fake-${ref.id}`, configFile: `/tmp/${ref.id}.conf` }))
        })
      ))
    )
    const opener = Layer.succeed(Apps)(makeApps({
      apps: [{
        id: "ghostty",
        label: "Ghostty",
        installed: () => true,
        check: (ref) =>
          options.checkFails === true
            ? Effect.fail(new OpenFailed({ ref, app: "Ghostty", detail: "the Ghostty opener needs macOS" }))
            : Effect.void,
        open: (_ref, target) => Effect.sync(() => (opened.push(target.alias), null))
      }],
      preferred: undefined,
      problems: []
    }))
    const app = webApp({ port, token, clientJs: Effect.succeed("console.log('client')") }).pipe(
      Layer.provide(Layer.mergeAll(sandboxes, opener)),
      Layer.provide(HttpServer.layerServices)
    )
    const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
    yield* Effect.addFinalizer(() => Effect.promise(dispose))
    const call = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
      Effect.promise(() =>
        handler(
          new Request(`http://${host}${path}`, {
            method: init.method ?? "GET",
            headers: { host, [TOKEN_HEADER]: token, "content-type": "application/json", ...init.headers },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
          })
        )
      )
    return { call, prepared, opened }
  })

describe("berth web server: who may call it", () => {
  it.live("an /api request without the token is 401", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.machines, { headers: { [TOKEN_HEADER]: "" } })
      assert.strictEqual(response.status, 401)
    }).pipe(Effect.scoped))

  it.live("a wrong token is 401", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.machines, { headers: { [TOKEN_HEADER]: "x".repeat(token.length) } })
      assert.strictEqual(response.status, 401)
    }).pipe(Effect.scoped))

  it.live("another Host (DNS rebinding) is 403, even for the page", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      assert.strictEqual((yield* call(Paths.machines, { headers: { host: `evil.example:${port}` } })).status, 403)
      assert.strictEqual((yield* call("/", { headers: { host: `evil.example:${port}` } })).status, 403)
    }).pipe(Effect.scoped))

  it.live("the page and the bundle need no token, and the page holds no token", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const page = yield* call("/", { headers: { [TOKEN_HEADER]: "" } })
      assert.strictEqual(page.status, 200)
      const html = yield* Effect.promise(() => page.text())
      assert.include(html, `src="${Paths.client}"`)
      assert.notInclude(html, token)
      const js = yield* call(Paths.client, { headers: { [TOKEN_HEADER]: "" } })
      assert.strictEqual(js.status, 200)
      assert.include(js.headers.get("content-type") ?? "", "javascript")
    }).pipe(Effect.scoped))
})

describe("berth web server: the API", () => {
  it.live("lists the machines of every provider", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.machines)
      assert.strictEqual(response.status, 200)
      const body = (yield* Effect.promise(() => response.json())) as { machines: Array<{ name: string }> }
      assert.deepStrictEqual(body.machines.map((m) => m.name), ["api", "old"])
    }).pipe(Effect.scoped))

  it.live("lists the apps installed on this computer", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.apps)
      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), [{ id: "ghostty", label: "Ghostty" }])
      assert.strictEqual((yield* call(Paths.apps, { headers: { [TOKEN_HEADER]: "" } })).status, 401)
    }).pipe(Effect.scoped))

  it.live("change runs the same Command as the terminal and returns its message", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.change, { method: "POST", body: { provider: "fake", id: "fk_b", action: "resume" } })
      assert.strictEqual(response.status, 200)
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        _tag: "SucceededChangeMachineState",
        ref: { provider: "fake", id: "fk_b" },
        action: "resume"
      })
    }).pipe(Effect.scoped))

  it.live("a body that does not decode is 400 and changes nothing", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.change, { method: "POST", body: { provider: "fake", id: "fk_b", action: "delete" } })
      assert.strictEqual(response.status, 400)
    }).pipe(Effect.scoped))

  it.live("launch prepares ssh and opens Ghostty on this computer", () =>
    Effect.gen(function*() {
      const { call, opened } = yield* setup()
      const response = yield* call(Paths.launch, { method: "POST", body: { provider: "fake", id: "fk_a", app: "ghostty" } })
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        _tag: "SucceededLaunchMachine",
        ref: { provider: "fake", id: "fk_a" },
        app: "Ghostty",
        next: null
      })
      assert.deepStrictEqual(opened, ["berth-fake-fk_a"])
    }).pipe(Effect.scoped))

  it.live("a launch that cannot work wakes nothing", () =>
    Effect.gen(function*() {
      const { call, prepared } = yield* setup({ checkFails: true })
      const response = yield* call(Paths.launch, { method: "POST", body: { provider: "fake", id: "fk_b", app: "ghostty" } })
      const body = (yield* Effect.promise(() => response.json())) as { _tag: string }
      assert.strictEqual(body._tag, "FailedLaunchMachine")
      assert.deepStrictEqual(prepared, [])
    }).pipe(Effect.scoped))

  it.live("a second action on a machine that is busy (another tab) is 409, and the first one still runs", () =>
    Effect.gen(function*() {
      const { call, opened } = yield* setup({ transition: "300 millis" })
      const later = (request: Effect.Effect<Response>) => Effect.andThen(Effect.sleep("50 millis"), request)
      const [first, second, other] = yield* Effect.all([
        call(Paths.change, { method: "POST", body: { provider: "fake", id: "fk_b", action: "resume" } }),
        later(call(Paths.launch, { method: "POST", body: { provider: "fake", id: "fk_b", app: "ghostty" } })),
        // Another machine is not blocked, even while fk_b holds its lock.
        later(call(Paths.launch, { method: "POST", body: { provider: "fake", id: "fk_a", app: "ghostty" } }))
      ], { concurrency: "unbounded" })
      assert.strictEqual(first.status, 200)
      assert.strictEqual(second.status, 409)
      assert.strictEqual(other.status, 200)
      assert.deepStrictEqual(opened, ["berth-fake-fk_a"])
    }).pipe(Effect.scoped))

  it.live("on port 80 the browser sends a Host without a port, and it is accepted", () =>
    Effect.gen(function*() {
      const app = webApp({ port: 80, token, clientJs: Effect.succeed("") }).pipe(
        Layer.provide(Layer.mergeAll(
          Layer.succeed(Sandboxes)({ listAll: Effect.succeed({ machines: [], failures: [] }), act: () => Effect.die("unused"), prepareSsh: () => Effect.die("unused") }),
          Layer.succeed(Apps)(makeApps({ apps: [], preferred: undefined, problems: [] }))
        )),
        Layer.provide(HttpServer.layerServices)
      )
      const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
      yield* Effect.addFinalizer(() => Effect.promise(dispose))
      const status = (h: string) =>
        Effect.promise(() => handler(new Request("http://127.0.0.1/api/machines", { headers: { host: h, [TOKEN_HEADER]: token } })))
          .pipe(Effect.map((r) => r.status))
      assert.strictEqual(yield* status("127.0.0.1"), 200)
      assert.strictEqual(yield* status("localhost"), 200)
      assert.strictEqual(yield* status("evil.example"), 403)
    }).pipe(Effect.scoped))

  it.live("GET on a POST route is not allowed", () =>
    Effect.gen(function*() {
      const { call } = yield* setup()
      const response = yield* call(Paths.change)
      assert.isTrue(response.status === 404 || response.status === 405)
    }).pipe(Effect.scoped))
})
