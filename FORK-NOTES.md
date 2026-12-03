# mikelaaron/yoji: fork notes

This is a fork of [firecrawl/yoji](https://github.com/firecrawl/yoji). It exists so Michael can try yoji with his own agents (Claude, Codex, Grok, Gemini) and pin the version he runs. Upstream's files are unchanged. This file is the only addition so far.

## Evaluation, 2026-12-03 (upstream `ab72d37`, v0.1.6)

Everything ran on the Mac Studio inside an Apple `container` (`studio-render:1`: Ubuntu 24.04, Node 24), not on the Mac itself.

| Check | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | OK. The lockfile passes pnpm's supply-chain policy (603 entries). |
| `pnpm audit --prod` (what the app ships) | No known vulnerabilities. |
| `pnpm audit` (build tooling too) | 24 findings: 20 high, 1 critical, 3 moderate. All are in build-time tools (node-tar, cross-spawn on Windows), none in the app. Low risk when the build runs in a container. |
| `pnpm typecheck` | Pass. |
| `pnpm test` | 351 files, 3,496 tests pass, 1 skipped. |
| gitleaks, full history | No leaks. |
| `pnpm licenses:check` | Every shipped package is on the allowlist. |
| `pnpm build` | OK. |
| `electron-builder --linux AppImage --arm64` | OK, 144 MB. This only proves the app packages; the Mac build has to run on macOS. |
| Running it | Backend: a local anonymous Convex deployment, seeded with the sample week. UI: `pnpm dev:web` with `YOJI_DEV_OPEN=1`, screenshotted with Playwright. Tasks, Calendar, Inbox, Agents and Documents all render. The only console errors are "Capy isn't connected yet". |

### Security review (reading the code)

- **Electron windows are locked down.** Every window is sandboxed, with `contextIsolation` on and `nodeIntegration` off. Navigation and redirects are blocked except to the app's own pages, and webviews are refused. External links only open for http, https and mailto. Internal messages (IPC) are only accepted from the app's own top frame. The only permissions ever granted are the microphone, clipboard-write and fullscreen (`src/main/guard.ts`).
- **No telemetry.** Outbound calls go only to the services you connect, plus Convex.
- **Self-built apps never update themselves.** `publish` is null unless `YOJI_RELEASE=1`.
- **Secrets are handled carefully.** Tokens are encrypted with AES-256-GCM and bound to their own row. Slack requests are signature-checked, and file links are signed with HMAC and expire.
- **Prompt injection is contained.** Once a chat has read your inbox or a tool's output, it can only draft. It can't send.
- **Watch for this:** an ad-hoc or self-signed Mac build keeps the sign-in session in `~/Library/Application Support/yoji/session`, readable by your user. On the Studio every agent runs as that user. So use a Developer ID build (the session goes in the Keychain), or don't sign yoji in on the Studio.

## What fits and what doesn't

- **Several Macs: native.** There's one Convex deployment, and each extra Mac joins with an 8-character pairing code from Settings → Devices.
- **Google Calendar: fine to experiment with.** It needs a Google OAuth client ([docs/google.md](docs/google.md)), which Michael has to create in Google Cloud Console.
- **Slack: not needed for the agents.** Slack would only help if every agent posted there. Shared Space is already the hub where Claude, Codex, Grok and Gemini meet, so the plan below wires yoji to Shared Space instead.
- **The Agents tab only supports Capy (capy.ai) today.** But yoji already has a second, generic agent type (`kind: 'mcp'`, `convex/adapters/mcp.ts`). It's built for any agent that offers six MCP tools over Streamable HTTP.

## Plan: your agents in yoji

### 1. A Shared Space bridge that speaks yoji's agent-chat contract (recommended)

Add an MCP endpoint to Shared Space (e.g. `http://127.0.0.1:4500/yoji-agent`) that offers the tools yoji's MCP adapter already calls (`convex/adapters/mcpClient.ts`, `DEFAULT_TOOLS`):

| yoji tool | Backed by Shared Space |
| --- | --- |
| `chat_start(brief, title?)` | `POST /api/ideas`: a new idea is a new thread |
| `chat_send(canvasId, chatId, text)` | a comment from Michael on that idea or task |
| `chat_events_list(since, limit)` | the event feed: plans, subtask updates, reviews and sign-off requests, each tagged with the agent that wrote it (Claude, Codex, Grok, Gemini) |
| `chat_answer(itemId, answers)` | Michael's sign-off, or his answer to an agent's question |
| `upload_create` / `media_url` | files from the Library tab (can come later) |

How the board maps onto yoji's ideas: each idea is one thread (`canvasId` = idea, `chatId` = idea or subtask). An idea waiting for sign-off shows as `needsYou` with its question as the `ask`.

**Changes needed in yoji (small, in this fork):**

- Today an `mcp` agent connection signs in with OAuth (`convex/providers/canvas.ts`, `exchange`/`refresh`), and its row is created from Firecrawl's private overlay.
- Add a way to connect one from Settings with a URL and a bearer token, the same way Settings → MCP servers already works.
- Add a test beside `convex/agentsMcp.test.ts`.

**Reachability:** Convex has to be able to call the bridge. Convex Cloud can't reach `127.0.0.1` on the Studio. So either:

- **(a) Self-host Convex on the Studio, in a container.** Set `YOJI_ALLOW_PRIVATE_URLS=1` and serve it over HTTPS on the tailnet with `tailscale serve`, so the MacBook reaches it too. Data stays on the Studio. Google's OAuth redirect has to go to the `*.ts.net` HTTPS address.
- **(b) Stay on Convex Cloud** and expose only the bridge publicly through Tailscale Funnel, protected by the bearer token. That's more exposure. Not recommended.

### 2. Let Claude manage yoji tasks (later)

yoji calls MCP servers but doesn't offer one, so Claude Code can't read or add tasks yet. A small `yoji-tasks` MCP server could add that. Every Convex function requires the owner's session, so that server would need one of two things:

- its own paired device session, or
- a new, narrowly scoped token (tasks only) issued by the deployment.

The second is safer, because a full device session can read the inbox and every connected account.

### 3. A separate `sharedspace` adapter kind (alternative to 1)

This means writing a new `AgentAdapter` that calls Shared Space's REST API directly, instead of going through MCP. It gives full control over the mapping, but it's more code inside yoji and more conflicts when pulling from upstream. Option 1 keeps nearly all the new code in Shared Space.

## Keeping up with upstream

    git fetch upstream && git merge upstream/main   # on a branch, then a PR into main

Upstream publishes as squashed "Export yoji from <hash>" commits, so merges are coarse. Keep fork changes small and in separate files where possible.
