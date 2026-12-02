// `berth web`: a server on 127.0.0.1 that serves the browser panel and runs
// its Commands. The provider keys stay in this process.
import { timingSafeEqual } from "node:crypto"
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { AppInfo } from "#domain/App"
import { ChangeMachineState, LaunchMachine, PanelMessage, Snapshot } from "#panel/Panel"
import { Apps } from "#core/Opener"
import { Sandboxes } from "#core/Sandboxes"
import { ChangeMachineStateLive, LaunchMachineLive } from "../app/commands.ts"
import { ChangeArgs, LaunchArgs, Paths, TOKEN_HEADER } from "./protocol.ts"
import { page } from "./page.ts"

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Every answer: no caching, no framing (a page that frames berth could trick
// clicks), and scripts only from this server.
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
}

export const webApp = (options: {
  readonly port: number
  readonly token: string
  // The browser bundle. It is built once, on the first request for it.
  readonly clientJs: Effect.Effect<string>
}) =>
  Layer.unwrap(Effect.gen(function*() {
    const sandboxes = yield* Sandboxes
    const apps = yield* Apps
    const commands = yield* Effect.context<ChangeMachineState | LaunchMachine>()
    const clientJs = yield* Effect.cached(options.clientJs)
    // A DNS rebinding attack reaches 127.0.0.1 with another Host header.
    const hosts = new Set([`127.0.0.1:${options.port}`, `localhost:${options.port}`])
    // A browser leaves the default port out of the Host header.
    if (options.port === 80) for (const host of ["127.0.0.1", "localhost"]) hosts.add(host)

    type Handler = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, HttpServerRequest.HttpServerRequest>
    const guarded = (needsToken: boolean, handler: Handler): Handler =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (!hosts.has(request.headers.host ?? "")) return HttpServerResponse.empty({ status: 403 })
        if (needsToken && !sameSecret(request.headers[TOKEN_HEADER] ?? "", options.token)) {
          return HttpServerResponse.empty({ status: 401 })
        }
        return yield* handler
      }).pipe(Effect.map(HttpServerResponse.setHeaders(SECURITY_HEADERS)))

    const message = HttpServerResponse.schemaJson(PanelMessage)

    // One action per machine at a time, across every tab. A tab that stops a
    // machine while another opens it would otherwise open a stopped machine.
    const busy = new Set<string>()
    const oneAtATime = (args: { readonly provider: string; readonly id: string }, run: Handler): Handler =>
      Effect.suspend(() => {
        const key = `${args.provider}:${args.id}`
        if (busy.has(key)) return Effect.succeed(HttpServerResponse.empty({ status: 409 }))
        return Effect.acquireUseRelease(
          Effect.sync(() => busy.add(key)),
          () => run,
          () => Effect.sync(() => busy.delete(key))
        )
      })

    return HttpRouter.addAll([
      HttpRouter.route("GET", "/", guarded(false, Effect.succeed(HttpServerResponse.html(page)))),
      HttpRouter.route(
        "GET",
        Paths.client,
        guarded(false, Effect.map(clientJs, (js) => HttpServerResponse.text(js, { contentType: "text/javascript; charset=utf-8" })))
      ),
      HttpRouter.route(
        "GET",
        Paths.machines,
        guarded(true, Effect.flatMap(sandboxes.listAll, HttpServerResponse.schemaJson(Snapshot)))
      ),
      HttpRouter.route(
        "GET",
        Paths.apps,
        guarded(true, HttpServerResponse.schemaJson(Schema.Array(AppInfo))(apps.list))
      ),
      // The same Commands as the terminal panel. If the browser cancels the
      // request (Esc), the request fiber is interrupted, and so is the Command.
      HttpRouter.route(
        "POST",
        Paths.change,
        guarded(
          true,
          HttpServerRequest.schemaBodyJson(ChangeArgs).pipe(
            Effect.flatMap((args) =>
              oneAtATime(args, ChangeMachineState.make(args).effect.pipe(Effect.provideContext(commands), Effect.flatMap(message)))
            )
          )
        )
      ),
      HttpRouter.route(
        "POST",
        Paths.launch,
        guarded(
          true,
          HttpServerRequest.schemaBodyJson(LaunchArgs).pipe(
            Effect.flatMap((args) =>
              oneAtATime(args, LaunchMachine.make(args).effect.pipe(Effect.provideContext(commands), Effect.flatMap(message)))
            )
          )
        )
      )
    ])
  })).pipe(Layer.provide(Layer.mergeAll(ChangeMachineStateLive, LaunchMachineLive)))
