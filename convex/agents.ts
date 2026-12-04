// Agents: every agent turn, read through the by_external index so the list isn't capped by the
// Inbox's 300 rows, plus the chat-wide versions of the Inbox's read, archive and task link. Each applies
// to every turn of one chat, so the Inbox and Agents never disagree, and a new turn (a fresh row,
// unarchived) brings an archived chat back. Grouping and states live in src/shared/agents.ts.
import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { isOwner, userAction, userMutation, userQuery, type Loaded } from './lib';
import { ensurePolling } from './capy';
import { bindRow, sealInput, sealTokens } from './tokens';
import { call as mcpCall, DEFAULT_TOOLS } from './adapters/mcpClient';
import { cleanServerUrl } from './providers/mcp';
import { nudgePush } from './push';
import { CAPY_CONNECTION, issueTruths, itemIssue, mirrorCanvasChats, mirrorCanvasOutbox, mirrorCanvasRows, threadCaptain, threadFlight } from './agentTables';
import { sortCaptains, type Captain } from '../src/shared/captains';
import type { FlightIssue, FlightThread } from '../src/shared/inFlight';
import { convexOverlay } from './overlay';
import { capyAdapter, capyApiOf, capyKeyToSeal, capyRequest, capyRowData, capyRowOf, type CapyRow } from './adapters/capy';
import { CAPY_SERVER_PROBLEMS, capyHost, capyServerOf } from '../src/shared/capyServer';
import { CAPY_API } from '../src/shared/config';
import { urlRefusal } from './net';
import { mcpAdapter } from './adapters/mcp';
import type { AgentConnection } from '../src/shared/agentAdapter';
import { CANVAS } from '../src/shared/canvasAgent';

declare const process: { env: Record<string, string | undefined> };

/** Every agent turn. Turns never carry images: those are Slack's, and reach the apps only signed, through the Inbox list. */
export const canvasRows = (ctx: QueryCtx): Promise<Omit<Doc<'inbox'>, 'images'>[]> => ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS)).collect();

async function turns(ctx: MutationCtx, canvasId: string, chatId: string) {
  return (await canvasRows(ctx)).filter((i) => i[CANVAS]?.canvasId === canvasId && i[CANVAS].chatId === chatId);
}

const chat = { canvasId: v.string(), chatId: v.string() };

export const list = userQuery({
  args: {},
  handler: async (ctx) => canvasRows(ctx),
});

/** Marks a chat seen (or unread again): every turn's read flag, as the Inbox's setRead does for one row. */
export const review = userMutation({
  args: { ...chat, read: v.optional(v.boolean()) },
  handler: async (ctx, { canvasId, chatId, read = true }) => {
    const rows = await turns(ctx, canvasId, chatId);
    for (const t of rows) if (t.read !== read) await ctx.db.patch(t._id, { read });
    await mirrorCanvasRows(ctx, rows);
    await nudgePush(ctx);
    return null;
  },
});

/**
 * Archives a chat until its next turn, marking it read and unpinned, like the Inbox. Nothing changes in the agent.
 * Bringing it back stamps keptAt, so a chat that had cleared stays in the list for a full window again.
 */
export const archive = userMutation({
  args: { ...chat, archived: v.boolean() },
  handler: async (ctx, { canvasId, chatId, archived }) => {
    const rows = await turns(ctx, canvasId, chatId);
    for (const t of rows) await ctx.db.patch(t._id, archived ? { archived, read: true, pinnedAt: undefined } : { archived, keptAt: Date.now() });
    await mirrorCanvasRows(ctx, rows);
    await nudgePush(ctx);
    return null;
  },
});

/** Pins a chat to the top of Agents (every turn, like read and archive), or unpins it. */
export const pin = userMutation({
  args: { ...chat, pinned: v.boolean() },
  handler: async (ctx, { canvasId, chatId, pinned }) => {
    const at = pinned ? Date.now() : undefined;
    const rows = await turns(ctx, canvasId, chatId);
    for (const t of rows) await ctx.db.patch(t._id, { pinnedAt: at });
    await mirrorCanvasRows(ctx, rows);
    return null;
  },
});

/** Links every turn of a chat to one yoji task, or unlinks it (null). A task can have several chats. */
export const setTask = userMutation({
  args: { ...chat, taskId: v.union(v.string(), v.null()) },
  handler: async (ctx, { canvasId, chatId, taskId }) => {
    const rows = await turns(ctx, canvasId, chatId);
    for (const t of rows) await ctx.db.patch(t._id, { taskId: taskId ?? undefined });
    await mirrorCanvasRows(ctx, rows);
    return null;
  },
});

