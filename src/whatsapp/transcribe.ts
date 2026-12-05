/**
 * Voice notes to text, only when someone asks for a transcript (an agent's transcribe_audio, or the button on the
 * chats page). TRANSCRIBE_MODEL is a comma-separated list tried in order; the Workers AI default always ends it, so
 * a transcript still comes back when the others fail:
 *
 * - `groq/<model>` (e.g. `groq/whisper-large-v3`) and `mistral/<model>` (e.g. `mistral/voxtral-mini-latest`) go
 *   through the account's AI Gateway, which adds the provider key stored on it (BYOK). The audio leaves Cloudflare
 *   for that provider. Each request asks the gateway not to log it, so transcripts don't sit in plain text in the
 *   dashboard. Needs AI_GATEWAY_TOKEN.
 * - `@cf/...` runs on Workers AI through the `AI` binding. The audio stays on Cloudflare.
 *
 * Unset, only the Workers AI default runs. No `AI` binding, no transcription at all.
 */

/** The Workers AI model that ends every chain. See "Transcribing voice notes" in the README. */
export const DEFAULT_TRANSCRIBE_MODEL = '@cf/openai/whisper-large-v3-turbo';
/** The gateway used unless AI_GATEWAY_ID names another. Every account has one called `default`. */
export const DEFAULT_GATEWAY_ID = 'default';
/** Longest voice note sent in one request. WhatsApp voice notes run about 2 KB a second, so this is over an hour. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

/** Providers reached through AI Gateway, with the path of their OpenAI-style transcription endpoint after the provider. */
const GATEWAY_PATHS = { groq: 'audio/transcriptions', mistral: 'v1/audio/transcriptions' } as const;
type Outside = keyof typeof GATEWAY_PATHS;
/** Names shown on the privacy page and in the tool description. */
export const PROVIDER_NAMES: Record<Outside, string> = { groq: 'Groq', mistral: 'Mistral' };

export type Step = { provider: Outside | 'workers-ai'; model: string };

/** The steps a TRANSCRIBE_MODEL names, in order, ending with the Workers AI default unless a Workers AI model is already last. */
export function chainOf(setting?: string): Step[] {
  const steps: Step[] = [];
  for (const raw of (setting ?? '').split(',')) {
    const s = raw.trim();
    if (!s) continue;
    const m = /^(groq|mistral)\/(.+)$/.exec(s);
    steps.push(m ? { provider: m[1] as Outside, model: m[2] } : { provider: 'workers-ai', model: s });
  }
  if (steps.at(-1)?.provider !== 'workers-ai') steps.push({ provider: 'workers-ai', model: DEFAULT_TRANSCRIBE_MODEL });
  return steps;
}

/** The outside providers a TRANSCRIBE_MODEL sends audio to, in order; empty when audio stays on Cloudflare. */
export const outsideProviders = (setting?: string): Outside[] =>
  chainOf(setting).flatMap((s) => (s.provider === 'workers-ai' ? [] : [s.provider]));

/** WhatsApp sends "audio/ogg; codecs=opus"; the models want the plain type. */
const baseMime = (mime?: string) => mime?.split(';')[0].trim().toLowerCase() || 'audio/ogg';
/** A file name whose extension the providers accept for the type. */
const fileName = (mime: string) => `voice.${({ 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm' } as Record<string, string>)[mime] ?? 'ogg'}`;

export interface TranscribeOpts {
  mime?: string;
  /** TRANSCRIBE_MODEL. */
  model?: string;
  /** AI_GATEWAY_ID. */
  gatewayId?: string;
  /** AI_GATEWAY_TOKEN: a Cloudflare token with AI Gateway Run, sent as cf-aig-authorization. */
  gatewayToken?: string;
  /** For tests. */
  fetch?: typeof fetch;
}

/** The text, the step that made it, and why each earlier step failed (short, no content: it goes to the debug log). */
export interface Transcript { text: string; by: string; failed: string[] }

export async function transcribe(ai: Ai, audio: Uint8Array, opts: TranscribeOpts): Promise<Transcript> {
  const failed: string[] = [];
  const steps = chainOf(opts.model);
  for (const [i, step] of steps.entries()) {
    const by = `${step.provider}/${step.model}`;
    try {
      const text = step.provider === 'workers-ai'
        ? await workersAi(ai, audio, opts.mime, step.model)
        : await viaGateway(ai, audio, step.provider, step.model, opts);
      return { text, by, failed };
    } catch (e: any) {
      if (i === steps.length - 1) throw e;
      failed.push(`${step.provider}: ${String(e?.message ?? 'unknown error').slice(0, 120)}`);
    }
  }
  throw new Error('no transcription step');
}

async function viaGateway(ai: Ai, audio: Uint8Array, provider: Outside, model: string, opts: TranscribeOpts): Promise<string> {
  if (!opts.gatewayToken) throw new Error('AI_GATEWAY_TOKEN is not set');
  const base = (await ai.gateway(opts.gatewayId || DEFAULT_GATEWAY_ID).getUrl(provider)).replace(/\/+$/, '');
  const mime = baseMime(opts.mime);
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), fileName(mime));
  form.append('model', model);
  const res = await (opts.fetch ?? fetch)(`${base}/${GATEWAY_PATHS[provider]}`, {
    method: 'POST',
    // no provider Authorization header: the gateway adds the key stored on it (BYOK)
    headers: { 'cf-aig-authorization': `Bearer ${opts.gatewayToken}`, 'cf-aig-collect-log': 'false' },
    body: form,
  });
  if (!res.ok) throw new Error(`${res.status}`);
  const out = (await res.json()) as { text?: string };
  if (typeof out?.text !== 'string') throw new Error('no text in the answer');
  return out.text.trim();
}

async function workersAi(ai: Ai, audio: Uint8Array, mime: string | undefined, model: string): Promise<string> {
  const run = ai.run.bind(ai) as (model: string, input: unknown) => Promise<any>;
  if (model.startsWith('@cf/deepgram/')) {
    const out = await run(model, {
      audio: { body: new Blob([audio]).stream(), contentType: baseMime(mime) },
      detect_language: true, smart_format: true, punctuate: true,
    });
    return (out?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '').trim();
  }
  // the Whisper family: large-v3-turbo takes base64, the older ones a byte array
  const input = model.includes('large-v3') ? { audio: Buffer.from(audio).toString('base64'), vad_filter: true } : { audio: [...audio] };
  const out = await run(model, input);
  return (out?.text ?? '').trim();
}
