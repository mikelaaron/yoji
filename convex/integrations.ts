import { ConvexError, v } from 'convex/values';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from './_generated/server';
import { ensurePolling } from './capy';
import { appTier } from './presence';
import { eventDetailInput, eventFields, mcpAgentConfig, provider } from './integrationsSchema';
import { userMutation, userQuery } from './lib';
import { convexOverlay } from './overlay';
import { canvasAgent, asana, google, providers, slack } from './providers';
import type { McpAgent } from './adapters/mcpClient';
import { ProviderError, rateLimited } from './providers/shared';
import { NO_CALENDAR_ACCESS } from './providers/google';
import { compact, credentials, pkce, usesPkce, type InboxInput, type Provider } from './providers/shared';
import { fetchBytes, MB } from './net';
import { sweepAuthRateLimits } from './authRateLimits';
import { addDays, dayKey, startOfDay, zone } from './providers/time';
import { openToken, sealTokens } from './tokens';
import { dropMirrored } from './agentTables';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

const PROVIDERS: Provider[] = ['google', 'asana', 'slack', CANVAS];
const NAMES: Record<Provider, string> = { google: 'Google Calendar', asana: 'Asana', slack: 'Slack', [CANVAS]: CANVAS_NAME };
const STATE_TTL = 15 * 60_000;
/** Asana re-reads comments on tasks modified this long before the last good sync. */
const OVERLAP = 15 * 60_000;
/** How often the agent is polled while one of its turns started in the last five minutes is running. */
const CANVAS_FAST_POLL = 30_000;
/** How long sync stops asking for the agent's session states after the agent's server refuses the tool; it asks again on its own after. */
const SESSIONS_BACKOFF = 3_600_000;
/** A sync that changed nothing still moves lastSyncAt (or errorAt) forward once it's this old. */
const SYNC_STAMP_EVERY = 5 * 60_000;

export const list = userQuery({
  args: {},
  handler: async (ctx) => {
    const [connections, calendars] = await Promise.all([ctx.db.query('connections').collect(), ctx.db.query('calendars').collect()]);
    return {
      providers: PROVIDERS.map((p) => ({ provider: p, configured: credentials(p) !== null })),
      connections: connections
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((c) => ({
          _id: c._id, provider: c.provider, label: c.label, status: c.status, error: c.error, signedOut: c.signedOut, errorAt: c.errorAt, color: c.color, lastSyncAt: c.lastSyncAt,
          canEdit: c.provider === 'google' && google.canEditEvents(c.scope),
          ...(c.provider === 'slack' ? compact({ me: slack.selfOf(c.meta) }) : {}),
          ...(c.provider === CANVAS ? compact({ web: canvasAgent.agentWeb() }) : {}),
        })),
      calendars: calendars
        .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name))
        .map((c) => ({ _id: c._id, connectionId: c.connectionId, calendarId: c.calendarId, name: c.name, color: c.color, enabled: c.enabled, primary: c.primary, writable: google.writable(c.accessRole), ...(c.sessions ? { sessions: true } : {}) })),
    };
  },
});

function randomState(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Returns the provider's consent URL; the callback must come back within 15 minutes. */
export const startConnect = userMutation({
  args: { provider },
  handler: async (ctx, { provider: p }) => {
    const creds = credentials(p);
    if (!creds) throw new ConvexError(`${NAMES[p]} isn't configured on the server yet`);
    const now = Date.now();
    for (const s of await ctx.db.query('oauthStates').collect()) if (s.createdAt < now - STATE_TTL) await ctx.db.delete(s._id);
    const state = randomState();
    const code = usesPkce(p) ? await pkce() : undefined;
    await ctx.db.insert('oauthStates', compact({ state, provider: p, createdAt: now, verifier: code?.verifier }));
    return { url: providers[p].authorizeUrl(state, creds.clientId, code?.challenge) };
  },
});

/** Single use: the state is deleted whether or not it is still valid. Returns the PKCE verifier ('' without one), or null when invalid. */
export const consumeState = internalMutation({
  args: { state: v.string(), provider },
  handler: async (ctx, { state, provider: p }): Promise<string | null> => {
    const s = await ctx.db.query('oauthStates').withIndex('by_state', (q) => q.eq('state', state)).unique();
    if (!s) return null;
    await ctx.db.delete(s._id);
    return s.provider === p && s.createdAt >= Date.now() - STATE_TTL ? s.verifier ?? '' : null;
  },
});

async function removeConnectionData(ctx: MutationCtx, id: Id<'connections'>, calendarId?: string): Promise<void> {
  const events = await ctx.db.query('events').withIndex('by_connection', (q) => calendarId === undefined ? q.eq('connectionId', id) : q.eq('connectionId', id).eq('calendarId', calendarId)).collect();
  for (const e of events) await ctx.db.delete(e._id);
  const details = await ctx.db.query('eventDetails').withIndex('by_event', (q) => calendarId === undefined ? q.eq('connectionId', id) : q.eq('connectionId', id).eq('calendarId', calendarId)).collect();
  for (const d of details) await ctx.db.delete(d._id);
  if (calendarId !== undefined) return;
  for (const c of await ctx.db.query('calendars').withIndex('by_connection', (q) => q.eq('connectionId', id)).collect()) await ctx.db.delete(c._id);
  for (const i of await ctx.db.query('inbox').withIndex('by_connection', (q) => q.eq('connectionId', id)).collect()) {
    for (const img of i.images ?? []) await ctx.storage.delete(img.storageId);
    await ctx.db.delete(i._id);
  }
  for (const s of await ctx.db.query('slackSends').withIndex('by_connection', (q) => q.eq('connectionId', id)).collect()) await ctx.db.delete(s._id);
}

/**
 * Disconnecting drops the connection and everything synced through it, and revokes its tokens at the provider
 * (revokeTokens) when the provider has a way to.
 */
export const disconnect = userMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const cid = ctx.db.normalizeId('connections', id), c = cid && (await ctx.db.get(cid));
    if (!cid || !c) return null;
    if (providers[c.provider].revoke && c.accessToken) await ctx.scheduler.runAfter(0, internal.integrations.revokeTokens, { id: cid, provider: c.provider, accessToken: c.accessToken, ...(c.refreshToken ? { refreshToken: c.refreshToken } : {}) });
    await removeConnectionData(ctx, cid);
    await dropMirrored(ctx, cid);
    const tick = await tickOf(ctx, cid);
    if (tick) await ctx.db.delete(tick._id);
    await ctx.db.delete(cid);
    return null;
  },
});

