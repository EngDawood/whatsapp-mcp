// The provider chain: what TRANSCRIBE_MODEL means, what goes to the gateway, and falling back step by step, with fake AI and fetch.
import { transcribe, chainOf, outsideProviders, DEFAULT_TRANSCRIBE_MODEL } from '../src/whatsapp/transcribe.ts';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

const fakeAi = (fail = false) => {
  const runs: string[] = [], gateways: string[] = [];
  const ai = {
    run: async (model: string) => { runs.push(model); if (fail) throw new Error('down'); return { text: ' from workers ai ' }; },
    gateway: (id: string) => { gateways.push(id); return { getUrl: async (p: string) => `https://gateway.ai.cloudflare.com/v1/acct/${id}/${p}/` }; },
  } as unknown as Ai;
  return { ai, runs, gateways };
};
type Seen = { url: string; headers: Record<string, string>; body: FormData };
/** A fetch that answers each provider (by URL) with the given status, recording what it was sent. */
const fakeFetch = (status: Record<string, number>, seen: Seen[]) => (async (url: string, init: RequestInit) => {
  seen.push({ url, headers: init.headers as Record<string, string>, body: init.body as FormData });
  const p = Object.keys(status).find((k) => url.includes(`/${k}/`))!;
  return status[p] === 200 ? new Response(JSON.stringify({ text: ` from ${p} ` })) : new Response('nope', { status: status[p] });
}) as unknown as typeof fetch;
const audio = new Uint8Array([1, 2, 3]);
const CHAIN = 'groq/whisper-large-v3, mistral/voxtral-mini-latest';

check('unset is the Workers AI default alone', JSON.stringify(chainOf(undefined)) === JSON.stringify([{ provider: 'workers-ai', model: DEFAULT_TRANSCRIBE_MODEL }]));
check('a list keeps its order and ends with the Workers AI default', JSON.stringify(chainOf(CHAIN).map((s) => s.provider)) === '["groq","mistral","workers-ai"]');
check('a Workers AI model at the end is not doubled', JSON.stringify(chainOf('groq/x,@cf/openai/whisper').map((s) => s.model)) === '["x","@cf/openai/whisper"]');
check('outside providers are listed for the privacy page', JSON.stringify(outsideProviders(CHAIN)) === '["groq","mistral"]' && outsideProviders('@cf/openai/whisper').length === 0);

{
  const { ai, runs } = fakeAi();
  const t = await transcribe(ai, audio, { mime: 'audio/ogg; codecs=opus' });
  check('no model set uses Workers AI', t.text === 'from workers ai' && runs[0] === DEFAULT_TRANSCRIBE_MODEL && t.failed.length === 0, { t, runs });
}

{
  const { ai, runs, gateways } = fakeAi();
  const seen: Seen[] = [];
  const t = await transcribe(ai, audio, { mime: 'audio/ogg; codecs=opus', model: CHAIN, gatewayToken: 'tok', fetch: fakeFetch({ groq: 200, mistral: 200 }, seen) });
  check('groq answers first and nothing else is called', t.text === 'from groq' && t.by === 'groq/whisper-large-v3' && seen.length === 1 && runs.length === 0, { t, seen: seen.length, runs });
  check('the default gateway is used when none is named', gateways[0] === 'default', gateways);
  check('groq is reached at groq/audio/transcriptions', seen[0].url === 'https://gateway.ai.cloudflare.com/v1/acct/default/groq/audio/transcriptions', seen[0].url);
  const hd = seen[0].headers;
  check('the gateway token is sent, logging is off, and no provider key is sent', hd['cf-aig-authorization'] === 'Bearer tok' && hd['cf-aig-collect-log'] === 'false' && !Object.keys(hd).some((k) => k.toLowerCase() === 'authorization'), hd);
  const file = seen[0].body.get('file') as File | null;
  check('the model and an .ogg file are sent', seen[0].body.get('model') === 'whisper-large-v3' && file?.name === 'voice.ogg' && file?.type === 'audio/ogg', { name: file?.name, type: file?.type });
}

{
  const { ai, runs } = fakeAi();
  const seen: Seen[] = [];
  const t = await transcribe(ai, audio, { model: CHAIN, gatewayToken: 'tok', gatewayId: 'mine', fetch: fakeFetch({ groq: 429, mistral: 200 }, seen) });
  check('a groq error falls back to mistral', t.text === 'from mistral' && t.by === 'mistral/voxtral-mini-latest' && runs.length === 0, { t, runs });
  check('mistral is reached at mistral/v1/audio/transcriptions on the named gateway', seen[1]?.url === 'https://gateway.ai.cloudflare.com/v1/acct/mine/mistral/v1/audio/transcriptions' && seen[1].body.get('model') === 'voxtral-mini-latest', seen[1]?.url);
  check('the groq failure is reported', JSON.stringify(t.failed) === '["groq: 429"]', t.failed);
}

{
  const { ai, runs } = fakeAi();
  const t = await transcribe(ai, audio, { model: CHAIN, gatewayToken: 'tok', fetch: fakeFetch({ groq: 500, mistral: 401 }, []) });
  check('both outside providers failing falls back to Workers AI', t.text === 'from workers ai' && runs[0] === DEFAULT_TRANSCRIBE_MODEL && JSON.stringify(t.failed) === '["groq: 500","mistral: 401"]', { t, runs });
}

{
  const { ai, runs } = fakeAi();
  const seen: Seen[] = [];
  const t = await transcribe(ai, audio, { model: CHAIN, fetch: fakeFetch({ groq: 200, mistral: 200 }, seen) });
  check('no gateway token skips the gateway and uses Workers AI', seen.length === 0 && runs.length === 1 && t.failed.every((f) => f.endsWith('AI_GATEWAY_TOKEN is not set')), { t, seen: seen.length });
}

{
  const { ai } = fakeAi(true);
  let threw = false;
  try { await transcribe(ai, audio, { model: CHAIN, gatewayToken: 'tok', fetch: fakeFetch({ groq: 500, mistral: 500 }, []) }); } catch { threw = true; }
  check('when every step fails the last error comes back', threw);
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
