// get_media's download links: the stored entry opens only with the token, says nothing on its own, and expires.
import { mintFileLink, readFileLink } from '../src/account/auth.ts';
import { randomBytes } from 'node:crypto';

const kv = new Map<string, string>();
const env: any = { OAUTH_KV: { put: async (k: string, v: string) => void kv.set(k, v), get: async (k: string) => kv.get(k) ?? null } };
const dek = randomBytes(32);
const CHAT = '966500000001@s.whatsapp.net';

let failed = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

const token = await mintFileLink(env, { userId: 'owner', dek }, { chat: CHAT, id: 'ABC123' });
const got = await readFileLink(env, token);
check('the token opens the link: who, which chat, which message', Boolean(got) && got!.who.userId === 'owner' && got!.who.dek.equals(dek) && got!.chat === CHAT && got!.id === 'ABC123');
const stored = [...kv.values()].join('');
check('the stored entry holds no chat, message id or key in the clear', !stored.includes('966500000001') && !stored.includes('ABC123') && !stored.includes(dek.toString('base64')));
check('a wrong token opens nothing', (await readFileLink(env, token.slice(0, -2) + 'xx')) === null && (await readFileLink(env, '')) === null);

const short = await mintFileLink(env, { userId: 'owner', dek }, { chat: CHAT, id: 'X' }, 60);
const realNow = Date.now;
Date.now = () => realNow() + 61_000;
check('an expired link opens nothing, even before KV drops it', (await readFileLink(env, short)) === null);
Date.now = realNow;

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
