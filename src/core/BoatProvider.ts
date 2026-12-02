import { Effect, Option, Redacted, Schema } from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import type { Machine, MachineAction, MachineStatus } from "#domain/Machine"
import {
  ActionNotAllowed,
  MachineNotFound,
  ProviderAuthFailed,
  type ProviderFailure,
  ProviderUnavailable,
  RateLimited,
  SshSetupFailed
} from "#domain/errors"
import type { ProviderShape, SshAccess } from "./Provider.ts"

const BASE_URL = "https://boat.dev/api/v1"

// boat API states: https://docs.boat.dev/api/v1.md#sandbox-lifecycle
export const normalizeBoatState = (state: string): MachineStatus => {
  switch (state) {
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
      return "starting"
    case "ready":
    case "idle":
      return "running"
    case "running":
      return "busy"
    case "archiving":
      return "stopping"
    case "archived":
      return "stopped"
    case "error":
    case "cancelled":
      return "error"
    default:
      return "unknown"
  }
}

const BoatSandbox = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.String,
  createdAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String))
})
type BoatSandbox = typeof BoatSandbox.Type

const ListResponse = Schema.Struct({
  sandboxes: Schema.Array(BoatSandbox),
  pageInfo: Schema.optionalKey(Schema.Struct({
    hasMore: Schema.Boolean,
    nextCursor: Schema.NullOr(Schema.String)
  }))
})

const InfoResponse = Schema.Struct({ sandbox: BoatSandbox })

const SshKeyResponse = Schema.Struct({
  machineIp: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sshUser: Schema.optionalKey(Schema.String),
  sshEndpoint: Schema.optionalKey(Schema.NullOr(Schema.String)),
  hostKey: Schema.String
})

const ErrorBody = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String)
})

const toMachine = (sandbox: BoatSandbox): Machine => ({
  ref: { provider: "boat", id: sandbox.id },
  name: sandbox.name ?? sandbox.id,
  status: normalizeBoatState(sandbox.state),
  providerState: sandbox.state,
  createdAt: sandbox.createdAt ?? null,
  size: sandbox.type ?? null
})

// A non-2xx answer, read once: its status, the boat error code and the wait hint.
interface Refusal {
  readonly status: number
  readonly code: string
  readonly retryAfterMs: number | null
}

type Answer =
  | { readonly ok: true; readonly response: HttpClientResponse.HttpClientResponse }
  | { readonly ok: false; readonly refusal: Refusal }

const readRefusal =(response: HttpClientResponse.HttpClientResponse): Effect.Effect<Refusal> =>
  response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
    Effect.option,
    Effect.map((body) => {
      const retryAfter = Number(response.headers["retry-after"])
      const parsed = Option.getOrUndefined(body)
      return {
        status: response.status,
        code: parsed?.code ?? parsed?.message ?? "no_body",
        retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : null
      }
    })
  )

const providerFailure = (refusal: Refusal): ProviderFailure => {
  if (refusal.status === 401) return new ProviderAuthFailed({ provider: "boat" })
  if (refusal.status === 429) return new RateLimited({ provider: "boat", retryAfterMs: refusal.retryAfterMs })
  return new ProviderUnavailable({ provider: "boat", status: refusal.status, detail: refusal.code })
}

