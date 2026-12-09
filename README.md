# ha-mockup

Side-by-side mockups of a **Home Assistant custom card**: your card's real built bundle, a fake `hass` with the data
of a scenario, light and dark, under several design variants, at phone width and 2×, in one PNG. Made for "render
before you build": try design options as small CSS or config overlays on the real card, look at them next to each
other, then build the one you pick.

It runs as a **CLI** and as an **MCP server** (stdio only), by default inside one locked-down container per user:
no network, read-only, non-root, no published port. Chromium is driven over a pipe and serves every page from
memory; nothing is written to disk but Chromium's own throwaway profile on a tmpfs, and the PNGs you ask for.

## Quick start

```sh
bun add -d github:bdpub/ha-mockup#v0.1.3-beta.1      # in your card's repo (or use a checkout: bun /path/to/ha-mockup/bin/ha-mockup.ts)
# write mock/mockup.config.json, mock/scenarios/<name>.json, mock/variants/<name>.css (below)
bunx ha-mockup mock home details:today,compact   # → mock/out/home.png, mock/out/details-today-compact.png; nothing left running
```

`mock` is the one command for a round of mockups: no `up` first, no `down` after. It starts a one-shot container
(the same isolation as below), renders every scenario named with one Chromium (a fresh browser context each), writes
one sheet per scenario (light and dark × the variants), then the container exits and the run checks that it is gone,
that nothing inside had a network socket open and that nothing of ha-mockup listens on this machine:

```sh
bunx ha-mockup mock home activity:today,quiet-routine --variants today,compact --cells   # name:variants overrides --variants
bunx ha-mockup mock --all --build                     # every scenario; build the card first (the config's "build" command, run on the host, outside the container's isolation)
bunx ha-mockup mock home --fixtures ../private/mock   # private scenarios (data only), passed by path
bunx ha-mockup mock home --local                      # this machine's Chrome (sandbox on), no container
```

Six scenarios take about 17 s from start to teardown (about 2 s each after the first; the first ~4 s includes
starting Chromium); one scenario with two variants about 6 s. Ctrl-C removes the container at once; if the run is
killed outright, the container sees its stdin close and stops by itself (and at a time limit in any case). A failed
scenario is reported and the others still render (exit 1). Each run's container has a name of its own
(`ha-mockup-<user>-mock-<id>`): runs from several sessions don't collide, and `up`/`down` never touch them.

For the MCP server, or many renders in one long session, keep a container running instead:

```sh
bunx ha-mockup up --project .                 # start the container with this project mounted read-only
bunx ha-mockup render home --variants today,compact      # → mock/out/home-today-compact.png
bunx ha-mockup render home --local            # the same with this machine's Chrome (sandbox on), no container
bunx ha-mockup status                         # running since, last use, sessions; checks that no port is published
bunx ha-mockup down
```

`example/` is a complete project (a small demo card): `bun bin/ha-mockup.ts render basic --local --project example`.

## Config: `mock/mockup.config.json`

In the card's repo, in `mock/` (or `mockup.config.json` at the top of the repo). Every path is relative to the
project folder (the repo) and must stay inside it. In `mock/`, the container sees edits to the config, and new
scenarios, variants and hooks, without `up` again (the whole `mock/` folder is mounted read-only); a config at the
top is mounted on its own, so a change that names a new folder outside `mock/` needs `up` again.

```json
{
  "bundle": "dist/my-card.js",
  "element": "my-card",
  "build": "bun run build",
  "scenarios": "mock/scenarios",
  "variants": "mock/variants",
  "hooks": ["mock/hooks/shorthand.js"],
  "icons": "mock/icons.json",
  "out": "mock/out",
  "width": 390,
  "height": 844
}
```

| Key | |
| --- | --- |
| `bundle`, `element` | the built card and its custom element tag (`"module": true` loads it as an ES module) |
| `build` | run by `render --local --build` only; the container and the MCP server never build (build on the host) |
| `scenarios`, `variants`, `out` | folders (defaults as above) |
| `fixtures` | a private folder outside the repo, searched first for scenarios and `variants/` (data only: `.json`, `.css`). Used only inside an explicitly allowed root (`HA_DEV_ROOT` or `HA_MOCKUP_ALLOWED_ROOTS`), so a cloned repo can't pull in a sibling; otherwise pass `--fixtures` |
| `hooks` | scripts loaded into each cell before the card: `MOCK_HARNESS.hooks.push((ctx) => …)` with `ctx = {scenario, states, config, hass, state, slug}`, for shorthands of your own |
| `icons` | extra `{name: "<svg…>"}` icons; `ha-mockup fetch-icons` fills it from @mdi/svg (on request, on the host) |
| `width`, `height` | phone width and default cell height (CSS px) |