/**
 * The MCP agent migration: turns each agent connection into an MCP agent connection in place, by writing the agent's config
 * from the private overlay (convex/overlay.ts) onto the row. Nothing else on the row changes, so the token, the chats
 * and the phone stay as they are. New connections get it in integrations:saveConnection; this fills in older rows.
 * Safe to run again: `npx convex run agents:convertCanvas`. Without the overlay it converts nothing.
 */
export const convertCanvas = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ converted: number; left: number }> => {
    const rows = await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).collect();
    const agent = convexOverlay.agent?.().config;
    let converted = 0;
    for (const c of rows) {
      if (c.agent || !agent) continue;
      await ctx.db.patch(c._id, { agent });
      converted++;
    }
    const left = (await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).collect()).filter((c) => !c.agent).length;
    return { converted, left };
  },
});


/**
 * The agents you've connected, in the order the Agents list shows them, with what each can do: Capy while its key is
 * set, then each MCP agent connection (the agent today). The Mac's one agent-chat list builds its filters and row badges from
 * this, and In flight shows only while one of them offers work items. agentConnections rows of the kinds yoji no longer
 * connects ('acp', 'cursor', 'http') stay in the table and are never listed.
 */
export const connections = userQuery({
  args: {},
  handler: async (ctx): Promise<AgentConnection[]> => {
    const row = await capyRowOf(ctx), caps = capyAdapter.capabilities({});
    const capy: AgentConnection[] = row?.secret ? [{ id: row._id, kind: 'capy', label: row.label, status: row.status, capabilities: caps, ...(row.server ? { server: row.server } : {}) }] : [];
    const mcp = (await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', CANVAS)).collect()).flatMap((c): AgentConnection[] =>
      c.agent ? [{ id: c._id, kind: 'mcp', label: c.agent.label, status: c.status, capabilities: mcpAdapter.capabilities(c.agent) }] : []);
    return [...capy, ...mcp];
  },
});

/** Capy's row with its sealed key, for adapters/capy.ts capyConn; null before Capy was ever connected. */
export const capyRow = internalQuery({
  args: {},
  handler: async (ctx): Promise<CapyRow> => capyRowData(ctx),
});

/** A Capy userAction's one read (capy.ts capyAction): whether the caller is the owner, and Capy's row. */
export const capyLoad = internalQuery({
  args: {},
  handler: async (ctx): Promise<Loaded<CapyRow>> => ({ owner: await isOwner(ctx), data: await capyRowData(ctx) }),
});

/**
 * Writes Capy's row: a sealed key, or none to disconnect, with the Capy server it was sealed for (none for Capy's own,
 * which leaves the row as it always was). With onlyNew, a row that's already there stays as it is.
 */
export const saveCapy = internalMutation({
  args: { secret: v.optional(v.string()), server: v.optional(v.object({ web: v.string(), api: v.string() })), onlyNew: v.optional(v.boolean()) },
  handler: async (ctx, { secret, server, onlyNew }): Promise<boolean> => {
    const row = await capyRowOf(ctx), now = Date.now();
    if (row && onlyNew) return false;
    if (row) await ctx.db.patch(row._id, { secret, server, status: 'active', error: undefined, updatedAt: now });
    else await ctx.db.insert('agentConnections', { kind: 'capy', label: 'Capy', secret, ...(server ? { server } : {}), status: 'active', createdAt: now, updatedAt: now });
    if (secret) await ensurePolling(ctx);
    return true;
  },
});

/**
 * Connects Capy with an API key from Capy's settings: checked against Capy first, then stored sealed. `server` is the
 * optional Capy server from Settings → Agents → Capy → Advanced (src/shared/capyServer.ts); left out, or empty, the key
 * goes to Capy's own as it always has. Set, the key is checked on that server and sealed together with its API address
 * (adapters/capy.ts capyKeyToSeal), so it's only ever sent there. A refusal names the server that refused, because a key
 * made on one Capy is turned down by any other.
 */
