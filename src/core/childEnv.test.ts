import { assert, describe, it } from "@effect/vitest"
import { childEnv } from "./childEnv.ts"

describe("childEnv", () => {
  it("drops provider keys and keeps what ssh and apps need", () => {
    const env = childEnv({ BOAT_API_KEY: "k", PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent", HOME: "/Users/me" })
    assert.deepStrictEqual(env, { PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent", HOME: "/Users/me" })
  })

  it("drops undefined values", () => {
    assert.deepStrictEqual(childEnv({ A: undefined, B: "b" }), { B: "b" })
  })
})
