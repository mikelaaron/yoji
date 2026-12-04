// Fork addition: maintenance for the Studio's self-hosted backend, run by hand with studio/backend/convex.sh.
import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import { CANVAS } from '../src/shared/canvasAgent';

/**
 * Forgets one MCP agent chat (canvasId, e.g. 'idea-27') on one connection: its turns in the inbox and the agentThreads
 * and agentEvents mirrored from them. Nothing is sent to the agent. With `cursor`, also moves the connection's event
 * cursor there, e.g. back to the agent's latest event after the connection pointed at a test copy of it.
 *   studio/backend/convex.sh run studio:forgetChat '{"connectionId":"…","canvasId":"idea-27","cursor":"254"}'
 */
export const forgetChat = internalMutation({
  args: { connectionId: v.id('connections'), canvasId: v.string(), cursor: v.optional(v.string()) },
  handler: async (ctx, { connectionId, canvasId, cursor }) => {
    const conn = await ctx.db.get(connectionId);
    if (!conn || conn.provider !== CANVAS) throw new Error(`No ${CANVAS} connection ${connectionId}`);
    const thread = (externalId: string) => externalId.startsWith(`${CANVAS}:${canvasId}:`);
    let turns = 0, threads = 0, events = 0;
    for (const r of await ctx.db.query('inbox').withIndex('by_external', (q) => q.eq('provider', CANVAS)).collect()) {
      if (r.connectionId === connectionId && r[CANVAS]?.canvasId === canvasId) await ctx.db.delete(r._id), turns++;
    }
    for (const r of await ctx.db.query('agentThreads').withIndex('by_external', (q) => q.eq('connectionId', String(connectionId))).collect()) {
      if (thread(r.externalId)) await ctx.db.delete(r._id), threads++;
    }
    for (const r of await ctx.db.query('agentEvents').withIndex('by_thread', (q) => q.eq('connectionId', String(connectionId))).collect()) {
      if (thread(r.threadId)) await ctx.db.delete(r._id), events++;
    }
    if (cursor !== undefined) await ctx.db.patch(connectionId, { meta: { ...(conn.meta ?? {}), cursor } });
    return { turns, threads, events, cursor: cursor ?? (conn.meta as { cursor?: string } | undefined)?.cursor ?? null };
  },
});
