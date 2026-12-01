// The browser's Command and query layers. They call `berth web` over HTTP;
// the server runs the same Commands as the terminal panel.
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { ChangeMachineState, LaunchMachine, ListMachines, OpenMachine, PanelMessage, RefreshMachines, Snapshot } from "#panel/Panel"
import { Paths, TOKEN_HEADER } from "./protocol.ts"

const UNREACHABLE = "cannot reach the berth server; is berth web still running?"
const REFUSED = "the berth server refused this page; open the URL that berth web printed"

// One request to the server. Every failure becomes one line a person can read.
const call = <A, I>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Codec<A, I>
): Effect.Effect<A, string> =>
  client.execute(request).pipe(
    Effect.mapError(() => UNREACHABLE),
    Effect.flatMap((response) =>
      response.status === 401 || response.status === 403
        ? Effect.fail(REFUSED)
        : response.status === 409
        ? Effect.fail("another berth page is acting on this machine; wait for it")
        : response.status !== 200
        ? Effect.fail(`the berth server answered HTTP ${response.status}`)
        : HttpClientResponse.schemaBodyJson(schema)(response).pipe(
          Effect.mapError(() => "the berth server sent an answer this page cannot read")
        )
    )
  )

// `baseUrl` is the page's origin, such as `http://127.0.0.1:4519`.
export const webCommandLayers = (options: { readonly token: string; readonly baseUrl: string }) => {
  const withToken = HttpClientRequest.setHeader(TOKEN_HEADER, options.token)
  const post = (path: string, body: unknown) =>
    HttpClientRequest.post(`${options.baseUrl}${path}`).pipe(withToken, HttpClientRequest.bodyJsonUnsafe(body))

  const ChangeMachineStateWeb = ChangeMachineState.toLayer(Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    return ({ provider, id, action }) =>
      call(client, post(Paths.change, { provider, id, action }), PanelMessage).pipe(
        Effect.catch((message) => Effect.succeed(PanelMessage.FailedChangeMachineState({ ref: { provider, id }, action, message })))
      )
  }))

  const LaunchMachineWeb = LaunchMachine.toLayer(Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    return ({ provider, id }) =>
      call(client, post(Paths.launch, { provider, id }), PanelMessage).pipe(
        Effect.catch((message) => Effect.succeed(PanelMessage.FailedLaunchMachine({ ref: { provider, id }, message })))
      )
  }))

  const ListMachinesWeb = ListMachines.toLayer(Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    return () =>
      call(client, HttpClientRequest.get(`${options.baseUrl}${Paths.machines}`).pipe(withToken), Snapshot).pipe(
        Effect.catch((message) => Effect.succeed({ machines: [], failures: [{ provider: "berth", message }] }))
      )
  }))

  // A browser has no terminal to hand to ssh. The page never sends this; the
  // layer exists because the shared update can run it.
  const OpenMachineWeb = OpenMachine.toLayer(({ provider, id }) =>
    Effect.succeed(PanelMessage.FailedOpenMachine({
      ref: { provider, id },
      message: "ssh here works only in the terminal panel; use Ghostty"
    }))
  )

  return Layer.mergeAll(
    ChangeMachineStateWeb,
    LaunchMachineWeb,
    ListMachinesWeb,
    OpenMachineWeb,
    RefreshMachines.toLayer(() => Effect.void)
  )
}
