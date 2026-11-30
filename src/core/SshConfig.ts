import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { type MachineRef } from "#domain/Machine"
import { SshSetupFailed } from "#domain/errors"
import type { SshAccess } from "./Provider.ts"

// What `ssh -F <configFile> <alias>` needs to reach one machine.
export interface SshTarget {
  readonly alias: string
  readonly configFile: string
}

export const renderSshConfig = (options: {
  readonly alias: string
  readonly access: SshAccess
  readonly identityFile: string
  readonly knownHostsFile: string
}): string =>
  [
    `Host ${options.alias}`,
    `  HostName ${options.access.host}`,
    `  Port ${options.access.port}`,
    `  User ${options.access.user}`,
    `  IdentityFile "${options.identityFile}"`,
    "  IdentitiesOnly yes",
    `  HostKeyAlias ${options.alias}`,
    `  UserKnownHostsFile "${options.knownHostsFile}"`,
    "  StrictHostKeyChecking yes",
    ""
  ].join("\n")

// Values from a provider go into an ssh config file. Anything outside these
// characters could add ssh options, so it is refused.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_HOST = /^[A-Za-z0-9.:_-]{1,255}$/
const SAFE_USER = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_KEY = /^[A-Za-z0-9@.+/=_ -]{16,8192}$/

export class SshConfig extends Context.Service<SshConfig, {
  readonly publicKey: Effect.Effect<string, SshSetupFailed>
  readonly write: (ref: MachineRef, access: SshAccess) => Effect.Effect<SshTarget, SshSetupFailed>
}>()("berth/SshConfig") {
  static readonly layer = (options: { readonly dir: string; readonly identityFile: string }) =>
    Layer.effect(
      SshConfig,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        const publicKey = fs.readFileString(`${options.identityFile}.pub`).pipe(
          Effect.map((text) => text.trim()),
          Effect.mapError(() =>
            new SshSetupFailed({
              ref: { provider: "fake", id: "-" },
              detail: `no public key at ${options.identityFile}.pub`
            })
          )
        )

        const write = (ref: MachineRef, access: SshAccess) =>
          Effect.gen(function*() {
            const fail = (detail: string) => Effect.fail(new SshSetupFailed({ ref, detail }))
            if (!SAFE_ID.test(ref.id)) return yield* fail(`unsafe machine id ${JSON.stringify(ref.id)}`)
            if (!SAFE_HOST.test(access.host)) return yield* fail("unsafe host from provider")
            if (!SAFE_USER.test(access.user)) return yield* fail("unsafe user from provider")
            if (!SAFE_KEY.test(access.hostKey)) return yield* fail("unsafe host key from provider")
            if (!Number.isInteger(access.port) || access.port < 1 || access.port > 65535) {
              return yield* fail(`bad port ${access.port}`)
            }

            const alias = `berth-${ref.provider}-${ref.id}`
            const configFile = path.join(options.dir, `${alias}.conf`)
            const knownHostsFile = path.join(options.dir, `${alias}.known_hosts`)
            const io = (detail: string) => Effect.mapError(() => new SshSetupFailed({ ref, detail }))

            yield* fs.makeDirectory(options.dir, { recursive: true, mode: 0o700 }).pipe(io(`cannot create ${options.dir}`))
            yield* fs.chmod(options.dir, 0o700).pipe(io(`cannot chmod ${options.dir}`))
            yield* fs.writeFileString(knownHostsFile, `${alias} ${access.hostKey}\n`, { mode: 0o600 }).pipe(
              io(`cannot write ${knownHostsFile}`)
            )
            yield* fs.writeFileString(
              configFile,
              renderSshConfig({ alias, access, identityFile: options.identityFile, knownHostsFile }),
              { mode: 0o600 }
            ).pipe(io(`cannot write ${configFile}`))
            // writeFile keeps the mode of a file that already exists.
            yield* fs.chmod(configFile, 0o600).pipe(io(`cannot chmod ${configFile}`))
            yield* fs.chmod(knownHostsFile, 0o600).pipe(io(`cannot chmod ${knownHostsFile}`))
            return { alias, configFile } satisfies SshTarget
          })

        return { publicKey, write }
      })
    )
}
