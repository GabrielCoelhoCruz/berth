import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { BunHttpServer } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { childEnv } from "#core/childEnv"
import { webApp } from "./server.ts"

// The browser bundle. A compiled binary has no source files, so scripts/build.ts
// puts the bundle in BERTH_CLIENT_JS. From source, berth bundles the browser
// entry when the server starts; a build error stops `berth web` with the
// reason, before it prints a URL.
declare const BERTH_CLIENT_JS: string | undefined

const bundleClient = Effect.tryPromise({
  try: async () => {
    const result = await Bun.build({
      entrypoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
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

const buildClient = typeof BERTH_CLIENT_JS === "string" ? Effect.succeed(BERTH_CLIENT_JS) : bundleClient

// Opens the URL in the default browser. The script goes through stdin, so the
// token is never in a process argument list (`ps` shows those to every user).
const openInBrowser = (url: string) =>
  Effect.promise(async () => {
    if (process.platform !== "darwin") return false
    try {
      const proc = Bun.spawn(["/usr/bin/osascript", "-"], {
        stdin: new Blob([`open location ${JSON.stringify(url)}\n`]),
        stdout: "ignore",
        stderr: "ignore",
        env: childEnv()
      })
      return (await proc.exited) === 0
    } catch {
      // No osascript: print the URL instead.
      return false
    }
  })

export const serveWeb = (options: { readonly port: number; readonly open: boolean }) =>
  Effect.gen(function*() {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      return yield* Effect.fail(new Error(`--port must be 1 to 65535, not ${options.port}`))
    }
    const clientJs = yield* buildClient
    // A new token each start: an old URL stops working when berth web restarts.
    const token = randomBytes(24).toString("base64url")
    const base = `http://127.0.0.1:${options.port}/`
    const url = `${base}#t=${token}`
    const server = HttpRouter.serve(webApp({ port: options.port, token, clientJs: Effect.succeed(clientJs) }), {
      disableListenLog: true,
      disableLogger: true
    }).pipe(Layer.provide(BunHttpServer.layer({ port: options.port, hostname: "127.0.0.1" })))

    // Build the server first, so a busy port fails before a URL is printed.
    return yield* Effect.gen(function*() {
      yield* Layer.build(server)
      const opened = options.open && (yield* openInBrowser(url))
      if (opened) {
        yield* Console.error(`berth web: opened ${base} in your browser`)
      } else {
        // Only here does the token reach the terminal: the user asked for the URL.
        yield* Console.error(`berth web: ${url}`)
        yield* Console.error("Keep this URL private: it can stop your machines.")
      }
      yield* Console.error("Ctrl-C stops the server.")
      return yield* Effect.never
    }).pipe(Effect.scoped)
  })
