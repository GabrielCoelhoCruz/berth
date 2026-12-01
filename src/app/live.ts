import { homedir } from "node:os"
import { join } from "node:path"
import { Config, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { makeBoatProvider } from "#core/BoatProvider"
import { demoMachines, makeFakeProvider } from "#core/FakeProvider"
import { makeGhosttyOpener, TerminalOpener } from "#core/Opener"
import type { ProviderShape } from "#core/Provider"
import { Providers, Sandboxes } from "#core/Sandboxes"
import { SshConfig } from "#core/SshConfig"

// Providers with credentials. BOAT_API_KEY turns on boat; BERTH_FAKE=1 adds demo machines.
const ProvidersLive = Layer.effect(
  Providers,
  Effect.gen(function*() {
    const boatKey = yield* Config.option(Config.Redacted("BOAT_API_KEY"))
    const fake = yield* Config.Boolean("BERTH_FAKE").pipe(Config.withDefault(false))
    const all: Array<ProviderShape> = []
    if (Option.isSome(boatKey)) all.push(yield* makeBoatProvider(boatKey.value))
    if (fake) all.push(yield* makeFakeProvider(demoMachines, { transition: "3 seconds" }))
    return { all }
  })
).pipe(Layer.provide(FetchHttpClient.layer))

const SshConfigLive = Layer.unwrap(
  Effect.gen(function*() {
    const identityFile = yield* Config.String("BERTH_SSH_KEY").pipe(Config.withDefault(join(homedir(), ".ssh", "id_ed25519")))
    const dir = yield* Config.String("BERTH_SSH_DIR").pipe(Config.withDefault(join(homedir(), ".ssh", "berth")))
    return SshConfig.layer({ dir, identityFile })
  })
)

// Sandboxes with every live dependency, except the platform (FileSystem, Path).
export const SandboxesLive = Sandboxes.layer({ pollEvery: "2 seconds", waitAtMost: "4 minutes" }).pipe(
  Layer.provide(Layer.mergeAll(ProvidersLive, SshConfigLive))
)

// The only opener today: a new Ghostty window on macOS.
export const TerminalOpenerLive = Layer.sync(TerminalOpener)(() => makeGhosttyOpener({}))