export const makeBoatProvider = (apiKey: Redacted.Redacted<string>) =>
  Effect.gen(function*() {
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.prependUrl(BASE_URL),
          HttpClientRequest.bearerToken(Redacted.value(apiKey)),
          HttpClientRequest.acceptJson
        )
      )
    )

    // Sends a request. A transport failure is ProviderUnavailable with status 0.
    // Returns the response when 2xx, or the refusal otherwise.
    const send = (request: HttpClientRequest.HttpClientRequest): Effect.Effect<Answer, ProviderUnavailable> =>
      client.execute(request).pipe(
        Effect.catchTag("HttpClientError", (error) =>
          Effect.fail(new ProviderUnavailable({ provider: "boat", status: 0, detail: error.message }))),
        Effect.flatMap((response): Effect.Effect<Answer> =>
          response.status >= 200 && response.status < 300
            ? Effect.succeed({ ok: true, response })
            : Effect.map(readRefusal(response), (refusal) => ({ ok: false, refusal })))
      )

    const decode = <S extends Schema.Top>(schema: S, response: HttpClientResponse.HttpClientResponse) =>
      response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(schema)),
        Effect.mapError((error) => new ProviderUnavailable({ provider: "boat", status: response.status, detail: `unexpected body: ${error.message}` }))
      ) as Effect.Effect<S["Type"], ProviderUnavailable, S["DecodingServices"]>

    const listPage = (cursor: string | null) =>
      Effect.gen(function*() {
        const answer = yield* send(HttpClientRequest.get("/sandboxes").pipe(
          HttpClientRequest.setUrlParams(cursor === null ? { limit: "200" } : { limit: "200", cursor })
        ))
        if (!answer.ok) return yield* Effect.fail(providerFailure(answer.refusal))
        return yield* decode(ListResponse, answer.response)
      })

    const list: ProviderShape["list"] = Effect.gen(function*() {
      const machines: Array<Machine> = []
      let cursor: string | null = null
      // boat caps a page at 200 sandboxes. 50 pages is far past any real account.
      for (let page = 0; page < 50; page++) {
        const body: typeof ListResponse.Type = yield* listPage(cursor)
        machines.push(...body.sandboxes.map(toMachine))
        if (body.pageInfo?.hasMore !== true || !body.pageInfo.nextCursor) break
        cursor = body.pageInfo.nextCursor
      }
      return machines
    }).pipe(Effect.withSpan("BoatProvider.list"))

    const get: ProviderShape["get"] = (id) =>
      Effect.gen(function*() {
        const answer = yield* send(HttpClientRequest.get(`/sandboxes/${encodeURIComponent(id)}`))
        if (!answer.ok) {
          if (answer.refusal.status === 404) return yield* Effect.fail(new MachineNotFound({ ref: { provider: "boat", id } }))
          return yield* Effect.fail(providerFailure(answer.refusal))
        }
        const body = yield* decode(InfoResponse, answer.response)
        return toMachine(body.sandbox)
      }).pipe(Effect.withSpan("BoatProvider.get", { attributes: { id } }))

    const act: ProviderShape["act"] = (id, action: MachineAction) =>
      Effect.gen(function*() {
        const answer = yield* send(HttpClientRequest.post(`/sandboxes/${encodeURIComponent(id)}/${action}`))
        if (answer.ok) return
        const { refusal } = answer
        if (refusal.status === 404) return yield* Effect.fail(new MachineNotFound({ ref: { provider: "boat", id } }))
        if (refusal.status === 400 || refusal.status === 409) {
          return yield* Effect.fail(new ActionNotAllowed({ ref: { provider: "boat", id }, action, detail: refusal.code }))
        }
        return yield* Effect.fail(providerFailure(refusal))
      }).pipe(Effect.withSpan("BoatProvider.act", { attributes: { id, action } }))

    const sshAccess = (id: string, publicKey: string) =>
      Effect.gen(function*() {
        const answer = yield* send(HttpClientRequest.post(`/sandboxes/${encodeURIComponent(id)}/sshkey`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ key: publicKey })
        ))
        const ref = { provider: "boat" as const, id }
        if (!answer.ok) {
          const { refusal } = answer
          if (refusal.status === 404) return yield* Effect.fail(new MachineNotFound({ ref }))
          if (refusal.status === 400 || refusal.status === 409 || refusal.status === 503) {
            return yield* Effect.fail(new SshSetupFailed({ ref, detail: refusal.code }))
          }
          return yield* Effect.fail(providerFailure(refusal))
        }
        const body = yield* decode(SshKeyResponse, answer.response)
        const endpoint = body.sshEndpoint ?? null
        if (endpoint !== null) {
          const at = endpoint.lastIndexOf(":")
          const port = Number(endpoint.slice(at + 1))
          if (at <= 0 || !Number.isInteger(port)) {
            return yield* Effect.fail(new SshSetupFailed({ ref, detail: `bad sshEndpoint ${endpoint}` }))
          }
          return { host: endpoint.slice(0, at), port, user: body.sshUser ?? "user", hostKey: body.hostKey } satisfies SshAccess
        }
        if (!body.machineIp) return yield* Effect.fail(new SshSetupFailed({ ref, detail: "no machineIp" }))
        return { host: body.machineIp, port: 22, user: body.sshUser ?? "user", hostKey: body.hostKey } satisfies SshAccess
      }).pipe(Effect.withSpan("BoatProvider.sshAccess", { attributes: { id } }))

    return { id: "boat", list, get, act, ssh: { kind: "managed" as const, access: sshAccess } } satisfies ProviderShape
  })
