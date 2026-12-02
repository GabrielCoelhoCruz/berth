import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import {
  type AppOpener,
  appsFromConfig,
  makeApps,
  makeCommandOpener,
  makeGhosttyOpener,
  makeT3CodeOpener,
  makeTerminalAppOpener
} from "./Opener.ts"

const ref = { provider: "fake" as const, id: "fk_api" }
const target = { alias: "berth-fake-fk_api", configFile: "/tmp/my dir/berth-fake-fk_api.conf" }

// A stand-in for `open` or `osascript`: writes one argument per line and its
// stdin to files, prints to stderr, waits, then exits with the code.
const fakeLauncher = (exitCode: number, options: { readonly stderr?: string; readonly sleep?: number } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "berth-open-"))
  const file = join(dir, "launcher")
  const out = join(dir, "argv.txt")
  const stdin = join(dir, "stdin.txt")
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      `for a in "$@"; do printf '%s\\n' "$a"; done > "${out}"`,
      `cat > "${stdin}"`,
      `printf '%s' "${options.stderr ?? ""}" >&2`,
      options.sleep === undefined ? "" : `sleep ${options.sleep}`,
      `exit ${exitCode}`,
      ""
    ].join("\n")
  )
  chmodSync(file, 0o755)
  return {
    file,
    argv: () => readFileSync(out, "utf8").trimEnd().split("\n"),
    ran: () => existsSync(out),
    stdin: () => readFileSync(stdin, "utf8")
  }
}

const mac = { platform: "darwin", hasApp: () => true, findSsh: () => "/usr/bin/ssh" }

describe("Ghostty opener", () => {
  it.live("asks macOS for a new Ghostty window that runs ssh with the berth config", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeGhosttyOpener({ ...mac, launcher: launcher.file })
      assert.strictEqual(yield* opener.open(ref, target), null)
      // Each value is one argument, so a path with a space stays whole.
      assert.deepStrictEqual(launcher.argv(), [
        "-na",
        "Ghostty",
        "--args",
        // A user config with initial-window = false would open no window.
        "--initial-window=true",
        "-e",
        "/usr/bin/ssh",
        "-F",
        "/tmp/my dir/berth-fake-fk_api.conf",
        "berth-fake-fk_api"
      ])
    }))

  it.live("a host from your ssh config runs plain ssh <alias>, so ssh checks that config as usual", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeGhosttyOpener({ ...mac, launcher: launcher.file })
      yield* opener.open({ provider: "ssh", id: "work" }, { alias: "work", configFile: null })
      assert.deepStrictEqual(launcher.argv().slice(-3), ["-e", "/usr/bin/ssh", "work"])
    }))

  it.live("an error from macOS is OpenFailed with its reason", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(1, { stderr: "Unable to find application named 'Ghostty'" })
      const error = yield* Effect.flip(makeGhosttyOpener({ ...mac, launcher: launcher.file }).open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
      assert.include(error.detail, "Unable to find application named 'Ghostty'")
    }))

  it.live("a launcher that cannot start is OpenFailed, not a crash", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(makeGhosttyOpener({ ...mac, launcher: "/nonexistent/berth/open" }).open(ref, target))
      assert.strictEqual(error._tag, "OpenFailed")
    }))

  it.live("check finds the problems that make a launch fail, before any machine wakes", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const linux = makeGhosttyOpener({ ...mac, launcher: launcher.file, platform: "linux" })
      assert.include((yield* Effect.flip(linux.check(ref))).detail, "macOS")
      const noSsh = makeGhosttyOpener({ ...mac, launcher: launcher.file, findSsh: () => null })
      assert.include((yield* Effect.flip(noSsh.check(ref))).detail, "ssh")
      const noApp = makeGhosttyOpener({ ...mac, launcher: launcher.file, hasApp: () => false })
      assert.include((yield* Effect.flip(noApp.check(ref))).detail, "Ghostty is not installed")
      yield* makeGhosttyOpener({ ...mac, launcher: launcher.file }).check(ref)
      assert.isFalse(launcher.ran())
    }))
})

