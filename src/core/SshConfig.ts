import { createHash } from "node:crypto"
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { type MachineRef } from "#domain/Machine"
import { SshSetupFailed } from "#domain/errors"
import type { SshAccess } from "./Provider.ts"

// What ssh needs to reach one machine. `configFile` is the config berth wrote
// for it, or null for a Host in your own ssh config: then ssh finds that config
// itself, with its usual permission checks and /etc/ssh/ssh_config.
export interface SshTarget {
  readonly alias: string
  readonly configFile: string | null
}

// The ssh arguments after the options: `-F <configFile> <alias>`, or `<alias>`.
export const sshArgs = (target: SshTarget): Array<string> =>
  target.configFile === null ? [target.alias] : ["-F", target.configFile, target.alias]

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
    // Only the key the provider gave us counts, not system-wide records.
    "  GlobalKnownHostsFile none",
    "  StrictHostKeyChecking yes",
    ""
  ].join("\n")

// Values from a provider go into an ssh config file. Anything outside these
// characters could add ssh options, so it is refused.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/
const SAFE_HOST = /^[A-Za-z0-9.:_-]{1,255}$/
const SAFE_USER = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_KEY = /^[A-Za-z0-9@.+/=_ -]{16,8192}$/
// A path goes inside double quotes, and ssh has no escape for a quote.
const SAFE_PATH = /^[^"\u0000-\u001f]+$/

export class SshConfig extends Context.Service<SshConfig, {
  // The public key berth sends to a provider for this machine.
  readonly publicKey: (ref: MachineRef) => Effect.Effect<string, SshSetupFailed>
  readonly write: (
    ref: MachineRef,
    access: SshAccess
  ) => Effect.Effect<SshTarget & { readonly configFile: string }, SshSetupFailed>
}>()("berth/SshConfig") {
  static readonly layer = (paths: { readonly dir: string; readonly identityFile: string }) =>
    Layer.effect(
      SshConfig,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // ssh may run in another directory (a new Ghostty window starts in home),
        // so every path in the config is absolute.
        const options = { dir: path.resolve(paths.dir), identityFile: path.resolve(paths.identityFile) }

        const publicKey = (ref: MachineRef) =>
          fs.readFileString(`${options.identityFile}.pub`).pipe(
            Effect.map((text) => text.trim()),
            Effect.mapError(() =>
              new SshSetupFailed({
                ref,
                detail: `no public key at ${options.identityFile}.pub; set BERTH_SSH_KEY, or make one with ssh-keygen -t ed25519`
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
            if (!SAFE_PATH.test(options.identityFile) || !SAFE_PATH.test(options.dir)) {
              return yield* fail("BERTH_SSH_KEY or BERTH_SSH_DIR has a quote or a control character")
            }

            const alias = `berth-${ref.provider}-${ref.id}`
            const io = (detail: string) => Effect.mapError(() => new SshSetupFailed({ ref, detail }))

            // A new directory is private. An existing one keeps its mode, but only
            // you may write to it: another user could replace a config or a host key pin.
            const exists = yield* fs.exists(options.dir).pipe(io(`cannot read ${options.dir}`))
            if (!exists) {
              yield* fs.makeDirectory(options.dir, { recursive: true, mode: 0o700 }).pipe(io(`cannot create ${options.dir}`))
            }
            // Each directory above it must also be safe, as OpenSSH checks: owned
            // by you or root, and writable by nobody else unless it is sticky (/tmp).
            const uid = process.getuid?.()
            const problemWith = (dir: string, isTarget: boolean) =>
              Effect.map(fs.stat(dir).pipe(io(`cannot read ${dir}`)), (info) => {
                const owner = Option.getOrUndefined(info.uid)
                const sticky = (info.mode & 0o1000) !== 0
                if (owner !== undefined && owner !== uid && (isTarget || owner !== 0)) return `${dir} belongs to another user`
                if ((info.mode & 0o022) !== 0 && (isTarget || !sticky)) return `other users can write to ${dir}; run chmod 700 on it`
                return null
              })
            // A symlink must be yours: another user could point it somewhere else later.
            const link = yield* fs.lstat(options.dir).pipe(io(`cannot read ${options.dir}`))
            if (link.type === "SymbolicLink") {
              if (Option.getOrUndefined(link.uid) !== uid) {
                return yield* Effect.fail(new SshSetupFailed({ ref, detail: `${options.dir} is a symlink of another user, or set BERTH_SSH_DIR to a private directory` }))
              }
            }
            const real = yield* fs.realPath(options.dir).pipe(io(`cannot follow ${options.dir}`))
            if ((yield* fs.stat(real).pipe(io(`cannot read ${real}`))).type !== "Directory") {
              return yield* Effect.fail(new SshSetupFailed({ ref, detail: `${options.dir} is not a directory; set BERTH_SSH_DIR to a private directory` }))
            }
            for (let dir = real, isTarget = true;; dir = path.dirname(dir), isTarget = false) {
              const problem = yield* problemWith(dir, isTarget)
              if (problem !== null) {
                return yield* Effect.fail(new SshSetupFailed({ ref, detail: `${problem}, or set BERTH_SSH_DIR to a private directory` }))
              }
              if (path.dirname(dir) === dir) break
            }
            if (!SAFE_PATH.test(real)) return yield* fail(`${real} has a quote or a control character`)

            // ssh gets the real path that was checked: a symlink could change later.
            const configFile = path.join(real, `${alias}.conf`)
            // One pin file per host key. A config written before a crash keeps
            // pointing at the key that came with its own endpoint.
            const keyId = createHash("sha256").update(access.hostKey).digest("hex").slice(0, 12)
            const knownHostsFile = path.join(real, `${alias}.${keyId}.known_hosts`)
            // Write each file under a temporary name, then rename it, so ssh never reads half a file.
            const writePrivate = (file: string, text: string) => {
              const temp = `${file}.${process.pid}.${Date.now()}.tmp`
              return fs.writeFileString(temp, text, { mode: 0o600 }).pipe(
                Effect.andThen(fs.chmod(temp, 0o600)),
                Effect.andThen(fs.rename(temp, file)),
                Effect.tapError(() => Effect.ignore(fs.remove(temp))),
                io(`cannot write ${file}`)
              )
            }
            // known_hosts first: a config never points at a host key that is not there yet.
            yield* writePrivate(knownHostsFile, `${alias} ${access.hostKey}\n`)
            yield* writePrivate(
              configFile,
              renderSshConfig({ alias, access, identityFile: options.identityFile, knownHostsFile })
            )
            // The config now points at the new pin. An ssh that read the old config
            // a moment ago may still need the old pin, so only pins older than a
            // minute go.
            const files = yield* fs.readDirectory(real).pipe(Effect.orElseSucceed(() => []))
            const ours = path.basename(knownHostsFile)
            const now = Date.now()
            yield* Effect.forEach(
              files.filter((f) => f.startsWith(`${alias}.`) && f.endsWith(".known_hosts") && f !== ours),
              (f) =>
                fs.stat(path.join(real, f)).pipe(
                  Effect.flatMap((info) => {
                    const changed = Option.getOrUndefined(info.mtime)?.getTime() ?? now
                    return now - changed > 60_000 ? fs.remove(path.join(real, f)) : Effect.void
                  }),
                  Effect.ignore
                )
            )
            return { alias, configFile } satisfies SshTarget
          })

        return { publicKey, write }
      })
    )
}
