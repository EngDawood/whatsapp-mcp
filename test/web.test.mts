// The dashboard's calls and the connect guides: who may list and disconnect agents, and that the guides and page hold together.
import { mintSession } from '../src/account/auth.ts';
import { pairApi } from '../src/web/pair-api.ts';
import { guidePage, guideText } from '../src/web/guide-page.ts';
import { llmsTxt, landingPage } from '../src/web/landing.ts';
import { pairPage } from '../src/web/pages.ts';
import { privacyPage } from '../src/web/privacy.ts';
import { tosPage } from '../src/web/tos.ts';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

const kv = new Map<string, string>();
let grants = [
  { id: 'g1', clientId: 'claude', createdAt: 200 },
  { id: 'g2', clientId: 'chatgpt', createdAt: 150 },
  { id: 'g3', clientId: 'claude', createdAt: 100 },
];
const env = {
  WA_OWNER_PASSWORD: 'test-owner-password-123',
  OAUTH_KV: {
    put: async (k: string, v: string) => void kv.set(k, v),
    get: async (k: string, t?: any) => { const v = kv.get(k) ?? null; return v && (t === 'json' || t?.type === 'json') ? JSON.parse(v) : v; },
    delete: async (k: string) => void kv.delete(k),
  },
  OAUTH_PROVIDER: {
    // two to a page, so paging is exercised
    listUserGrants: async (_u: string, o: { cursor?: string }) => { const at = Number(o.cursor ?? 0); return { items: grants.slice(at, at + 2), cursor: at + 2 < grants.length ? String(at + 2) : undefined }; },
    lookupClient: async (id: string) => (id === 'claude' ? { clientName: 'Claude' } : null),
    revokeGrant: async (id: string) => { grants = grants.filter((g) => g.id !== id); },
  },
} as any;
const token = await mintSession(env, { userId: 'owner', dek: Buffer.alloc(32, 7) } as any, 600);
const call = (path: string, body?: unknown, auth = token) => pairApi(new Request(`https://wa.example.test${path}`, {
  method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${auth}` }, body: body ? JSON.stringify(body) : undefined,
}), env, path);

check('agents need the page token', (await call('/pair/agents', undefined, 'nope')).status === 401);
check('disconnecting needs the page token', (await call('/pair/agents/disconnect', { id: 'claude' }, 'nope')).status === 401 && grants.length === 3);
const list = await (await call('/pair/agents')).json() as any;
check('one row per app, across pages, with its first sign-in', list.agents.length === 2 && list.agents[0].name === 'Claude' && list.agents[0].since === 100, list);
check('an app without a name still shows', list.agents[1].name === 'An agent', list);
check('no fixed token, no note about it', list.bearer === false);
check('the fixed token is reported when set, not shown', await (async () => { const t = 'b'.repeat(40); env.MCP_BEARER_TOKEN = t; const s = await (await call('/pair/agents')).text(); delete env.MCP_BEARER_TOKEN; return s.includes('"bearer":true') && !s.includes(t); })());
await call('/pair/agents/disconnect', { id: 'claude' });
check('disconnect revokes every grant of that app and no other', grants.length === 1 && grants[0].id === 'g2', grants);

const O = 'https://wa.example.test';
const all = [guidePage(O), guideText(O), llmsTxt(O, false)];
check('the guides leave no placeholder unfilled', all.every((s) => !/\{(name|key|mcp|signIn|signInShort)\}/.test(s)));
check('the guides name the OAuth endpoint, never /connect', all.every((s) => s.includes(`${O}/mcp`) && !s.includes(`${O}/connect`)));
check('no public page names or links to upstream\'s author', ![landingPage(O), privacyPage(), tosPage(), pairPage('t', null), ...all].some((p) => /finereli/i.test(p)));
check('the front page links to the guide', landingPage(O).includes('href="/guide"'));
const script = /<script>([\s\S]*)<\/script>/.exec(pairPage('t', null))![1];
check('the dashboard script parses', (() => { try { new Function(script); return true; } catch { return false; } })());

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