describe("Terminal.app opener", () => {
  it.live("sends AppleScript on stdin; a path with a space and a quote stays one argument", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeTerminalAppOpener({ ...mac, osascript: launcher.file })
      yield* opener.open(ref, { alias: "berth-fake-fk_api", configFile: "/tmp/it's here/a.conf" })
      assert.deepStrictEqual(launcher.argv(), ["-"])
      const script = launcher.stdin()
      assert.include(script, "tell application \"Terminal\"")
      // Shell quoting first ('\''), then AppleScript escaping of \ and ".
      assert.include(script, String.raw`do script "'/usr/bin/ssh' -F '/tmp/it'\\''s here/a.conf' 'berth-fake-fk_api'"`)
    }))

  it.live("outside macOS it is OpenFailed", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(makeTerminalAppOpener({ ...mac, platform: "linux" }).check(ref))
      assert.include(error.detail, "macOS")
    }))

  it.live("osascript that never answers (a permission prompt) is OpenFailed, not a false success", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0, { sleep: 5 })
      const opener = makeTerminalAppOpener({ ...mac, osascript: launcher.file, waitAtMost: "300 millis" })
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.include(error.detail, "permission")
    }))

  it.live("a refused Automation permission (-1743) says where to allow it", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(1, { stderr: "execution error: Not authorized to send Apple events to Terminal. (-1743)" })
      const error = yield* Effect.flip(makeTerminalAppOpener({ ...mac, osascript: launcher.file }).open(ref, target))
      assert.include(error.detail, "Privacy & Security")
    }))
})

describe("T3 Code opener", () => {
  it.live("needs the berth Include in ~/.ssh/config, because T3 Code reads only that file", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeT3CodeOpener({ ...mac, launcher: launcher.file, includeConfigured: Effect.succeed(false) })
      const error = yield* Effect.flip(opener.check(ref))
      assert.strictEqual(error.app, "T3 Code")
      assert.include(error.detail, "berth setup ssh")
      assert.isFalse(launcher.ran())
    }))

  it.live("opens T3 Code by bundle id and says which SSH host to pick there", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeT3CodeOpener({ ...mac, launcher: launcher.file, includeConfigured: Effect.succeed(true) })
      yield* opener.check(ref)
      const next = yield* opener.open(ref, target)
      assert.deepStrictEqual(launcher.argv(), ["-b", "com.t3tools.t3code"])
      assert.include(next ?? "", "berth-fake-fk_api")
    }))

  it.live("a host from your own ssh config needs no Include: T3 Code already sees it", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeT3CodeOpener({ ...mac, launcher: launcher.file, includeConfigured: Effect.succeed(false) })
      const host = { provider: "ssh" as const, id: "work" }
      yield* opener.check(host)
      const next = yield* opener.open(host, { alias: "work", configFile: null })
      assert.include(next ?? "", "pick work")
    }))

  it.live("not installed is OpenFailed", () =>
    Effect.gen(function*() {
      const opener = makeT3CodeOpener({ ...mac, hasApp: () => false, includeConfigured: Effect.succeed(true) })
      assert.include((yield* Effect.flip(opener.check(ref))).detail, "T3 Code is not installed")
    }))
})

