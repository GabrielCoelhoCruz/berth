# berth

One panel for your dev machines: the hosts in your `~/.ssh/config` and your cloud sandboxes. Pick a machine and press Enter: berth wakes it if needed and opens `ssh` right here. When you leave `ssh`, you are back in the panel. Or press `g` to open it in Ghostty, Terminal, T3 Code or any app.

berth is also a learning project: a real app built with [Effect](https://effect.website) v4 and Effect UI, where one panel runs in the terminal and in the browser. See [How it is built](#how-it-is-built).

![berth in a terminal: a list of machines, ssh into one and back, wake another](docs/demo.gif)

Status: early (v0.1). Tested by hand on macOS. On Linux, the tests and the binary build pass in CI, but nobody has used it by hand yet. The boat provider is tested only against a fake API, not the real boat service. The apps that `g` opens are macOS only; on Linux, add your terminal with `apps.json` (see Apps).

## Install

Each [release](../../releases) has one binary per computer: `berth-macos-arm64`, `berth-linux-x64` and `berth-linux-arm64`. With the GitHub CLI, for an Apple silicon Mac:

```sh
gh release download --repo GabrielCoelhoCruz/berth --pattern berth-macos-arm64
chmod +x berth-macos-arm64 && mv berth-macos-arm64 /usr/local/bin/berth
berth                             # the panel, with the hosts in ~/.ssh/config
```

The binary is not notarized. If you download it with a browser, macOS blocks it; run `xattr -d com.apple.quarantine berth-macos-arm64` first. The Linux binaries need glibc (not Alpine). On an Intel Mac, run from source (below).

## Run from source

You need [Bun](https://bun.sh) 1.4.5 or newer.

```sh
bun install
bun run berth                     # the panel, with the hosts in ~/.ssh/config
BERTH_FAKE=1 bun run berth        # the same, plus demo machines
BOAT_API_KEY=... bun run berth    # the same, plus your boat sandboxes
bun run berth list                # one line per machine (--json for JSON)
bun run berth open <id-or-name>   # wake it if needed and ssh into it
bun run berth open <id-or-name> --in ghostty   # the same, in an app (see Apps)
bun run berth apps                # the apps that can open a machine
bun run berth setup ssh           # once, for T3 Code (see Apps)
bun run berth web                 # the same panel in your browser
```

To keep the key in 1Password:

```sh
echo 'BOAT_API_KEY=op://<vault>/<item>/credential' > .env.op
op run --env-file=.env.op -- bun run berth
```

## Providers

| Provider | Turn it on | Wake and stop | How ssh connects |
|---|---|---|---|
| ssh hosts | On by default. `BERTH_SSH_HOSTS=false` turns it off. | No | `ssh <alias>`: your config as it is, with its keys and jump hosts. |
| [boat](https://boat.dev) (not tested against the real API yet) | `BOAT_API_KEY` | Yes | berth sends your public key, writes a config and pins the host key (see Settings). |
| fake | `BERTH_FAKE=1` | Yes | Demo machines, for a first look. |

The ssh hosts are the concrete `Host` aliases in `~/.ssh/config` and the files it includes. berth skips patterns (`*`, `?`, `!`) and its own `berth-*` aliases. It reads the file again on each refresh, so a new `Host` shows with no restart. berth does not know if a host is up: the row says `ssh host`. berth skips a `user@host` alias (ssh reads it as a user and another host), and follows an `Include` only where ssh applies it to every host: outside a block, under `Host *` or under `Match all`.

berth starts `ssh` and your apps without the provider keys in their environment.

## Browser panel

![The browser panel: four machines with Wake, Stop and Open buttons](docs/web.png)

`berth web` serves the same panel on `http://127.0.0.1:4519` (`--port` to change it) and opens it in your browser on macOS (`--no-open` only prints the URL). On Linux it prints the URL; open it yourself. The page runs the same update as the terminal panel; the server runs the same Commands, so the provider keys never reach the browser.

In the browser, `g` and the row's app button open the machine in the chosen app (see Apps): a browser has no terminal to hand to `ssh`. The "Open in" buttons choose the app. Enter is left to the focused button.

The URL ends with `#t=<token>`. Every API request needs that token, and the server answers only to the Host `127.0.0.1` or `localhost`, so another web page cannot call it. berth opens the browser without putting the token in a process argument, and prints the full URL only with `--no-open`. Keep that URL private: it can stop your machines. A restart makes a new token. Two tabs cannot act on the same machine at once: the second gets "another berth page is acting on this machine".

## Apps

`g` opens the selected machine in an app, and the panel stays. `a` changes the app; `berth apps` lists the apps found on this computer. The first one is the default; `BERTH_APP=<id>` changes it.

| Id | App | What berth does |
|---|---|---|
| `ghostty` | Ghostty (macOS) | A new window runs `ssh`. |
| `terminal` | Terminal.app (macOS) | A new window runs `ssh`. macOS asks once if the app that runs berth may control Terminal. |
| `t3code` | T3 Code (macOS) | Opens T3 Code. In T3 Code, add an SSH environment and pick the host that berth names: the alias for an ssh host, `berth-<provider>-<id>` for a sandbox. T3 Code then installs its server on the machine. |
| any | `apps.json` | Runs your command. |

T3 Code reads only `~/.ssh/config`. Your ssh hosts are already there. For sandboxes, run `berth setup ssh` once: it adds two lines to the top of that file (a comment and `Include ~/.ssh/berth/berth-*.conf`). Delete them to undo. With that line, plain `ssh berth-boat-<id>` also works. berth does not change `~/.ssh/config` in any other way.

To add any other app, write `~/.config/berth/apps.json` (`BERTH_APPS_FILE` to change the path). `argv[0]` is an absolute path. berth fills `{ssh}`, `{alias}` and `{command}` (the full shell-quoted ssh command) in each argument, with no shell in between. An argument that is exactly `{target}` becomes the ssh arguments: `-F <config> <alias>` for a sandbox, `<alias>` for an ssh host.

```json
{ "apps": [
  { "id": "wezterm", "label": "WezTerm", "argv": ["/usr/bin/open", "-na", "WezTerm", "--args", "start", "--", "{ssh}", "{target}"] }
] }
```

This example is not tested yet. `berth apps` shows each entry that berth cannot use, with the reason. An app whose command still runs after 3 s (a terminal in the foreground) counts as opened.

## Keys

| Key | Action |
|---|---|
| ↑ ↓ / j k | Move |
| Enter / o | Open `ssh` here (wakes the machine first) |
| g | Open the machine in the chosen app (see Apps). The panel stays, so you can open many. |
| a | Choose the next app |
| w | Wake (resume) |
| s, then y | Stop. boat keeps the disk unless the sandbox was created with snapshots off. |
| Esc | Close the question, or cancel the action in flight. A cancel during the wake opens no app; an app that macOS already started may still appear. The provider may still finish an action it accepted. |
| r | Refresh |
| q | Quit |

## Settings

| Variable | Default | What it does |
|---|---|---|
| `BOAT_API_KEY` | unset | Turns on the boat provider. Needs the `ssh` action to open machines. |
| `BERTH_FAKE` | `false` | Adds 3 demo machines. |
| `BERTH_SSH_HOSTS` | `true` | Shows the hosts in `~/.ssh/config`. |
| `BERTH_SSH_KEY` | `~/.ssh/id_ed25519` | The private key that ssh uses. berth sends the `.pub` file to the provider. |
| `BERTH_SSH_DIR` | `~/.ssh/berth` | Where berth writes one ssh config and one `known_hosts` file per machine. |
| `BERTH_APP` | the first app found | The app that `g` opens first (an id from `berth apps`). |
| `BERTH_APPS_FILE` | `~/.config/berth/apps.json` | Your own apps (see Apps). |

For a sandbox, berth runs `ssh -F ~/.ssh/berth/<alias>.conf <alias>`, and the host key from the provider is pinned in that machine's `known_hosts`. Only you may write to `BERTH_SSH_DIR`: berth refuses a directory that other users can write to. It changes `~/.ssh/config` only when you run `berth setup ssh`.

## Layout

```
src/domain   Schemas and typed errors
src/core     Provider interface, ssh hosts, boat and fake providers, Sandboxes (list, act and wait, prepare ssh), SshConfig, SshInclude, Opener (apps)
src/panel    The panel's Model, Messages, queries and Commands. Host-neutral: both panels share it.
src/app      Live layers: providers, apps, and the Commands both panels run (commands.ts)
src/tui      The OpenTUI component and the ssh handoff (OpenMachine)
src/web      The browser component, its HTTP Command layers, and the `berth web` server
src/cli      Entry: `berth`, `list`, `open`, `apps`, `setup ssh`, `web`
```

## How it is built

berth is a learning project for [Effect](https://effect.website) v4 and [Effect UI](https://effect.website/blog/releases/effect/42) (`effect/ui`, new in Effect 4.2).

- One panel update (`src/panel/Panel.ts`) drives two hosts: the terminal panel (OpenTUI) and the browser panel (DOM). The update is pure: it returns the next model and the Commands to run.
- Each Command (wake, stop, open, list) is an Effect layer (`src/app/commands.ts`), so the tests run the real update with fake layers.
- Providers are one interface (`src/core/Provider.ts`). Typed errors (`src/domain/errors.ts`) become one readable line in both panels and the CLI.
- Waiting for a machine is `Effect.retry` and `Effect.repeat` with a `Schedule` (`src/core/Sandboxes.ts`).

## Develop

```sh
bun run check   # tsc
bun run test    # vitest under Bun (story, layer and real-frame tests)
bun scripts/build.ts   # one binary for this computer, in dist/
bun run e2e     # the terminal panel and ssh, with a private sshd and tmux
```

berth uses `effect` 4.2.0, with Effect UI from `effect/ui` and the terminal host from `@effect/ui-opentui` 4.2.0. The Effect team says the Effect UI API may still change in a minor release, so the versions are pinned.

## License

MIT. See [LICENSE](LICENSE).
