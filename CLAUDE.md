# ha-mockup: working notes for Claude

Mockups of Home Assistant custom cards: a card's real bundle, a fake `hass`, light/dark × design variants side by
side, rendered by headless Chromium from memory. A CLI and a stdio MCP server. One command for a round of mockups:
`ha-mockup mock <scenario>[:variants] …` (a one-shot locked-down container, teardown verified); the MCP server runs in
one long-lived locked-down container per user (`ha-mockup up`). Public repo: no personal data (names, places, readings) in code, tests or docs.
Enforced by the personal-data guard: `.githooks/` pre-commit and pre-push (once per clone: `git config core.hooksPath .githooks`) and `scripts/check-private.sh --all` in the tests; the denylist lives only in the private home-assistant repo. Never commit or push with `--no-verify`.

## Design principles
Shared by all of the owner's projects; one source, imported here:

@../home-assistant/docs/design-principles.md

## Rules for this repo (from the v0.1.0 security review)
- Never open a port: stdio only for MCP, a CDP pipe for Chromium (never `--remote-debugging-port`), no HTTP server.
  `test/static.ts` fails the build on `Bun.serve`, `createServer`, `.listen(`, HTTP/SSE transports.
- Nothing but JSON-RPC on the MCP server's stdout; errors are `MockupError`s, never `process.exit` in a tool path.
- Tool arguments only pick names (`^[a-z0-9][a-z0-9_-]{0,63}$`); every file is realpath'd inside its folder; scripts
  only from the project's own variants folder; the server never builds.
- Chromium: every request answered from memory or failed; a fresh browser context per render; no network.
- Dependencies: none at runtime (the MCP transport is `src/jsonrpc.ts`); the MCP SDK only for tests, pinned exactly;
  `bun.lock` committed; images by digest.

## Tests
`scripts/test.sh` (static, local mode with this Mac's Chrome, the container end to end, then `mock` end to end;
needs Docker). Tests use container names of their own (`HA_MOCKUP_CONTAINER`); never remove a container you didn't start.
