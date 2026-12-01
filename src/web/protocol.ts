// The HTTP contract between the browser panel and `berth web`. Host-neutral:
// the server and the browser bundle both import it.
import { Schema } from "effect"
import { MachineAction, ProviderId } from "#domain/Machine"

export const Paths = {
  machines: "/api/machines",
  change: "/api/change",
  launch: "/api/launch",
  apps: "/api/apps",
  client: "/client.js"
} as const

// Every /api request carries the token that `berth web` printed in the URL.
export const TOKEN_HEADER = "x-berth-token"

export const ChangeArgs = Schema.Struct({ provider: ProviderId, id: Schema.String, action: MachineAction })
export const LaunchArgs = Schema.Struct({ provider: ProviderId, id: Schema.String, app: Schema.String })

// The token is in the URL fragment (`#t=...`), which the browser never sends
// to a server, so it stays out of logs and of the page HTML.
export const tokenFromHash = (hash: string): string | null => {
  const match = /(?:^#|&)t=([A-Za-z0-9_-]{16,128})(?:&|$)/.exec(hash)
  return match === null ? null : match[1]!
}