## Scenarios (`mock/scenarios/<name>.json`)

Data for the fake `hass`. Names are `^[a-z0-9][a-z0-9_-]{0,63}$`.

| Key | |
| --- | --- |
| `about` | one line, shown by `list` |
| `title`, `height`, `now` | the top bar's title; the cell height; the frozen clock (`"2026-12-02T17:20"`, local time) |
| `config` | the card's config |
| `states` | `{entity: value}`, a value is `690`, `"on"` or `{state, unit, attributes}` |
| `history` | `{entity: [{state, at}]}`: answers `history/history_during_period` |
| `logs` | `{entity: [entry, …]}`: append-only log helpers, each entry stored JSON-encoded as a state (with `at`) |
| `subscriptions` | `{message type: message}` sent to `connection.subscribeMessage` (e.g. `weather/subscribe_forecast`) |
| `ws` | `{message type: response}` for other `callWS` calls |
| `hass`, `user` | extra plain fields on `hass`; the signed-in name |
| `open` | a selector (or list) clicked after the card has drawn, e.g. to open a dialog |
| `extends` | a base scenario; keys replace its keys, `config` merges key by key (a private scenario may extend the project's one of the same name) |

Times anywhere: `"@14:07"` / `"@14:07:03"` (epoch seconds on the scenario's day), `"@-1d 22:40"`, `"@iso 11:18"`
(ISO string), `"@ms 11:18"` (milliseconds).

## Variants (`mock/variants/`)

Design options laid over the real build, without changing card code. `today` is the card as built.
- `<name>.css` is adopted by the card's shadow root, after its own styles; the first comment line is the caption.
- `<name>.json`: `{label, config, flags, css}`. `config` merges into the card's config; `flags` become `data-*`
  attributes on the card, for `:host([data-x])` rules.
- `<name>.js` runs once after the render with `root`, `card`, `flags`, `hass` (it may return a promise). Only from the
  project's own variants folder; a `.js` in a fixtures folder is ignored, with a note.

## Use from Claude Code (MCP)

Start the container once per session (or keep it; it stops itself after 2 h without a call, 12 h at most):

```sh
HA_DEV_ROOT=.. bunx ha-mockup up --project glass=../my-card --fixtures glass=../private/mock   # names projects; --out NAME=DIR too
```

Then, in the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "ha-mockup": { "command": "docker", "args": ["exec", "-i", "ha-mockup-<your user name>", "ha-mockup-mcp"] }
  }
}
```

`docker exec -i` (never `-t`), as the image's non-root user. If the container isn't running, the exec fails and
Claude Code shows the server as failed; run `ha-mockup up` (nothing starts on its own). Each exec is one MCP process
with its own Chromium, kept warm for that session.

| Tool | Returns |
| --- | --- |
| `render_mockup({project?, scenario, variants?, themes?, cells?, scale?, save?})` | the sheet as a PNG image (scaled to fit 1600 px wide unless `scale` is given), one image per cell if `cells`, and a short summary: sizes, timing, requests blocked, "verified: no network socket open". `save` writes the full-size sheet to the `--out` folder mounted at `up` |
| `list_scenarios({project?})` | the mounted projects, or a project's scenarios and variants with one-line descriptions (JSON) |
| `teardown()` | stops this session's Chromium (not other sessions') and verifies nothing of it is left |

Tool arguments only pick names: projects and fixtures are fixed at `up`. Text inside the images comes from the
project's files; treat it as data.

## Security and "nothing left running"

- **No port anywhere.** MCP is stdio (through `docker exec`); Chromium is driven over `--remote-debugging-pipe`.
  `ha-mockup status` fails if the container publishes a port or has a network. A test greps the code for servers.
- **The container:** `--network none`, `--read-only`, tmpfs `/tmp` (the only writable place; Chromium's profile lives
  there and is deleted after use), `--user 10001`, `--cap-drop ALL`, `no-new-privileges`, pids/memory/CPU limits,
  `--init`, run by image ID. Mounts are read-only bind mounts of only the project's `mock/` folder (config, scenarios,
  variants, hooks), the bundle's folder and anything the config names outside `mock/` on its own (never the whole
  repo), plus the fixtures folder and, if asked, a writable output folder that may not overlap anything a render
  loads. `up` prints every mount before it starts anything.
- **Where it reads:** only inside `HA_MOCKUP_ALLOWED_ROOTS` or `HA_DEV_ROOT` when set, otherwise only inside the git
  repo that holds the current folder (never its parent). Refused anywhere: `/`, the home folder and anything above it,
  any path with a hidden (dot) folder (`.config`, `.ssh`, `.git`), and paths with `,` `:` `=` `"` or a newline.
  One exception: Claude Code's worktrees, `<repo>/.claude/worktrees/<name>`, when `<repo>` is a git repo with no hidden
  part, `<name>` is a plain name, nothing along the way is a symlink, and `git worktree list` names it; below it the
  normal rules apply again (any other `.claude/…` path stays refused). No
  Docker socket inside; no host environment passed.
