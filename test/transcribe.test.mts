// Which route a voice note takes, what goes to the gateway, and the fallback, with fake AI and fetch.
import { transcribe, groqModel, DEFAULT_TRANSCRIBE_MODEL } from '../src/whatsapp/transcribe.ts';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' -> ' + JSON.stringify(detail)}`); if (!ok) failed++; };

const fakeAi = () => {
  const runs: string[] = [], gateways: string[] = [];
  const ai = {
    run: async (model: string) => { runs.push(model); return { text: ' from workers ai ' }; },
    gateway: (id: string) => { gateways.push(id); return { getUrl: async (p: string) => `https://gateway.ai.cloudflare.com/v1/acct/${id}/${p}/` }; },
  } as unknown as Ai;
  return { ai, runs, gateways };
};
const audio = new Uint8Array([1, 2, 3]);

check('groq/<model> names a Groq model', groqModel('groq/whisper-large-v3') === 'whisper-large-v3');
check('a Workers AI model is not Groq', groqModel('@cf/openai/whisper') === null && groqModel(undefined) === null);

{
  const { ai, runs } = fakeAi();
  const t = await transcribe(ai, audio, { mime: 'audio/ogg; codecs=opus' });
  check('no model set uses the Workers AI default', t.text === 'from workers ai' && runs[0] === DEFAULT_TRANSCRIBE_MODEL && !t.fellBack, { t, runs });
}

{
  const { ai, runs, gateways } = fakeAi();
  let seen: { url: string; headers: Record<string, string>; body: FormData } | undefined;
  const f = (async (url: string, init: RequestInit) => {
    seen = { url, headers: init.headers as Record<string, string>, body: init.body as FormData };
    return new Response(JSON.stringify({ text: ' من Groq ' }), { status: 200 });
  }) as unknown as typeof fetch;
  const t = await transcribe(ai, audio, { mime: 'audio/ogg; codecs=opus', model: 'groq/whisper-large-v3', gatewayToken: 'tok', fetch: f });
  check('groq goes through the gateway and returns its text', t.text === 'من Groq' && !t.fellBack && runs.length === 0, { t, runs });
  check('the default gateway is used when none is named', gateways[0] === 'default', gateways);
  check('the request goes to groq/audio/transcriptions', seen?.url === 'https://gateway.ai.cloudflare.com/v1/acct/default/groq/audio/transcriptions', seen?.url);
  check('the gateway token is sent, logging is off, and no Groq key is sent', seen?.headers['cf-aig-authorization'] === 'Bearer tok' && seen?.headers['cf-aig-collect-log'] === 'false' && !('authorization' in (seen?.headers ?? {})) && !('Authorization' in (seen?.headers ?? {})), seen?.headers);
  const file = seen?.body.get('file') as File | null;
  check('the model and an .ogg file are sent', seen?.body.get('model') === 'whisper-large-v3' && file?.name === 'voice.ogg' && file?.type === 'audio/ogg', { model: seen?.body.get('model'), name: file?.name, type: file?.type });
}

{
  const { ai, runs } = fakeAi();
  const f = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
  const t = await transcribe(ai, audio, { model: 'groq/whisper-large-v3', gatewayToken: 'tok', gatewayId: 'mine', fetch: f });
  check('a Groq error falls back to Workers AI and says why', t.text === 'from workers ai' && t.fellBack === 'groq 401' && runs[0] === DEFAULT_TRANSCRIBE_MODEL, { t, runs });
}

{
  const { ai, runs } = fakeAi();
  let called = false;
  const f = (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch;
  const t = await transcribe(ai, audio, { model: 'groq/whisper-large-v3', fetch: f });
  check('no gateway token falls back without calling the gateway', !called && t.fellBack === 'AI_GATEWAY_TOKEN is not set' && runs.length === 1, { t, called });
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