/**
 * Revokes a disconnected connection's tokens at the provider, best effort: the connection is already gone, so a failure
 * is logged with its status only and nothing retries.
 */
export const revokeTokens = internalAction({
  args: { id: v.string(), provider, accessToken: v.string(), refreshToken: v.optional(v.string()) },
  handler: async (_ctx, { id, provider: p, accessToken: access, refreshToken: refresh }): Promise<null> => {
    try {
      const accessToken = await openToken(access, { table: 'connections', field: 'accessToken', id });
      const refreshToken = refresh ? await openToken(refresh, { table: 'connections', field: 'refreshToken', id }) : undefined;
      await providers[p].revoke?.({ accessToken, ...(refreshToken ? { refreshToken } : {}) });
    } catch (e) {
      console.warn(`${NAMES[p]}: revoking on disconnect failed (${e instanceof ProviderError ? e.status : 'not sent'})`);
    }
    return null;
  },
});

/** Turning a calendar off drops its events; turning it on fetches them. */
export const setCalendar = userMutation({
  args: { id: v.string(), enabled: v.optional(v.boolean()), color: v.optional(v.string()) },
  handler: async (ctx, { id, enabled, color }) => {
    const cid = ctx.db.normalizeId('calendars', id), cal = cid && await ctx.db.get(cid);
    if (!cal) throw new ConvexError('This calendar no longer exists');
    if (color !== undefined && !/^#[0-9a-f]{6}$/i.test(color)) throw new ConvexError('Colors are #rrggbb');
    await ctx.db.patch(cal._id, { ...(enabled === undefined ? {} : { enabled }), ...(color === undefined ? {} : { color }) });
    if (enabled === false && cal.enabled) await removeConnectionData(ctx, cal.connectionId, cal.calendarId);
    if (enabled === true && !cal.enabled) await ctx.scheduler.runAfter(0, internal.integrations.syncConnection, { id: cal.connectionId });
    return null;
  },
});

/** `manual` is Settings' Sync now, which waits for lastSyncAt to move. */
export const syncNow = userMutation({
  args: { id: v.optional(v.string()), manual: v.optional(v.boolean()) },
  handler: async (ctx, { id, manual }) => {
    if (id === undefined) {
      await syncEvery(ctx);
      return null;
    }
    const cid = ctx.db.normalizeId('connections', id);
    if (!cid || !(await ctx.db.get(cid))) throw new ConvexError('This connection no longer exists');
    await ctx.scheduler.runAfter(0, internal.integrations.syncConnection, manual ? { id: cid, manual } : { id: cid });
    return null;
  },
});

/** Sync now, from Settings or the Inbox: one connection, or with no id every connection of `only`'s providers (all by default). */
async function syncEvery(ctx: MutationCtx, only?: Provider[]): Promise<void> {
  const all = (await ctx.db.query('connections').collect()).filter((c) => !only || only.includes(c.provider));
  for (const [i, c] of all.entries()) await ctx.scheduler.runAfter(i * 2000, internal.integrations.syncConnection, { id: c._id });
}

/**
 * How often each connection syncs while something listens (presence.ts): an app is open or a phone is registered for
 * pushes. Each connection is synced by its own chain (scheduleTick), so a provider nobody connected costs nothing. While
 * nothing listens a chain stops after its sync, and the keepSyncing cron syncs each connection once every 10 minutes
 * instead, until an app comes back and pulls every chain in.
 */
const TICK_EVERY: Record<Provider, number> = { google: 5 * 60_000, asana: 2 * 60_000, slack: 2 * 60_000, [CANVAS]: 2 * 60_000 };

const tickOf = (ctx: QueryCtx, id: Id<'connections'>) => ctx.db.query('syncTicks').withIndex('by_connection', (q) => q.eq('connectionId', id)).unique();

async function saveTick(ctx: MutationCtx, id: Id<'connections'>, job: Id<'_scheduled_functions'>): Promise<void> {
  const row = await tickOf(ctx, id);
  if (row) await ctx.db.patch(row._id, { job });
  else await ctx.db.insert('syncTicks', { connectionId: id, job });
}

/** The connection's next sync if it is waiting to run, or with `running`, running now; null when its chain has stopped. */
async function waitingTick(ctx: QueryCtx, id: Id<'connections'>, running = false) {
  const job = (await tickOf(ctx, id))?.job;
  const row = job && (await ctx.db.system.get(job));
  return row && (row.state.kind === 'pending' || (running && row.state.kind === 'inProgress')) ? row : null;
}

/**
 * Schedules the connection's next sync `delay` ms out and records it on its syncTicks row, unless one is already
 * waiting: one chain per connection, found without scanning the scheduler.
 */
async function scheduleTick(ctx: MutationCtx, id: Id<'connections'>, delay: number): Promise<void> {
  if (!(await ctx.db.get(id)) || (await waitingTick(ctx, id))) return;
  await saveTick(ctx, id, await ctx.scheduler.runAfter(delay, internal.integrations.syncConnection, { id }));
}

/** After a sync: the chain's next one at TICK_EVERY, or none while nothing listens (the keepSyncing cron takes over). */
async function continueChain(ctx: MutationCtx, c: Doc<'connections'>): Promise<void> {
  if ((await appTier(ctx)) !== 'away') await scheduleTick(ctx, c._id, TICK_EVERY[c.provider]);
}

/** Starts the connection's chain again `delay` ms out if it has stopped (after a deploy, or a sync that died). */
async function keepTicking(ctx: MutationCtx, id: Id<'connections'>, delay: number): Promise<void> {
  if (!(await waitingTick(ctx, id, true))) await scheduleTick(ctx, id, delay);
}

/**
 * Each app's heartbeat: every minute while it's in the foreground (the Mac window shown, the phone app active), and
 * with `hidden` every few minutes while a Mac runs with its window hidden (presence.ts). Coming back after nothing
 * listened pulls in every connection's sync and the Captain poll. Each beat also restarts a chain that stopped, so a
 * deploy never leaves an open app waiting for the cron.
 */
export const foreground = userMutation({
  args: { hidden: v.optional(v.boolean()) },
  handler: async (ctx, { hidden }): Promise<null> => {
    const now = Date.now(), was = await appTier(ctx, now), row = await ctx.db.query('presence').first();
    if (row) await ctx.db.patch(row._id, hidden ? { openAt: now } : { at: now, openAt: now });
    else await ctx.db.insert('presence', { at: hidden ? 0 : now, openAt: now });
    for (const [i, c] of (await ctx.db.query('connections').collect()).entries()) {
      const job = await waitingTick(ctx, c._id, true);
      const pull = was === 'away';
      if (job && !(pull && job.state.kind === 'pending' && job.scheduledTime > now + 1000)) continue;
      if (job) await ctx.scheduler.cancel(job._id);
      await scheduleTick(ctx, c._id, pull ? 0 : i * 2000);
    }
    if (was === 'away') await ensurePolling(ctx);
    return null;
  },
});

/**
 * The one cron (crons.ts), every 10 minutes: syncs every connection whose chain isn't waiting, which restarts a chain
 * that stopped (after a deploy, or a sync that died) and, while nothing listens, is each connection's only sync. Also
 * restarts the Captain poll while something listens, clears what Convex Auth leaves in authRateLimits (auth.ts), and
 * runs the one-off prefs migration until it has.
 */
export const keepSyncing = internalMutation({
  args: {},
  handler: async (ctx): Promise<null> => {
    for (const [i, c] of (await ctx.db.query('connections').collect()).entries()) await keepTicking(ctx, c._id, i * 2000);
    await ensurePolling(ctx);
    await sweepAuthRateLimits(ctx);
    if (!(await ctx.db.query('prefs').withIndex('by_name', (q) => q.eq('name', 'clearChatsMigrated')).unique())) await ctx.scheduler.runAfter(0, internal.prefs.migrate, {});
    return null;
  },
});

/** Every connection of the given providers (all of them by default) now, errored ones included, so a fixed problem clears: `npx convex run integrations:syncAll`. */
export const syncAll = internalMutation({
  args: { only: v.optional(v.array(provider)) },
  handler: async (ctx, { only }): Promise<null> => {
    await syncEvery(ctx, only);
    return null;
  },
});

export const getConnection = internalQuery({
  args: { id: v.id('connections') },
  handler: async (ctx, { id }): Promise<Doc<'connections'> | null> => ctx.db.get(id),
});

/** Re-pulls a connection's whole window (not just what changed), e.g. `npx convex run integrations:resync '{"id":"…"}'`. */
export const resync = internalMutation({
  args: { id: v.id('connections') },
  handler: async (ctx, { id }): Promise<null> => {
    await ctx.db.patch(id, { lastSyncAt: undefined });
    await ctx.scheduler.runAfter(0, internal.integrations.syncConnection, { id });
    return null;
  },
});

/**
 * One connection per provider account; reconnecting refreshes its tokens and clears errors. An agent row gets the agent's MCP agent config from the overlay (convex/overlay.ts) when it has none yet.
 */
export const saveConnection = internalMutation({
  args: {
    provider,
    accountId: v.string(),
    label: v.string(),
    accessToken: v.string(),
    refreshToken: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    scope: v.optional(v.string()),
    meta: v.optional(v.any()),
    /** An MCP agent's config given by the caller (agents.connectMcp); otherwise it comes from the overlay. */
    agent: v.optional(mcpAgentConfig),
  },
  handler: async (ctx, { agent: given, ...a }): Promise<Id<'connections'>> => {
    const existing = await ctx.db.query('connections').withIndex('by_provider', (q) => q.eq('provider', a.provider).eq('accountId', a.accountId)).unique();
    const agent = a.provider !== CANVAS ? undefined : given ?? (!existing?.agent ? convexOverlay.agent?.().config : undefined);
    let id: Id<'connections'>;
    if (existing) {
      id = existing._id;
      await ctx.db.patch(id, {
        ...a,
        ...(agent ? { agent } : {}),
        refreshToken: a.refreshToken ?? existing.refreshToken,
        meta: { ...(existing.meta ?? {}), ...(a.meta ?? {}) },
        status: 'active',
        error: undefined,
        lastSyncAt: undefined,
      });
    } else {
      id = await ctx.db.insert('connections', { ...a, ...(agent ? { agent } : {}), status: 'active', createdAt: Date.now() });
    }
    await ctx.scheduler.runAfter(0, internal.integrations.syncConnection, { id });
    return id;
  },
});

export const saveTokens = internalMutation({
  args: { id: v.id('connections'), accessToken: v.string(), refreshToken: v.optional(v.string()), expiresAt: v.optional(v.number()), scope: v.optional(v.string()) },
  handler: async (ctx, { id, scope, ...tokens }): Promise<null> => {
    if (await ctx.db.get(id)) await ctx.db.patch(id, scope ? { ...tokens, scope } : tokens);
    return null;
  },
});

/** Equal as stored: key order and keys holding undefined don't count. */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = (o: object) => Object.entries(o).filter(([, x]) => x !== undefined).map(([k]) => k);
  const ka = keys(a), kb = keys(b);
  return ka.length === kb.length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Whether an agent fast poll for this connection is already waiting to run; those are scheduled CANVAS_FAST_POLL ahead. */
async function syncWaiting(ctx: MutationCtx, id: Id<'connections'>): Promise<boolean> {
  const jobs = await ctx.db.system.query('_scheduled_functions').withIndex('by_creation_time', (q) => q.gt('_creationTime', Date.now() - CANVAS_FAST_POLL - 60_000)).collect();
  return jobs.some((j) => j.name.endsWith('syncConnection') && j.state.kind === 'pending' && (j.args[0] as { id?: string } | undefined)?.id === id);
}

/**
 * Records a sync's outcome and continues the connection's chain (continueChain) unless a sync is waiting. Every write
 * to the row reruns integrations:list on every open app, so a sync that changed nothing leaves it alone unless its
 * timestamp is SYNC_STAMP_EVERY old or `stamp` (a manual sync) asks. `fastPoll` schedules an extra sync that many ms out, unless one is already waiting.
 */
export const finishSync = internalMutation({
  args: { id: v.id('connections'), error: v.optional(v.string()), signedOut: v.optional(v.boolean()), meta: v.optional(v.any()), stamp: v.optional(v.boolean()), fastPoll: v.optional(v.number()) },
  handler: async (ctx, { id, error, signedOut, meta, stamp, fastPoll }): Promise<null> => {
    const c = await ctx.db.get(id);
    if (!c) return null;
    if (fastPoll && !(await syncWaiting(ctx, id))) await ctx.scheduler.runAfter(fastPoll, internal.integrations.syncConnection, { id });
    const ok = error === undefined;
    const next = ok
      ? { status: 'active' as const, error: undefined, signedOut: undefined, errorAt: undefined, ...(meta === undefined ? {} : { meta }) }
      : { status: 'error' as const, error, signedOut: signedOut || undefined };
    const changed = Object.entries(next).some(([k, x]) => !same((c as Record<string, unknown>)[k], x));
    const at = ok ? c.lastSyncAt : c.errorAt, now = Date.now();
    if (changed || stamp || at === undefined || at <= now - SYNC_STAMP_EVERY) await ctx.db.patch(id, ok ? { ...next, lastSyncAt: now } : { ...next, errorAt: now });
    await continueChain(ctx, c);
    return null;
  },
});

/**
 * Drops one person from a Slack connection's cached people (meta.users), so the next lookup reads them afresh. One-off:
 * `npx convex run integrations:forgetSlackUser '{"id":"…","user":"U…"}'`.
 */
export const forgetSlackUser = internalMutation({
  args: { id: v.id('connections'), user: v.string() },
  handler: async (ctx, { id, user }): Promise<boolean> => {
    const c = await ctx.db.get(id);
    const users = c?.meta?.users as Record<string, unknown> | undefined;
    if (c?.provider !== 'slack' || !users?.[user]) return false;
    const { [user]: _, ...rest } = users;
    await ctx.db.patch(id, { meta: { ...c.meta, users: rest } });
    return true;
  },
});

/** People an opened conversation had to look up, kept so the next open doesn't look them up again. */
export const rememberSlackUsers = internalMutation({
  args: { id: v.id('connections'), users: v.any() },
  handler: async (ctx, { id, users }): Promise<null> => {
    const c = await ctx.db.get(id);
    if (c?.provider === 'slack') await ctx.db.patch(id, { meta: mergeMeta(c.meta, { users }) });
    return null;
  },
});

/** `patch` over the connection's meta as it is now: people merged, keys set to null dropped (Convex drops undefined in arguments). */
function mergeMeta(meta: Record<string, unknown> | undefined, patch: Record<string, unknown>): Record<string, unknown> {
  const users = patch.users ? Object.fromEntries(Object.entries({ ...((meta?.users ?? {}) as object), ...(patch.users as object) }).slice(-300)) : meta?.users;
  return Object.fromEntries(Object.entries({ ...(meta ?? {}), ...patch, users }).filter(([, x]) => x !== undefined && x !== null));
}

/**
 * Mirrors Google's calendar list: new calendars start enabled if primary or shown in Google Calendar
 * (shared calendars once their share is accepted), existing ones keep
 * the user's enabled/color choices, removed ones lose their events. Returns the enabled ids.
 */
export const saveCalendars = internalMutation({
  args: {
    id: v.id('connections'),
    timeZone: v.string(),
    calendars: v.array(v.object({ calendarId: v.string(), name: v.string(), color: v.string(), primary: v.boolean(), accessRole: v.optional(v.string()), selected: v.optional(v.boolean()) })),
  },
  handler: async (ctx, { id, timeZone, calendars }): Promise<string[]> => {
    const conn = await ctx.db.get(id);
    if (!conn) return [];
    const existing = new Map((await ctx.db.query('calendars').withIndex('by_connection', (q) => q.eq('connectionId', id)).collect()).map((c) => [c.calendarId, c]));
    const enabled: string[] = [];
    for (const { selected, ...c } of calendars) {
      const old = existing.get(c.calendarId);
      existing.delete(c.calendarId);
      if (old) {
        if (old.name !== c.name || old.primary !== c.primary || old.accessRole !== c.accessRole) await ctx.db.patch(old._id, { name: c.name, primary: c.primary, accessRole: c.accessRole });
        if (old.enabled) enabled.push(c.calendarId);
      } else {
        const on = c.primary || !!selected;
        await ctx.db.insert('calendars', { connectionId: id, ...c, enabled: on });
        if (on) enabled.push(c.calendarId);
      }
    }
    for (const gone of existing.values()) {
      await removeConnectionData(ctx, id, gone.calendarId);
      await ctx.db.delete(gone._id);
    }
    const primary = calendars.find((c) => c.primary);
    const color = conn.color || !primary ? {} : { color: primary.color };
    if (conn.meta?.timeZone !== timeZone || 'color' in color) await ctx.db.patch(id, { meta: { ...(conn.meta ?? {}), timeZone }, ...color });
    return enabled;
  },
});

const { connectionId: _c, calendarId: _k, detail: _d, ...eventInput } = eventFields;

/** A short, stable hash of an event's details (FNV-1a over its JSON), stored on the event as `detail`. */
export function detailHash(d: object): string {
  let h = 0x811c9dc5;
  const s = JSON.stringify(d);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** Writes, replaces or drops one event's eventDetails row. */
async function saveDetails(ctx: MutationCtx, connectionId: Id<'connections'>, calendarId: string, eventId: string, details: object | undefined): Promise<void> {
  const row = await ctx.db.query('eventDetails').withIndex('by_event', (q) => q.eq('connectionId', connectionId).eq('calendarId', calendarId).eq('eventId', eventId)).unique();
  if (!details) {
    if (row) await ctx.db.delete(row._id);
    return;
  }
  const doc = { connectionId, calendarId, eventId, ...details };
  if (row) await ctx.db.replace(row._id, doc);
  else await ctx.db.insert('eventDetails', doc);
}

/**
 * Replaces one calendar's synced window: upserts what Google returned and deletes the rest.
 * Rows a yoji edit holds past `fetchedAt` (when this sync asked Google) are left as they are.
 * An event's guests, organizer and notes go to eventDetails, written only when their hash (the row's `detail`) changes,
 * so a sync reads no details and an unchanged one writes none.
 */
export const saveEvents = internalMutation({
  args: { id: v.id('connections'), calendarId: v.string(), events: v.array(v.object({ ...eventInput, details: v.optional(v.object(eventDetailInput)) })), fetchedAt: v.optional(v.number()) },
  handler: async (ctx, { id, calendarId, events, fetchedAt = 0 }): Promise<null> => {
    const cal = (await ctx.db.query('calendars').withIndex('by_connection', (q) => q.eq('connectionId', id)).collect()).find((c) => c.calendarId === calendarId);
    if (!cal?.enabled) return null;
    const existing = new Map((await ctx.db.query('events').withIndex('by_connection', (q) => q.eq('connectionId', id).eq('calendarId', calendarId)).collect()).map((e) => [e.eventId, e]));
    for (const { details, ...e } of events) {
      const old = existing.get(e.eventId);
      existing.delete(e.eventId);
      if (old?.heldUntil && old.heldUntil > fetchedAt) continue;
      const detail = details && detailHash(details);
      const doc = { connectionId: id, calendarId, ...e, ...(detail ? { detail } : {}) };
      if (!old) await ctx.db.insert('events', doc);
      else if (changed(old, doc)) await ctx.db.replace(old._id, doc);
      if (old?.detail !== detail) await saveDetails(ctx, id, calendarId, e.eventId, details);
    }
    for (const gone of existing.values()) {
      if (gone.heldUntil && gone.heldUntil > fetchedAt) continue;
      await ctx.db.delete(gone._id);
      await saveDetails(ctx, id, calendarId, gone.eventId, undefined);
    }
    return null;
  },
});

function changed(old: Doc<'events'>, next: Omit<Doc<'events'>, '_id' | '_creationTime'>): boolean {
  const keys = new Set([...Object.keys(old), ...Object.keys(next)].filter((k) => !k.startsWith('_')));
  return [...keys].some((k) => (old as Record<string, unknown>)[k] !== (next as Record<string, unknown>)[k]);
}

/** The only place a connection's token is decrypted. */
export async function accessToken(ctx: ActionCtx, c: Doc<'connections'>): Promise<string> {
  if (!c.expiresAt || c.expiresAt > Date.now() + 2 * 60_000) return await openToken(c.accessToken, { table: 'connections', field: 'accessToken', id: c._id });
  if (!c.refreshToken) throw new Error(`${NAMES[c.provider]} access expired. Reconnect to continue.`);
  const t = await providers[c.provider].refresh(await openToken(c.refreshToken, { table: 'connections', field: 'refreshToken', id: c._id }));
  await ctx.runMutation(internal.integrations.saveTokens, { id: c._id, ...(await sealTokens({ accessToken: t.accessToken, refreshToken: t.refreshToken }, c._id)), expiresAt: t.expiresAt, scope: t.scope });
  return t.accessToken;
}

/**
 * Reads the newest page of each workspace's Asana Inbox so items you read in Asana read here too (inboxSource.ts
 * readInAsana): one Asana call per workspace per sync, and no Convex call unless something changed. A token Asana
 * refuses it to turns it off for the connection ('off') until you connect again; anything else is logged and tried next sync.
 */
async function readAsanaInbox(ctx: ActionCtx, id: Id<'connections'>, token: string, meta: asana.AsanaMeta): Promise<'off' | undefined> {
  try {
    const notes = [];
    for (const ws of meta.workspaces) notes.push(...(await asana.notifications(token, meta.userGid, ws.gid)).map(({ gid: _, ...n }) => n));
    if (notes.some((n) => n.read)) await ctx.runMutation(internal.inboxSource.readInAsana, { connectionId: id, notes });
    return undefined;
  } catch (e) {
    const off = e instanceof ProviderError && (e.status === 401 || e.status === 403);
    console.warn(`asana: couldn’t read the Inbox’s read state${off ? ', so it stays off until Asana is connected again' : ''}: ${e instanceof Error ? e.message : String(e)}`);
    return off ? 'off' : undefined;
  }
}

async function syncGoogle(ctx: ActionCtx, c: Doc<'connections'>, token: string): Promise<void> {
  const cals = await google.listCalendars(token);
  const calendarZone = zone(cals.find((x) => x.primary)?.timeZone ?? c.meta?.timeZone);
  const tz = await ctx.runQuery(internal.prefs.zoneFor, { fallback: calendarZone });
  const enabled = await ctx.runMutation(internal.integrations.saveCalendars, {
    id: c._id,
    timeZone: calendarZone,
    calendars: cals.map(({ calendarId, name, color, primary, accessRole, selected }) => compact({ calendarId, name, color, primary, accessRole, selected })),
  });
  const today = dayKey(Date.now(), tz);
  const from = startOfDay(addDays(today, -14), tz), to = startOfDay(addDays(today, 61), tz);
  for (const calendarId of enabled) {
    const fetchedAt = Date.now();
    const events = await google.listEvents(token, calendarId, from, to, tz);
    await ctx.runMutation(internal.integrations.saveEvents, { id: c._id, calendarId, events, fetchedAt });
  }
}

/**
 * Copies each item's new images into storage (Slack's URLs need the user's token, which needs the
 * files:read scope) and reuses ones a previous sync stored. Archived items download nothing.
 */
/** Checks the threads of recent mentions for replies by others since you last looked (needs channels:history). */
async function followThreads(ctx: ActionCtx, c: Doc<'connections'>, s: slack.SlackApi, users: slack.SlackUsers, read: Map<string, slack.ThreadMessage[]>): Promise<Set<string>> {
  const me = (c.meta as slack.SlackMeta | undefined)?.userId;
  const threads = new Set<string>();
  for (const item of await ctx.runQuery(internal.inbox.followed, { connectionId: c._id, since: Date.now() - slack.FOLLOW_FOR })) {
    const to = slack.replyTarget(item.externalId, item.url), own = item.externalId.split(':').pop() ?? '';
    if (!to?.threadTs || threads.has(`${to.channel}:${to.threadTs}`)) continue;
    threads.add(`${to.channel}:${to.threadTs}`);
    const r = await slack.thread(s, { channel: to.channel, threadTs: to.threadTs }, users, me).catch(() => null);
    if (r) read.set(`${to.channel}:${to.threadTs}`, r.messages);
    if (item.kind === 'thread' && r?.messages[0]) {
      await ctx.runMutation(internal.inbox.threadAuthor, { id: item._id, author: r.messages[0].author, authorAvatar: r.messages[0].authorAvatar });
    }
    const newest = r?.messages[r.messages.length - 1];
    const seen = Math.max(Number(item.threadSeen ?? own), Number(item.latest?.ts ?? 0), Number(own));
    if (!newest || newest.mine || !(Number(newest.ts) > seen)) continue;
    await ctx.runMutation(internal.inbox.threadReply, { id: item._id, latest: compact({ ts: newest.ts, author: newest.author, authorAvatar: newest.authorAvatar, text: newest.text || (newest.files ? 'Shared a file' : '') }) });
  }
  return threads;
}

async function followParticipatedThreads(ctx: ActionCtx, c: Doc<'connections'>, s: slack.SlackApi, users: slack.SlackUsers, tracked: Set<string>, own: any[], read: Map<string, slack.ThreadMessage[]>): Promise<void> {
  const me = (c.meta as slack.SlackMeta | undefined)?.userId;
  for (const root of slack.participatedThreads(own)) {
    const key = `${root.channel}:${root.ts}`;
    if (tracked.has(key)) continue;
    tracked.add(key);
    const r = await slack.thread(s, { channel: root.channel, threadTs: root.ts }, users, me).catch(() => null);
    if (r) read.set(key, r.messages);
    const newest = r?.messages[r.messages.length - 1];
    const first = r?.messages[0];
    if (!first || !newest || newest.mine || Number(newest.ts) <= Number(root.ts)) continue;
    await ctx.runMutation(internal.inbox.authoredThreadReply, {
      connectionId: c._id, accountId: c.accountId, channel: root.channel, ts: root.ts,
      title: first.text, author: first.author, authorAvatar: first.authorAvatar, context: root.context, url: root.url,
      latest: compact({ ts: newest.ts, author: newest.author, authorAvatar: newest.authorAvatar, text: newest.text || (newest.files ? 'Shared a file' : '') }),
    });
  }
}

/**
 * Reactions by others on your messages from the last three days. Channel messages are read from the threads
 * sync just fetched (conversations.replies lists each message's reactions), so they cost nothing extra; your
 * latest five DM conversations cost one conversations.history each. No reactions:read scope is needed.
 */
async function slackReactions(ctx: ActionCtx, c: Doc<'connections'>, s: slack.SlackApi, users: slack.SlackUsers, own: any[], read: Map<string, slack.ThreadMessage[]>): Promise<void> {
  const meta = c.meta as slack.SlackMeta;
  for (const channel of slack.ownDms(own)) {
    const r = await slack.history(s, channel, users, meta.userId).catch(() => null);
    if (r) read.set(`${channel}:${slack.DM}`, r.messages);
  }
  const found = new Map<string, slack.ThreadMessage>();
  for (const [key, messages] of read) for (const m of messages) found.set(`${key.split(':')[0]}:${m.ts}`, m);
  for (const id of slack.reactionPeople(own, found, meta.userId)) await slack.knowUser(s, users, id);
  await ctx.runMutation(internal.inbox.upsertReactions, { provider: 'slack', connectionId: c._id, accountId: c.accountId, quiet: !meta.reactionsAt, items: slack.reactionItems(own, found, users, meta) });
}

/** The largest Slack image copied into storage; a larger one still shows in its thread through /slack/file. */
const IMAGE_MAX = 10 * MB;

export async function withImages(ctx: ActionCtx, c: Doc<'connections'>, token: string, items: InboxInput[]) {
  const canRead = (c.scope ?? '').split(/[ ,]/).includes('files:read');
  const ids = items.filter((i) => i.files).map((i) => `${c.accountId}:${i.externalId}`);
  const known = new Map((ids.length ? await ctx.runQuery(internal.inbox.stored, { provider: c.provider, externalIds: ids }) : []).map((k) => [k.externalId, k]));
  const out = [];
  for (const { files, ...item } of items) {
    const prev = known.get(`${c.accountId}:${item.externalId}`);
    if (!files || prev?.archived) {
      out.push(item);
      continue;
    }
    const images = [];
    for (const f of files) {
      const have = prev?.images?.find((i) => i.fileId === f.id && i.src === f.src);
      if (have) {
        images.push(have);
        continue;
      }
      if (!canRead || !slack.SLACK_FILE.test(f.src) || (f.size ?? 0) > IMAGE_MAX) continue;
      try {
        const { res, body } = await fetchBytes(f.src, { headers: { Authorization: `Bearer ${token}` } }, { name: 'Slack', timeoutMs: 30_000, maxBytes: IMAGE_MAX });
        const type = res.headers.get('content-type') ?? '';
        if (!res.ok || !type.startsWith('image/')) continue;
        images.push(compact({ fileId: f.id, src: f.src, storageId: await ctx.storage.store(new Blob([body], { type })), width: f.width, height: f.height }));
      } catch {
        continue;
      }
    }
    out.push(images.length ? { ...item, images } : item);
  }
  return out;
}

/** DM items into the inbox, one row per conversation, with their images copied on yoji's own token. */
async function saveDms(ctx: ActionCtx, c: Doc<'connections'>, token: string, dms: { ts: string; item: InboxInput }[]): Promise<void> {
  if (!dms.length) return;
  const items = await withImages(ctx, c, token, dms.map((d) => d.item));
  await ctx.runMutation(internal.inbox.upsertDm, { connectionId: c._id, accountId: c.accountId, dms: dms.map((d, i) => ({ ts: d.ts, item: items[i]! })) });
}

/** One Slack sync on yoji's own token: mentions, DMs, the threads you're in and reactions to your messages. Returns the connection's new meta. */
async function syncSlack(ctx: ActionCtx, c: Doc<'connections'>, token: string, recent: (i: InboxInput) => boolean): Promise<Record<string, unknown>> {
  const s = slack.direct(token), m = (c.meta ?? {}) as slack.SlackMeta;
  const r = await slack.fetchInbox(s, m);
  await slack.knowUser(s, r.users, m.userId);
  await ctx.runMutation(internal.inbox.upsert, { provider: 'slack', connectionId: c._id, accountId: c.accountId, items: await withImages(ctx, c, token, r.items.filter(recent)) });
  await saveDms(ctx, c, token, r.dms.filter((d) => recent(d.item)));
  return { ...m, ...(await slackRest(ctx, c, s, r.users)) };
}

/** Your own messages, the threads you're in, reactions to your messages and emoji: the meta they change. */
async function slackRest(ctx: ActionCtx, c: Doc<'connections'>, s: slack.SlackApi, users: slack.SlackUsers): Promise<Record<string, unknown>> {
  const m = (c.meta ?? {}) as slack.SlackMeta;
  const own = await slack.ownMessages(s, m).catch((e: unknown) => {
    if (rateLimited(e)) throw e;
    return null;
  });
  const read = new Map<string, slack.ThreadMessage[]>();
  const tracked = await followThreads(ctx, c, s, users, read);
  await followParticipatedThreads(ctx, c, s, users, tracked, own ?? [], read);
  if (own) await slackReactions(ctx, c, s, users, own, read);
  const stale = !m.emojiAt || m.emojiAt < Date.now() - 86_400_000 || !slack.customEmojiOf(m).size;
  const emojiList = stale && (c.scope ?? '').split(/[ ,]/).includes('emoji:read') ? await slack.customEmoji(s) : undefined;
  return { users, ...(emojiList ? { emojiList, emojiAt: Date.now() } : {}), ...(own && !m.reactionsAt ? { reactionsAt: Date.now() } : {}) };
}

/**
 * Checks agent turns no event has confirmed for a while against the agent's own session states, ending those whose
 * session stopped or failed. A failed read is logged and leaves the turns alone; the apps' LIVE_LIMIT covers them.
 * Returns the turns it ended, and `refused` when the agent's server turned the tool down (not found, not allowed) rather than
 * failing on the way, so sync can stop asking for a while.
 */
async function checkSessions(ctx: ActionCtx, agent: McpAgent, ids: Id<'inbox'>[]): Promise<{ ended: Id<'inbox'>[]; refused?: boolean }> {
  let list: canvasAgent.CanvasSession[];
  try {
    list = await canvasAgent.sessions(agent);
  } catch (e) {
    const refused = e instanceof ProviderError && e.status >= 400 && e.status < 500 && e.status !== 429;
    console.warn(`${CANVAS}: session states unavailable${refused ? ', not asking again for an hour' : ''}, so working turns stay as their events left them`, e instanceof Error ? e.message : e);
    return { ended: [], refused };
  }
  const sessions = list.map((s) => compact({ id: s.session_id, state: s.state, reason: s.state_reason ?? undefined, stoppedAt: (s.stopped_at && Date.parse(s.stopped_at)) || undefined }));
  return { ended: await ctx.runMutation(internal.inbox.canvasSessions, { ids, sessions }) };
}

/** Pulls one connection. Failures mark it 'error' with the message; the next success clears it. */
export const syncConnection = internalAction({
  args: { id: v.id('connections'), manual: v.optional(v.boolean()) },
  handler: async (ctx, { id, manual }): Promise<null> => {
    const c = await ctx.runQuery(internal.integrations.getConnection, { id });
    if (!c) return null;
    let signing = true;
    try {
      const token = await accessToken(ctx, c);
      signing = false;
      const since = c.lastSyncAt ? c.lastSyncAt - OVERLAP : 0;
      const recent = (i: InboxInput) => i.createdAt >= since;
      let meta: Record<string, unknown> | undefined;
      let fastPoll: number | undefined;
      if (c.provider === 'google') {
        await syncGoogle(ctx, c, token);
      } else if (c.provider === CANVAS) {
        const agent = canvasAgent.agentOf(c, token);
        const r = await canvasAgent.fetchInbox(agent, c.meta as canvasAgent.CanvasMeta | undefined);
        const running = await ctx.runMutation(internal.inbox.upsertCanvas, { connectionId: id, accountId: c.accountId, items: r.items, queue: r.queue, sent: r.sent });
        const { fastPollAt: _, ...m } = (c.meta ?? {}) as canvasAgent.CanvasMeta & { fastPollAt?: number };
        const off = (m.sessionsOffUntil ?? 0) > Date.now(), due = running.filter((t) => t.check).map((t) => t.id);
        const checked = due.length && !off ? await checkSessions(ctx, agent, due) : { ended: [] };
        const ended = new Set<string>(checked.ended);
        meta = compact({ ...m, cursor: r.cursor ?? m.cursor, sessionsOffUntil: checked.refused ? Date.now() + SESSIONS_BACKOFF : off ? m.sessionsOffUntil : undefined });
        if (running.some((t) => t.recent && !ended.has(t.id))) fastPoll = CANVAS_FAST_POLL;
      } else if (c.provider === 'asana') {
        const r = await asana.fetchInbox(asana.direct(token), c.meta, since);
        await ctx.runMutation(internal.inbox.upsert, { provider: 'asana', connectionId: id, accountId: c.accountId, items: r.items.filter(recent) });
        await ctx.runMutation(internal.inbox.upsertReactions, { provider: 'asana', connectionId: id, accountId: c.accountId, quiet: !c.meta?.reactionsAt, items: r.reactions });
        const notifications = token && c.meta?.notifications !== 'off' ? await readAsanaInbox(ctx, id, token, r.meta) : c.meta?.notifications;
        meta = compact({ ...(c.meta ?? {}), ...r.meta, reactionsAt: c.meta?.reactionsAt ?? Date.now(), notifications });
      } else {
        meta = compact(await syncSlack(ctx, c, token, recent));
      }
      await ctx.runMutation(internal.integrations.finishSync, compact({ id, meta, stamp: manual, fastPoll }));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const signedOut = signing || (e instanceof ProviderError && (e.status === 401 || e.status === 403));
      await ctx.runMutation(internal.integrations.finishSync, { id, signedOut, error: /insufficient authentication scopes/i.test(message) ? NO_CALENDAR_ACCESS : message });
    }
    return null;
  },
});
