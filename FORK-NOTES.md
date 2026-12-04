# mikelaaron/yoji: fork notes

This is a fork of [firecrawl/yoji](https://github.com/firecrawl/yoji). It exists so Michael can try yoji with his own agents (Claude, Codex, Grok, Gemini) and pin the version he runs. Changes from upstream are kept small: one new action in `convex/agents.ts`, one optional argument in `convex/integrations.ts`, a test, and the `studio/` scripts for running it on the Mac Studio. See "What's built" below.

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

## What's built (2026-12-03)

Option 1 below, with (a): a self-hosted backend on the Studio and Shared Space as the agent.

### In this fork

- **`agents.connectMcp({url, token, label?})`** (`convex/agents.ts`). Connects a generic MCP agent (`kind: 'mcp'`) with a URL and a bearer token, with no OAuth.
  - Before saving anything, it checks the token with one `chat_events_list` call.
  - It stores the token sealed (AES-GCM, bound to its row), with no expiry.
  - The same URL updates the same row.
  - It follows the usual URL rules: https only, and no private addresses unless `YOJI_ALLOW_PRIVATE_URLS=1`.
- **`agents.connectMcpFromEnv({url, label?})`** (internal) does the same, but reads the token from the deployment variable `YOJI_MCP_AGENT_TOKEN`. That way the token never appears in a command line or in logs. `studio/connect-shared-space.sh` sets that variable, calls the action, and then removes it.
- **`integrations.saveConnection`** takes an optional `agent` config. Before this, the only source for an agent config was Firecrawl's private overlay.
- **Tests:** `convex/agentsMcpConnect.test.ts`, 5 tests. In the container: `pnpm typecheck` passes, and `pnpm test` passes 3,501 tests with 1 skipped.
- **Not built yet:** a Settings form for `connectMcp`. The composer still says "Message Agent…" instead of the connection's label.

### On the Studio: `studio/`

| File | What it does |
| --- | --- |
| `backend/Containerfile`, `backend/entry.sh` | Builds `yoji-backend:1` from the official Convex backend image, plus `socat`. Inside the container, `127.0.0.1:4501` is forwarded to the host gateway (`192.168.64.1:4501`), where the Shared Space bridge listens. So the agent URL is `http://127.0.0.1:4501/yoji`, a loopback address that `YOJI_ALLOW_PRIVATE_URLS=1` allows over plain http. |
| `backend/run.sh` | Starts the `yoji-backend` container if it isn't running: 4 CPUs, 4 GB, ports 3210/3211 on `127.0.0.1` only. Data is kept in `~/Library/Application Support/yoji-backend/data` (mode 700), and anonymous usage reporting is off. |
| `backend/service.sh install` | A LaunchAgent (`studio.yoji-backend`) that runs `run.sh` at login and every 5 minutes, and one (`studio.yoji-relay`) that keeps `tailnet-relay.mjs` running. |
| `backend/tailnet-relay.mjs` | The backend checks every sign-in against its own `https://…ts.net:8443`, which a container can't reach over Tailscale. `run.sh` points that name at the gateway inside the container, and this relay (on `192.168.64.1:8443`) passes the TLS bytes on to `tailscale serve`, so the backend sees the real certificate. Without it, every signed-in call fails and the app asks you to sign in again. |
| `backend/deploy.sh` | Pushes this checkout's Convex functions to the backend and sets any missing keys: the encryption key, the file-proxy secret, and the JWT keys. Everything runs in a container, and the admin key is passed over stdin. |
| `backend/convex.sh …` | Runs any Convex CLI command against the backend, e.g. `studio/backend/convex.sh data connections`. |
| `claim-code.sh` | Prints a one-time claim code for "Create your account" (the backend keeps only its hash) and asks you to confirm the device that uses it, like `pnpm run setup -- --new-claim-code`. |
| `convex/studio.ts` | `studio:forgetChat`: deletes one MCP agent chat (its turns and their mirrored rows) and can move the connection's event cursor. Used once to remove the test chat (#27) left from testing against a copy of the board, and to move the cursor back to the live board's latest event. Run with `studio/backend/convex.sh run studio:forgetChat '{…}'`. |
| `connect-shared-space.sh` | Creates a new bridge token. Shared Space keeps only its SHA-256. yoji keeps it sealed. |

**Back these up:** `~/Library/Application Support/yoji-backend/data`, and the deployment's `YOJI_ENCRYPTION_KEY`. Without that key, the stored tokens can't be opened.

### To finish (needs Michael)

The backend container is running and deployed. The bridge works against a test copy of the board. What's left:

1. **macOS pop-up.** Connections from the Mac to the container's published ports (`127.0.0.1:3210`) are reset. This is most likely the macOS pop-up that appeared when `container` first published a port (probably Local Network). Answer it, or allow it in System Settings → Privacy & Security → Local Network. Check: `curl http://127.0.0.1:3210/version`.
2. **Tailscale HTTPS.** Turn on HTTPS certificates at https://login.tailscale.com/admin/dns. Then serve the backend on the tailnet:
       tailscale serve --bg --https=443 http://127.0.0.1:3210
       tailscale serve --bg --https=8443 http://127.0.0.1:3211
3. **Keep the backend running:** `~/Developer/yoji/studio/backend/service.sh install`
4. **Shared Space.** Merge the `yoji-bridge` PR, then run `scripts/service.sh restart` in `~/Developer/shared-space`.
5. **Connect:** `~/Developer/yoji/studio/connect-shared-space.sh`
6. **Claim the deployment.** Install yoji (the signed v0.1.6 release is in /Applications on the Studio). In the app, choose "Use a deployment you already have" with `https://michaels-mac-studio.tail8d105e.ts.net`. On "Create your account", run `~/Developer/yoji/studio/claim-code.sh` in a terminal and paste the code it prints into **Code**. The script then shows the device and a check number; answer y if they match the app. Then pair the MacBook from Settings → Devices.
7. **Later:** Google Calendar needs a Google OAuth client ([docs/google.md](docs/google.md)). The redirect goes to the `ts.net` address.

### In Shared Space (branch `yoji-bridge`, separate PR)

`src/yoji.ts` is an MCP endpoint at `http://192.168.64.1:4501/yoji`. It is bound to the container network only and needs a bearer token. Browsers are refused: any request with an `Origin` header gets a 403.

| In yoji | On the board |
| --- | --- |
| Start a chat in the Agents tab | Posts a new idea (`created_by: you via yoji`). Claude plans it. |
| A message in the chat | Added as a comment on the idea. While subtasks are running, a copy also goes to each active subtask. A finished idea goes back to `idea`, so Claude plans again. |
| The Approval / Sign-off card | Shown when an agent asks for approval, or when an idea waits for your final sign-off. **Approve** or **Send back** decides it, the same as on the board. |
| Agent turns | Plans, comments from Claude, Codex, Grok and Gemini, review hand-offs, and failures. Each is labelled with the agent's name. |
| Files | Not yet. The bridge refuses them with `not_supported`. |

Every request is processed once per `requestId`. Tested with 9 `node:test` cases, and end to end through yoji's own UI in a container (`.eval/shots3/`): a question shows as a card, and Approve plus Send answer sets the board's task to approved. A typed message lands as a comment.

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