export const connectCapy = userAction({
  args: { apiKey: v.string(), server: v.optional(v.object({ web: v.string(), api: v.string() })) },
  handler: async (ctx, { apiKey, server: typed }): Promise<null> => {
    const key = apiKey.trim();
    if (!/^\S{8,512}$/.test(key)) throw new ConvexError('That doesn’t look like a Capy API key. Copy the whole key from Capy, with no spaces, and paste it again.');
    const checked = typed ? capyServerOf(typed.web, typed.api) : { server: null };
    if ('problem' in checked) throw new ConvexError(CAPY_SERVER_PROBLEMS[checked.problem]);
    const server = checked.server ?? undefined;
    for (const url of server ? [server.web, server.api] : []) {
      const why = urlRefusal(url);
      if (why) throw new ConvexError(why);
    }
    const at = { table: 'agentConnections', field: 'secret', id: '' } as const;
    const sealed = await sealInput(key, at), secret = server ? await sealInput(capyKeyToSeal(key, server), at) : sealed;
    const conn = { id: 'capy', kind: 'capy' as const, label: 'Capy', config: server ? { server } : {}, secret: key };
    await capyRequest(conn, '/captains').catch((e: unknown) => {
      throw e instanceof ConvexError ? new ConvexError(capyKeyProblem(String(e.data), key, capyApiOf(conn), !!server)) : e;
    });
    await ctx.runMutation(internal.agents.saveCapy, { secret, ...(server ? { server } : {}) });
    const row = await ctx.runQuery(internal.agents.capyRow, {});
    if (row) await bindRow(ctx, 'agentConnections', row._id);
    return null;
  },
});

/**
 * What connecting says when Capy didn't take a key, with the next step in it: for a refusal, why a key gets turned down
 * and where a new one comes from (on a Capy server from Advanced, that a key works only where it was made); for anything
 * else, such as Capy not answering, that the key wasn't saved and to try again. The host is named only off Capy's own API.
 */
export function capyKeyProblem(why: string, key: string, api: string, typedServer: boolean): string {
  if (!why.startsWith('Capy turned the API key down')) return `Couldn’t check the key with Capy: ${why.replace(/\.$/, '')}. The key wasn’t saved, so try again in a minute.`;
  const refused = api === CAPY_API ? 'Capy turned the API key down.' : `Capy turned the API key down at ${capyHost(api)}.`;
  if (typedServer) return `${refused} A key works only on the Capy server it was made on.`;
  const hint = key.startsWith('capy_') ? 'It may have been revoked or expired, or copied only in part.' : 'Capy API keys start with capy_, so check that you copied the key itself.';
  return `${refused} ${hint} Make a new key on Capy’s API page and paste it here.`;
}

/** Disconnects Capy: its row stays, keyless, until you connect a key again. */
export const disconnectCapy = userMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    const row = await capyRowOf(ctx);
    if (row) await ctx.db.patch(row._id, { secret: undefined, server: undefined, updatedAt: Date.now() });
    return null;
  },
});

/**
 * `npx convex run agents:forgetRetired` clears the key of every agentConnections row of a kind yoji no longer connects
 * ('acp', 'cursor', 'http'), which nothing reads or lists, so no secret stays behind for them. The rows stay, keyless.
 * Returns how many keys it cleared. Running it is optional and safe to repeat.
 */
export const forgetRetired = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    let cleared = 0;
    for (const kind of ['acp', 'cursor', 'http'] as const) {
      for (const row of await ctx.db.query('agentConnections').withIndex('by_kind', (q) => q.eq('kind', kind)).collect()) {
        if (!row.secret) continue;
        await ctx.db.patch(row._id, { secret: undefined, updatedAt: Date.now() });
        cleared++;
      }
    }
    return cleared;
  },
});

/** Every agent canvas, by connection, for the 5.5b backfill. */
export const listCanvases = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ connectionId: Id<'connections'>; canvasId: string }[]> => {
    const seen = new Map<string, { connectionId: Id<'connections'>; canvasId: string }>();
    for (const r of await canvasRows(ctx)) if (r[CANVAS]) seen.set(r.connectionId + '|' + r[CANVAS].canvasId, { connectionId: r.connectionId, canvasId: r[CANVAS].canvasId });
    return [...seen.values()];
  },
});

export const mirrorCanvas = internalMutation({
  args: { connectionId: v.id('connections'), canvasId: v.string() },
  handler: async (ctx, { connectionId, canvasId }): Promise<number> => mirrorCanvasChats(ctx, connectionId, canvasId),
});

export const mirrorOutbox = internalMutation({
  args: { connectionId: v.id('connections') },
  handler: async (ctx, { connectionId }): Promise<number> => mirrorCanvasOutbox(ctx, connectionId),
});

/**
 * Fills agentThreads, agentEvents and agentOutbox from every agent chat, one canvas per mutation so a long history
 * stays under Convex's per-mutation limits (after the deploy that adds them: npx convex run agents:backfillCanvasTables). Every write
 * since keeps them in step, so running it again writes nothing.
 */