describe("command opener (apps.json)", () => {
  it.live("fills {ssh}, {alias} and {command} in each argument; {target} is the ssh arguments", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeCommandOpener(
        { id: "wezterm", label: "WezTerm", argv: [launcher.file, "start", "--", "{ssh}", "{target}", "a={alias}", "x={command}"] },
        { findSsh: () => "/usr/bin/ssh" }
      )
      assert.strictEqual(yield* opener.open(ref, target), null)
      assert.deepStrictEqual(launcher.argv(), [
        "start",
        "--",
        "/usr/bin/ssh",
        "-F",
        "/tmp/my dir/berth-fake-fk_api.conf",
        "berth-fake-fk_api",
        "a=berth-fake-fk_api",
        "x='/usr/bin/ssh' -F '/tmp/my dir/berth-fake-fk_api.conf' 'berth-fake-fk_api'"
      ])
    }))

  it.live("for a host from your ssh config, {target} and {command} have no -F", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0)
      const opener = makeCommandOpener(
        { id: "wezterm", label: "WezTerm", argv: [launcher.file, "{ssh}", "{target}", "x={command}"] },
        { findSsh: () => "/usr/bin/ssh" }
      )
      yield* opener.open({ provider: "ssh", id: "work" }, { alias: "work", configFile: null })
      assert.deepStrictEqual(launcher.argv(), ["/usr/bin/ssh", "work", "x='/usr/bin/ssh' 'work'"])
    }))

  it.live("an app that keeps running (its own terminal) counts as opened after a short wait", () =>
    Effect.gen(function*() {
      const launcher = fakeLauncher(0, { sleep: 5 })
      const opener = makeCommandOpener(
        { id: "kitty", label: "kitty", argv: [launcher.file, "{alias}"] },
        { findSsh: () => "/usr/bin/ssh", grace: "200 millis" }
      )
      const started = Date.now()
      yield* opener.open(ref, target)
      assert.isBelow(Date.now() - started, 3000)
    }))

  it.live("berth can exit while an app from apps.json keeps running", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-open-"))
      const app = join(dir, "fg")
      writeFileSync(app, "#!/bin/sh\nsleep 10\n")
      chmodSync(app, 0o755)
      const script = join(dir, "run.ts")
      writeFileSync(
        script,
        [
          `import { Effect } from "effect"`,
          `import { makeCommandOpener } from ${JSON.stringify(new URL("./Opener.ts", import.meta.url).pathname)}`,
          `const opener = makeCommandOpener({ id: "fg", label: "Fg", argv: [${JSON.stringify(app)}] }, { findSsh: () => "/usr/bin/ssh", grace: "200 millis" })`,
          `await Effect.runPromise(opener.open({ provider: "fake", id: "x" }, { alias: "a", configFile: "/tmp/a.conf" }))`,
          ""
        ].join("\n")
      )
      const started = Date.now()
      const proc = Bun.spawn(["bun", script], { cwd: new URL("../..", import.meta.url).pathname, stdout: "ignore", stderr: "ignore" })
      yield* Effect.promise(() => proc.exited)
      assert.isBelow(Date.now() - started, 6000)
    }))

  it.live("Esc during the wait stops it at once and kills the launcher", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-open-"))
      const file = join(dir, "launcher")
      const pidFile = join(dir, "pid")
      writeFileSync(file, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`)
      chmodSync(file, 0o755)
      const opener = makeTerminalAppOpener({ ...mac, osascript: file, waitAtMost: "30 seconds" })
      const fiber = yield* Effect.forkChild(opener.open(ref, target))
      yield* Effect.sleep("500 millis")
      const started = Date.now()
      yield* Fiber.interrupt(fiber)
      assert.isBelow(Date.now() - started, 2000)
      yield* Effect.sleep("200 millis")
      const pid = Number(readFileSync(pidFile, "utf8"))
      assert.throws(() => process.kill(pid, 0))
    }))

  it.live("a directory is not a program", () =>
    Effect.gen(function*() {
      const opener = makeCommandOpener({ id: "x", label: "X", argv: ["/usr/bin", "{alias}"] }, { findSsh: () => "/usr/bin/ssh" })
      assert.isFalse(opener.installed())
      assert.include((yield* Effect.flip(opener.check(ref))).detail, "/usr/bin")
    }))

  it.live("a failed launcher whose child keeps stderr open still fails within the wait", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-open-"))
      const file = join(dir, "launcher")
      // The background sleep inherits stderr, so the pipe stays open after exit 1.
      writeFileSync(file, "#!/bin/sh\necho boom >&2\nsleep 20 &\nexit 1\n")
      chmodSync(file, 0o755)
      const opener = makeTerminalAppOpener({ ...mac, osascript: file, waitAtMost: "3 seconds" })
      const started = Date.now()
      const error = yield* Effect.flip(opener.open(ref, target))
      assert.isBelow(Date.now() - started, 5000)
      assert.strictEqual(error._tag, "OpenFailed")
    }))

  it.live("a program that is not there fails the check", () =>
    Effect.gen(function*() {
      const opener = makeCommandOpener({ id: "x", label: "X", argv: ["/nonexistent/x", "{alias}"] }, { findSsh: () => "/usr/bin/ssh" })
      assert.include((yield* Effect.flip(opener.check(ref))).detail, "/nonexistent/x")
    }))
})

describe("detached apps", () => {
  it.live("an app that writes to stderr after berth detached keeps running (no broken pipe)", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-detach-"))
      const app = join(dir, "app")
      writeFileSync(app, `#!/bin/sh\nsleep 0.6\necho warning >&2 && echo ok > "${dir}/ok"\n`)
      chmodSync(app, 0o755)
      const opener = makeCommandOpener({ id: "app", label: "App", argv: [app] }, { findSsh: () => "/usr/bin/ssh", grace: "200 millis" })
      yield* opener.open(ref, target)
      yield* Effect.sleep("1500 millis")
      const ok = existsSync(join(dir, "ok"))
      rmSync(dir, { recursive: true })
      assert.isTrue(ok)
    }))
})

