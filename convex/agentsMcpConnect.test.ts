/// <reference types="vite/client" />
// agents.connectMcp / connectMcpFromEnv: an MCP agent connected with a URL and a bearer token (fork addition).
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';
import { DEFAULT_TOOLS } from './adapters/mcpClient';
import { openToken } from './tokens';
import { CANVAS } from '../src/shared/canvasAgent';

const modules = import.meta.glob('./**/*.ts');
const TOKEN = 'bridge-token-0123456789abcdef';

/** A fake agent at `url` that answers the MCP handshake and chat_events_list, and refuses any other bearer. */
function agentServer(url: string) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href !== url) return new Response('not here', { status: 404 });
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return new Response('no', { status: 401 });
    const m = JSON.parse(String(init?.body));
    if (m.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result: unknown = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'bridge' } };
    if (m.method === 'tools/call') {
      calls.push(m.params.name);
      const out = { events: [], nextCursor: null };
      result = { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('connecting an MCP agent with a URL and a bearer token', () => {
  it('checks the token with one events call, then stores the config and the sealed token with no expiry', async () => {
    const t = convexTest(schema, modules);
    const calls = agentServer('https://bridge.example/yoji');
    await t.action(api.agents.connectMcp, { url: 'https://bridge.example/yoji', token: TOKEN, label: 'Shared Space' });
    expect(calls[0]).toBe('chat_events_list');
    const rows = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: CANVAS, label: 'Shared Space', status: 'active', agent: { kind: 'mcp', url: 'https://bridge.example/yoji', label: 'Shared Space', tools: DEFAULT_TOOLS } });
    expect(rows[0]!.accountId).toMatch(/^url:[0-9a-f]{24}$/);
    expect(rows[0]!.expiresAt).toBeUndefined();
    expect(rows[0]!.accessToken).not.toContain(TOKEN);
    expect(await openToken(rows[0]!.accessToken, { table: 'connections', field: 'accessToken', id: rows[0]!._id })).toBe(TOKEN);
  });

  it('reconnecting the same URL updates the one row', async () => {
    const t = convexTest(schema, modules);
    agentServer('https://bridge.example/yoji');
    await t.action(api.agents.connectMcp, { url: 'https://bridge.example/yoji', token: TOKEN });
    await t.action(api.agents.connectMcp, { url: 'https://bridge.example/yoji', token: TOKEN, label: 'Renamed' });
    const rows = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(rows.map((r) => r.label)).toEqual(['Renamed']);
  });

  it('refuses a wrong token, and saves nothing', async () => {
    const t = convexTest(schema, modules);
    agentServer('https://bridge.example/yoji');
    await expect(t.action(api.agents.connectMcp, { url: 'https://bridge.example/yoji', token: 'wrong-token-0123456789' })).rejects.toThrow('didn’t accept the connection');
    expect(await t.run((ctx) => ctx.db.query('connections').collect())).toHaveLength(0);
  });

  it('refuses plain http and private addresses unless the backend allows them', async () => {
    const t = convexTest(schema, modules);
    await expect(t.action(api.agents.connectMcp, { url: 'http://127.0.0.1:4501/yoji', token: TOKEN })).rejects.toThrow('https://');
    await expect(t.action(api.agents.connectMcp, { url: 'https://10.0.0.5/yoji', token: TOKEN })).rejects.toThrow('private or local');
    await expect(t.action(api.agents.connectMcp, { url: 'not a url', token: TOKEN })).rejects.toThrow('isn’t an http(s) URL');
  });

  it('from the admin, reads the token from YOJI_MCP_AGENT_TOKEN, so it never travels as an argument', async () => {
    const t = convexTest(schema, modules);
    vi.stubEnv('YOJI_ALLOW_PRIVATE_URLS', '1');
    agentServer('http://127.0.0.1:4501/yoji');
    await expect(t.action(internal.agents.connectMcpFromEnv, { url: 'http://127.0.0.1:4501/yoji' })).rejects.toThrow('YOJI_MCP_AGENT_TOKEN');
    vi.stubEnv('YOJI_MCP_AGENT_TOKEN', TOKEN);
    await t.action(internal.agents.connectMcpFromEnv, { url: 'http://127.0.0.1:4501/yoji', label: 'Shared Space' });
    const rows = await t.run((ctx) => ctx.db.query('connections').collect());
    expect(rows[0]).toMatchObject({ label: 'Shared Space', agent: { url: 'http://127.0.0.1:4501/yoji' } });
  });
});
