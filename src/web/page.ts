// The one HTML page `berth web` serves. It holds no data and no token: the
// bundle reads the token from the URL fragment and fetches the machines.
import { Paths } from "./protocol.ts"

const css = `
:root {
  --bg: #fbfaf8; --fg: #1c1917; --muted: #78716c; --line: #e7e5e4; --row: #ffffff;
  --sel: #fff4e0; --accent: #c2700a; --on: #16a34a; --busy: #ca8a04; --wait: #0284c7;
  --off: #a8a29e; --err: #dc2626; --btn: #f5f5f4;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141210; --fg: #ece8e3; --muted: #9c948b; --line: #2a2622; --row: #1b1815;
    --sel: #2a2118; --accent: #ffb23f; --on: #4ade80; --busy: #facc15; --wait: #38bdf8;
    --off: #737373; --err: #f87171; --btn: #24201c;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 14px/1.5 ui-monospace, "SF Mono", Menlo, monospace; }
.panel { max-width: 960px; margin: 0 auto; padding: 32px 16px; display: flex; flex-direction: column; gap: 16px; }
h1 { margin: 0; font-size: 15px; font-weight: 400; display: flex; gap: 16px; align-items: baseline; }
.brand { color: var(--accent); font-weight: 700; font-size: 18px; }
.count, .meta, .empty, .keys { color: var(--muted); }
.machines { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.row { display: grid; grid-template-columns: 12px minmax(0, 1.4fr) minmax(0, 1fr) 110px minmax(0, 0.8fr) 170px;
  gap: 12px; align-items: center; padding: 10px 14px; background: var(--row); border-top: 1px solid var(--line); cursor: default; }
.row:first-child { border-top: 0; }
.row.selected { background: var(--sel); box-shadow: inset 3px 0 0 var(--accent); }
.name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { width: 10px; height: 10px; border-radius: 50%; background: var(--off); }
.status-running .dot { background: var(--on); }
.status-busy .dot { background: var(--busy); }
.status-starting .dot, .status-stopping .dot, .status-pausing .dot { background: var(--wait); }
.status-error .dot { background: var(--err); }
.state { color: var(--muted); }
.state.busy { color: var(--accent); }
.actions { display: flex; gap: 6px; justify-content: flex-end; }
button { font: inherit; font-size: 13px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--line);
  background: var(--btn); color: var(--fg); cursor: pointer; }
button:hover { border-color: var(--muted); }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
button.primary { border-color: var(--accent); color: var(--accent); }
button.danger { border-color: var(--err); color: var(--err); }
.apps { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin: 0; }
.apps-label { color: var(--muted); font-size: 13px; margin-right: 4px; }
.apps button[aria-pressed="true"] { border-color: var(--accent); background: var(--sel); font-weight: 600; }
.confirm { display: flex; gap: 10px 16px; align-items: center; flex-wrap: wrap; padding: 10px 14px;
  border: 1px solid var(--accent); border-radius: 8px; }
.confirm .question { flex: 1 1 280px; }
.confirm .actions { flex-wrap: nowrap; }
.failures p { margin: 0; color: var(--err); }
.notice { margin: 0; min-height: 1.5em; }
.notice.error { color: var(--err); }
.keys { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; }
kbd { font: inherit; padding: 0 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--fg); }
@media (max-width: 640px) {
  .row { grid-template-columns: 12px minmax(0, 1fr) auto; }
  .row .meta, .row .state { display: none; }
}
`

export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>berth</title>
<style>${css}</style>
</head>
<body>
<div id="app"></div>
<script type="module" src="${Paths.client}"></script>
</body>
</html>
`