describe("child environment", () => {
  it.live("an app from apps.json does not get the provider key berth started with", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "berth-env-"))
      const out = join(dir, "env.txt")
      const script = join(dir, "run.ts")
      writeFileSync(
        script,
        [
          `import { Effect } from "effect"`,
          `import { makeCommandOpener } from ${JSON.stringify(new URL("./Opener.ts", import.meta.url).pathname)}`,
          `const opener = makeCommandOpener({ id: "sh", label: "Sh", argv: ["/bin/sh", "-c", ${JSON.stringify(`env > ${out}`)}] }, { findSsh: () => "/usr/bin/ssh" })`,
          `await Effect.runPromise(opener.open({ provider: "fake", id: "x" }, { alias: "a", configFile: "/tmp/a.conf" }))`,
          ""
        ].join("\n")
      )
      // --no-env-file: a .env in the repo must not reach the dump.
      const proc = Bun.spawn(["bun", "--no-env-file", script], {
        cwd: new URL("../..", import.meta.url).pathname,
        // Only what bun needs: the child writes its environment to a file.
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? dir, BOAT_API_KEY: "not-for-apps" },
        stdout: "ignore",
        stderr: "ignore"
      })
      const exited = yield* Effect.promise(() => proc.exited)
      const env = existsSync(out) ? readFileSync(out, "utf8") : ""
      rmSync(dir, { recursive: true })
      assert.strictEqual(exited, 0)
      assert.notInclude(env, "not-for-apps")
      assert.include(env, "PATH=")
    }))
})

describe("apps.json", () => {
  it("reads valid apps and reports each bad one in one line", () => {
    const result = appsFromConfig(
      JSON.stringify({
        apps: [
          { id: "wezterm", label: "WezTerm", argv: ["/usr/bin/open", "-na", "WezTerm", "--args", "start", "--", "{ssh}"] },
          { id: "here", label: "Here", argv: ["/bin/sh"] },
          { id: "Bad Id", label: "Bad", argv: ["/bin/sh"] },
          { id: "rel", label: "Relative", argv: ["wezterm"] },
          { id: "ghostty", label: "Mine", argv: ["/bin/sh"] }
        ]
      }),
      { file: "/cfg/apps.json", reserved: ["here", "ghostty"] }
    )
    assert.deepStrictEqual(result.specs.map((s) => s.id), ["wezterm"])
    assert.strictEqual(result.problems.length, 4)
    for (const problem of result.problems) assert.include(problem, "/cfg/apps.json")
  })

  it("a file that is not JSON is one problem and no apps", () => {
    const result = appsFromConfig("{nope", { file: "/cfg/apps.json", reserved: [] })
    assert.deepStrictEqual(result.specs, [])
    assert.strictEqual(result.problems.length, 1)
  })
})

describe("the app list", () => {
  const app = (id: string, installed: boolean): AppOpener & { readonly installed: () => boolean } => ({
    id,
    label: id.toUpperCase(),
    installed: () => installed,
    check: () => Effect.void,
    open: () => Effect.succeed(null)
  })

  it.effect("lists installed apps only, the preferred one first", () =>
    Effect.gen(function*() {
      const apps = makeApps({ apps: [app("ghostty", true), app("terminal", true), app("t3code", false)], preferred: "terminal", problems: [] })
      assert.deepStrictEqual(apps.list, [{ id: "terminal", label: "TERMINAL" }, { id: "ghostty", label: "GHOSTTY" }])
      assert.strictEqual((yield* apps.find(ref, "ghostty")).id, "ghostty")
    }))

  it.effect("an app that is not in the list is OpenFailed that names the installed ones", () =>
    Effect.gen(function*() {
      const apps = makeApps({ apps: [app("ghostty", true), app("t3code", false)], preferred: undefined, problems: [] })
      const error = yield* Effect.flip(apps.find(ref, "t3code"))
      assert.strictEqual(error._tag, "OpenFailed")
      assert.include(error.detail, "ghostty")
    }))
})
