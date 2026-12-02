// The environment for the processes berth starts: ssh, apps from apps.json,
// osascript. Provider keys stay in berth, so an app cannot read them.
const PROVIDER_KEYS: ReadonlySet<string> = new Set(["BOAT_API_KEY"])

export const childEnv = (env: Record<string, string | undefined> = process.env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] =>
      entry[1] !== undefined && !PROVIDER_KEYS.has(entry[0])
    )
  )