export const backfillCanvasTables = internalAction({
  args: {},
  handler: async (ctx): Promise<{ canvases: number; wrote: number }> => {
    const canvases = await ctx.runQuery(internal.agents.listCanvases, {});
    let wrote = 0;
    for (const c of canvases) wrote += await ctx.runMutation(internal.agents.mirrorCanvas, c);
    for (const id of new Set(canvases.map((c) => c.connectionId))) wrote += await ctx.runMutation(internal.agents.mirrorOutbox, { connectionId: id });
    return { canvases: canvases.length, wrote };
  },
});

const capyThreads = (ctx: QueryCtx) => ctx.db.query('agentThreads').withIndex('by_external', (q) => q.eq('connectionId', CAPY_CONNECTION)).collect();

/** Your Captains from agentThreads, the same list capy:captains reads from the old tables; the Mac reads this one (5.5c). */
export const captains = userQuery({
  args: {},
  handler: async (ctx): Promise<Captain[]> => sortCaptains((await capyThreads(ctx)).filter((r) => r.parentId === undefined).map(threadCaptain)),
});

/** Your Captains' crew threads in flight from agentThreads, the same as capy:flight. */
export const flight = userQuery({
  args: {},
  handler: async (ctx): Promise<FlightThread[]> => (await capyThreads(ctx)).filter((r) => r.parentId !== undefined).map(threadFlight),
});

/** Your Capy issues in flight from agentWorkItems with what Capy says about them (issueTruths), the same as capy:issues. */
export const workItems = userQuery({
  args: {},
  handler: async (ctx): Promise<FlightIssue[]> => {
    const truths = await issueTruths(ctx);
    return (await ctx.db.query('agentWorkItems').withIndex('by_external', (q) => q.eq('connectionId', CAPY_CONNECTION)).collect()).map((r) => ({ ...itemIssue(r), ...truths.get(r.externalId) }));
  },
});

/**
 * Connects an agent that speaks yoji's agent-chat contract over MCP (docs: FORK-NOTES.md, convex/adapters/mcpClient.ts)
 * with a URL and a bearer token, instead of the private overlay's OAuth sign-in. The token is checked with one events
 * call, sealed like every other token, and stored with no expiry, so it's used until you disconnect or reconnect.
 */
async function connectMcpAgent(ctx: ActionCtx, raw: { url: string; token: string; label?: string }): Promise<null> {
  const url = cleanServerUrl(raw.url);
  if (!url) throw new ConvexError('That isn’t an http(s) URL.');
  const why = urlRefusal(url);
  if (why) throw new ConvexError(why);
  const token = raw.token.trim();
  if (!/^\S{16,512}$/.test(token)) throw new ConvexError('That token is too short or has spaces in it.');
  const label = (raw.label ?? '').trim().slice(0, 60) || new URL(url).host;
  const config = { kind: 'mcp' as const, url, label, tools: DEFAULT_TOOLS };
  await mcpCall(config, token, DEFAULT_TOOLS.events, { limit: 1 }).catch((e: unknown) => {
    throw new ConvexError(`${label} didn’t accept the connection: ${e instanceof Error ? e.message : String(e)}`);
  });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url)));
  const accountId = `url:${Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, '0')).join('')}`;
  const sealed = await sealTokens({ accessToken: token }, '');
  const id = await ctx.runMutation(internal.integrations.saveConnection, { provider: CANVAS, accountId, label, accessToken: sealed.accessToken, agent: config });
  await bindRow(ctx, 'connections', id);
  return null;
}

/** Settings: connect an MCP agent with its URL and a bearer token. */
export const connectMcp = userAction({
  args: { url: v.string(), token: v.string(), label: v.optional(v.string()) },
  handler: async (ctx, args): Promise<null> => connectMcpAgent(ctx, args),
});

/**
 * The same from the deployment's admin (studio/connect-shared-space.sh): the token is read from the deployment's
 * YOJI_MCP_AGENT_TOKEN, which the script pipes in and removes afterwards, so it never appears in a command line.
 */
export const connectMcpFromEnv = internalAction({
  args: { url: v.string(), label: v.optional(v.string()) },
  handler: async (ctx, { url, label }): Promise<null> => {
    const token = process.env.YOJI_MCP_AGENT_TOKEN;
    if (!token) throw new ConvexError('YOJI_MCP_AGENT_TOKEN isn’t set on the deployment.');
    return connectMcpAgent(ctx, { url, token, ...(label ? { label } : {}) });
  },
});
