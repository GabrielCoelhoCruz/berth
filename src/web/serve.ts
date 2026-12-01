import { randomBytes } from "node:crypto"
import { BunHttpServer } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { webApp } from "./server.ts"

// Bundles the browser entry once, when the server starts. A build error stops
// `berth web` with the reason, before it prints a URL.
const buildClient = Effect.tryPromise({
  try: async () => {
    const result = await Bun.build({
      entrypoints: [new URL("./main.ts", import.meta.url).pathname],
      target: "browser",
      format: "esm",
      minify: true
    })
    if (!result.success || result.outputs[0] === undefined) {
      throw new Error(result.logs.map(String).join("\n"))
    }
    return await result.outputs[0].text()
  },
  catch: (cause) => new Error(`cannot build the browser panel: ${String(cause)}`)
})

export const serveWeb = (options: { readonly port: number; readonly open: boolean }) =>
  Effect.gen(function*() {
    const clientJs = yield* buildClient
    // A new token each start: an old URL stops working when berth web restarts.
    const token = randomBytes(24).toString("base64url")
    const url = `http://127.0.0.1:${options.port}/#t=${token}`
    const server = HttpRouter.serve(webApp({ port: options.port, token, clientJs: Effect.succeed(clientJs) }), {
      disableListenLog: true,
      disableLogger: true
    }).pipe(Layer.provide(BunHttpServer.layer({ port: options.port, hostname: "127.0.0.1" })))

    // Build the server first, so a busy port fails before a URL is printed.
    return yield* Effect.gen(function*() {
      yield* Layer.build(server)
      yield* Console.error(`berth web: ${url}`)
      yield* Console.error("Keep this URL private: it can stop your machines. Ctrl-C stops the server.")
      if (options.open && process.platform === "darwin") {
        yield* Effect.sync(() => Bun.spawn(["/usr/bin/open", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
      }
      return yield* Effect.never
    }).pipe(Effect.scoped)
  })
