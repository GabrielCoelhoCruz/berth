import { homedir } from "node:os"
import { join } from "node:path"
import { Config, Effect, FileSystem, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { makeBoatProvider } from "#core/BoatProvider"
import { demoMachines, makeFakeProvider } from "#core/FakeProvider"
import {
  Apps,
  appsFromConfig,
  makeApps,
  makeCommandOpener,
  makeGhosttyOpener,
  makeT3CodeOpener,
  makeTerminalAppOpener
} from "#core/Opener"
import type { ProviderShape } from "#core/Provider"
import { Providers, Sandboxes } from "#core/Sandboxes"
import { SshConfig } from "#core/SshConfig"
import { makeSshHostsProvider } from "#core/SshHosts"
import { SshInclude } from "#core/SshInclude"

// The providers. The hosts in ~/.ssh/config show unless BERTH_SSH_HOSTS=false.
// BOAT_API_KEY turns on boat; BERTH_FAKE=1 adds demo machines.
const ProvidersLive = Layer.effect(
  Providers,
  Effect.gen(function*() {
    const boatKey = yield* Config.option(Config.Redacted("BOAT_API_KEY"))
    const fake = yield* Config.Boolean("BERTH_FAKE").pipe(Config.withDefault(false))
    const sshHosts = yield* Config.Boolean("BERTH_SSH_HOSTS").pipe(Config.withDefault(true))
    const all: Array<ProviderShape> = []
    if (sshHosts) all.push(yield* makeSshHostsProvider({ home: homedir() }))
    if (Option.isSome(boatKey)) all.push(yield* makeBoatProvider(boatKey.value))
    if (fake) all.push(yield* makeFakeProvider(demoMachines, { transition: "3 seconds" }))
    return { all }
  })
).pipe(Layer.provide(FetchHttpClient.layer))

// Where berth writes one ssh config file per machine.
const sshDir = Config.String("BERTH_SSH_DIR").pipe(Config.withDefault(join(homedir(), ".ssh", "berth")))

const SshConfigLive = Layer.unwrap(
  Effect.gen(function*() {
    const identityFile = yield* Config.String("BERTH_SSH_KEY").pipe(Config.withDefault(join(homedir(), ".ssh", "id_ed25519")))
    return SshConfig.layer({ dir: yield* sshDir, identityFile })
  })
)

export const SshIncludeLive = Layer.unwrap(
  Effect.gen(function*() {
    return SshInclude.layer({ home: homedir(), dir: yield* sshDir })
  })
)

// Sandboxes with every live dependency, except the platform (FileSystem, Path).
export const SandboxesLive = Sandboxes.layer({ pollEvery: "2 seconds", waitAtMost: "4 minutes" }).pipe(
  Layer.provide(Layer.mergeAll(ProvidersLive, SshConfigLive))
)

// The ids berth uses itself; apps.json cannot take them.
const BUILT_IN_IDS = ["here", "ghostty", "terminal", "t3code"]

// The built-in apps, then the ones in apps.json. BERTH_APP picks the first one.
export const AppsLive = Layer.effect(
  Apps,
  Effect.gen(function*() {
    const include = yield* SshInclude
    const fs = yield* FileSystem.FileSystem
    const configHome = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.withDefault(join(homedir(), ".config")))
    const file = yield* Config.String("BERTH_APPS_FILE").pipe(Config.withDefault(join(configHome, "berth", "apps.json")))
    const preferred = yield* Config.option(Config.String("BERTH_APP"))
    // No file is normal. A file berth cannot read is a problem that `berth apps` shows.
    const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))
    const text = exists ? yield* fs.readFileString(file).pipe(Effect.result) : null
    const custom = text === null
      ? { specs: [], problems: [] }
      : text._tag === "Success"
      ? appsFromConfig(text.success, { file, reserved: BUILT_IN_IDS })
      : { specs: [], problems: [`${file}: cannot read it`] }
    return makeApps({
      apps: [
        makeGhosttyOpener({}),
        makeTerminalAppOpener({}),
        makeT3CodeOpener({ includeConfigured: include.configured }),
        ...custom.specs.map((spec) => makeCommandOpener(spec))
      ],
      preferred: Option.getOrUndefined(preferred),
      problems: custom.problems
    })
  })
).pipe(Layer.provide(SshIncludeLive))