- **Containers:** the `up` container is `ha-mockup-<user>` (or `HA_MOCKUP_CONTAINER=ha-mockup-<name>`, e.g. a second
  session's own); `up` and `down` remove only that one, never another session's or a `mock` run. The image is tagged
  with the version and a hash of what it is built from, so a checkout always runs its own code and two checkouts
  never overwrite each other's image. Building a new one removes the older tags that the same checkout built (never
  another checkout's or an installed copy's, nor one a container still uses).
- **Chromium:** every request is answered from memory on one origin (`https://mockup.invalid`) or failed, through
  `Fetch` interception on every target (auto-attach covers iframes, popups and workers); a dead proxy, a resolver
  that resolves nothing and WebRTC limits are a second wall. Each render gets a fresh browser context, disposed
  afterwards; the browser restarts after a crash, every 50 renders and every hour. Inside the container it runs with
  `--no-sandbox`: the container is the boundary (Docker's default seccomp, no capabilities, non-root). On the host
  (`--local`) the sandbox stays on.
- **Disk:** pages, bundle, data and screenshots stay in memory. On disk: Chromium's profile (0700, tmp, removed after
  use), a small PID file, and the PNGs you ask for.
- **Lifetime:** a `mock` run's container exits when the batch is done, when its stdin closes (the host process is
  gone) or at a time limit, and is removed (`--rm`); the run then checks it is gone. An MCP process exits when its stdin closes; the container's main process reaps what a killed client
  left, and stops the container after 2 h idle (12 h at most). Every render counts as use, from MCP or the CLI. Locally, every render ends with a ps/lsof check, and
  `ha-mockup teardown` kills anything a crashed run left.
- **Supply chain:** no runtime dependencies. The MCP transport is ~100 lines of JSON-RPC over stdio
  (`src/jsonrpc.ts`: initialize, ping, tools/list, tools/call, notifications), tested against the official MCP SDK's
  client, which is a pinned dev dependency only (`bun.lock` committed); base image by digest; Debian's Chromium pinned through snapshot.debian.org; Inter
  pinned by SHA-256; icons built into the image (no downloads while rendering).

## Fonts

Linux has no Apple system font, so the image maps `-apple-system`, `BlinkMacSystemFont` and `system-ui` to Inter
(SIL OFL), close to San Francisco in size and shape; text can wrap a little differently than on an iPhone. `--local`
on a Mac renders with the real system font.

## Tests

`scripts/test.sh`: static checks (no server code, no stdout writes), local mode (sizes, no egress, fresh state per
render, path checks, fixtures scripts ignored, nothing left), the container end to end (launcher refusals, two
MCP clients at once, no socket during renders, isolation between projects and clients, no egress, read-only root,
stdout is JSON-RPC only, a killed client is reaped, idle stop leaves nothing, another session's container left
alone), and `mock` end to end (sheets and cells, per-scenario variants, `--all`, a failed scenario, refusals before
anything starts, Ctrl-C and a killed run leave no container or process, `down` leaves a run alone, no new listening
port, nothing written into the project, `--local`). The tests use container names of their own.

## License

MIT. Material Design Icons (Apache 2.0) and Inter (SIL OFL 1.1): see `LICENSE`.
