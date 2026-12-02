import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { Query } from "effect/ui"
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { ChangeMachineState, LaunchMachine, ListApps, ListMachines, OpenMachine, PanelMessage } from "#panel/Panel"
import { webCommandLayers } from "./client.ts"
import { TOKEN_HEADER } from "./protocol.ts"

const token = "test-token-0123456789abcdef"

interface Seen {
  readonly method: string
  readonly url: string
  readonly token: string | undefined
  readonly body: unknown
}

// A fake HttpClient: records each request and answers with `answer`.
const fakeHttp = (answer: (url: string) => Response | "unreachable") => {
  const seen: Array<Seen> = []
  const layer = Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request) =>
    Effect.gen(function*() {
      const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined
      seen.push({ method: request.method, url: request.url, token: request.headers[TOKEN_HEADER], body })
      const response = answer(request.url)
      if (response === "unreachable") {
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, description: "connection refused" })
          })
        )
      }
      return HttpClientResponse.fromWeb(request, response)
    })
  ))
  return { seen, layer }
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })

const ref = { provider: "boat" as const, id: "bx_on" }

describe("browser Command layers", () => {
  it.effect("change POSTs to the server with the token and returns its message", () => {
    const http = fakeHttp(() => json({ _tag: "SucceededChangeMachineState", ref, action: "stop" }))
    return Effect.gen(function*() {
      const message = yield* ChangeMachineState.make({ ...ref, action: "stop" }).effect
      assert.deepStrictEqual(message, PanelMessage.SucceededChangeMachineState({ ref, action: "stop" }))
      assert.deepStrictEqual(http.seen, [{ method: "POST", url: "http://127.0.0.1:4519/api/change", token, body: { ...ref, action: "stop" } }])
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("launch POSTs to the server", () => {
    const http = fakeHttp(() => json({ _tag: "SucceededLaunchMachine", ref, app: "Ghostty", next: null }))
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ ...ref, app: "ghostty" }).effect
      assert.deepStrictEqual(message, PanelMessage.SucceededLaunchMachine({ ref, app: "Ghostty", next: null }))
      assert.strictEqual(http.seen[0]?.url, "http://127.0.0.1:4519/api/launch")
      assert.deepStrictEqual(http.seen[0]?.body, { ...ref, app: "ghostty" })
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("the app list comes from the server; an unreachable server gives no apps", () => {
    const http = fakeHttp((url) => (url.endsWith("/api/apps") ? json([{ id: "ghostty", label: "Ghostty" }]) : "unreachable"))
    return Effect.gen(function*() {
      assert.deepStrictEqual(yield* ListApps.use((fetch) => fetch({})).pipe(Effect.provide(Query.layer())), [{ id: "ghostty", label: "Ghostty" }])
      assert.strictEqual(http.seen[0]?.token, token)
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("an unreachable server is a failed action with a readable line, not a crash", () => {
    const http = fakeHttp(() => "unreachable")
    return Effect.gen(function*() {
      const message = yield* ChangeMachineState.make({ ...ref, action: "resume" }).effect
      assert.deepStrictEqual(
        message,
        PanelMessage.FailedChangeMachineState({ ref, action: "resume", message: "cannot reach the berth server; is berth web still running?" })
      )
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("a refused token says how to fix it", () => {
    const http = fakeHttp(() => new Response("", { status: 401 }))
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ ...ref, app: "ghostty" }).effect
      assert.deepStrictEqual(
        message,
        PanelMessage.FailedLaunchMachine({ ref, message: "the berth server refused this page; open the URL that berth web printed" })
      )
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("another page acting on the same machine is a readable failure", () => {
    const http = fakeHttp(() => new Response("", { status: 409 }))
    return Effect.gen(function*() {
      const message = yield* LaunchMachine.make({ ...ref, app: "ghostty" }).effect
      assert.deepStrictEqual(
        message,
        PanelMessage.FailedLaunchMachine({ ref, message: "another berth page is acting on this machine; wait for it" })
      )
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("the list shows an unreachable server as a failure line", () => {
    const http = fakeHttp(() => "unreachable")
    return Effect.gen(function*() {
      const snapshot = yield* ListMachines.use((fetch) => fetch({})).pipe(Effect.provide(Query.layer()))
      assert.deepStrictEqual(snapshot, {
        machines: [],
        failures: [{ provider: "berth", message: "cannot reach the berth server; is berth web still running?" }]
      })
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })

  it.effect("ssh here is not possible in a browser, and no request is sent", () => {
    const http = fakeHttp(() => json({}))
    return Effect.gen(function*() {
      const message = yield* OpenMachine.make(ref).effect
      assert.deepStrictEqual(
        message,
        PanelMessage.FailedOpenMachine({ ref, message: "ssh here works only in the terminal panel; open the machine in an app" })
      )
      assert.deepStrictEqual(http.seen, [])
    }).pipe(Effect.provide(webCommandLayers({ token, baseUrl: "http://127.0.0.1:4519" }).pipe(Layer.provide(http.layer))))
  })
})
