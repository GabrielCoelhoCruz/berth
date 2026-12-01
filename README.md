# berth

One terminal panel for your cloud sandboxes. Pick a machine and press Enter: berth wakes it if needed and opens `ssh` right here. When you leave `ssh`, you are back in the panel.

Built with [Effect](https://effect.website) v4 and [Effect UI](https://github.com/Effect-TS/ui) (terminal host, OpenTUI).

Status: early. Providers: boat. InstaBox is next.

## Run

You need [Bun](https://bun.sh) 1.3.14 or newer.

```sh
bun install
BERTH_FAKE=1 bun run berth        # the panel, with demo machines
BOAT_API_KEY=... bun run berth    # the panel, with your boat sandboxes
bun run berth list                # one line per machine (--json for JSON)
bun run berth open <id-or-name>   # wake it if needed and ssh into it
bun run berth open <id-or-name> --in ghostty   # the same, in a new Ghostty window (macOS)
bun run berth web                 # the same panel in your browser
```

To keep the key in 1Password:

```sh
echo 'BOAT_API_KEY=op://<vault>/<item>/credential' > .env.op
op run --env-file=.env.op -- bun run berth
```

## Browser panel

`berth web` serves the same panel on `http://127.0.0.1:4519` (`--port` to change it) and opens it in your browser (`--no-open` only prints the URL). The page runs the same update as the terminal panel; the server runs the same Commands, so the provider keys never reach the browser.

In the browser, `g` and the Ghostty button open the machine in a new Ghostty window: a browser has no terminal to hand to `ssh`. Enter is left to the focused button.

The URL ends with `#t=<token>`. Every API request needs that token, and the server answers only to the Host `127.0.0.1` or `localhost`, so another web page cannot call it. berth opens the browser without putting the token in a process argument, and prints the full URL only with `--no-open`. Keep that URL private: it can stop your machines. A restart makes a new token. Two tabs cannot act on the same machine at once: the second gets "another berth page is acting on this machine".

## Keys

| Key | Action |
|---|---|
| ↑ ↓ / j k | Move |
| Enter / o | Open `ssh` here (wakes the machine first) |
| g | Open `ssh` in a new Ghostty window (macOS). The panel stays, so you can open many. |
| w | Wake (resume) |
| s, then y | Stop. boat keeps the disk unless the sandbox was created with snapshots off. |
| Esc | Close the question, or cancel the action in flight. A cancel during the wake opens no window; a Ghostty window that macOS already accepted may still appear. The provider may still finish an action it accepted. |
| r | Refresh |
| q | Quit |

## Settings

| Variable | Default | What it does |
|---|---|---|
| `BOAT_API_KEY` | unset | Turns on the boat provider. Needs the `ssh` action to open machines. |
| `BERTH_FAKE` | `false` | Adds 3 demo machines. |
| `BERTH_SSH_KEY` | `~/.ssh/id_ed25519` | The private key that ssh uses. berth sends the `.pub` file to the provider. |
| `BERTH_SSH_DIR` | `~/.ssh/berth` | Where berth writes one ssh config and one `known_hosts` file per machine. |

berth never edits `~/.ssh/config`. It runs `ssh -F ~/.ssh/berth/<alias>.conf <alias>`, and the host key from the provider is pinned in that machine's `known_hosts`.

## Layout

```
src/domain   Schemas and typed errors
src/core     Provider interface, boat and fake providers, Sandboxes (list, act and wait, prepare ssh), SshConfig
src/panel    The panel's Model, Messages, query and Commands. Host-neutral, for a browser panel later.
src/tui      The OpenTUI component, the Command layers, ssh handoff
src/web      The browser component, its HTTP Command layers, and the `berth web` server
src/cli      Entry: `berth`, `berth list`, `berth open`
```

## Develop

```sh
bun run check   # tsc
bun run test    # vitest under Bun (story, layer and real-frame tests)
```

Effect UI is not on npm yet. The four `@effect/ui*` packages come from the pinned snapshot `2f268dc` in `vendor/`, with `effect` 4.1.7.
