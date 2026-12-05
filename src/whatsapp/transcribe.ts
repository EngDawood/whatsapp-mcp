/**
 * Voice notes to text, only when an agent asks for a transcript. Two routes, picked by TRANSCRIBE_MODEL:
 *
 * - Workers AI (`@cf/...`, the default): Cloudflare's own models through the `AI` binding. The audio goes to a model
 *   running on Cloudflare and nowhere else.
 * - Groq (`groq/<model>`, e.g. `groq/whisper-large-v3`): through the account's AI Gateway, which adds the Groq key
 *   stored on the gateway (BYOK). The audio leaves Cloudflare for Groq. The gateway is told not to log the request,
 *   so transcripts don't sit in plain text in the dashboard. Needs AI_GATEWAY_TOKEN; if Groq fails, the note falls
 *   back to the Workers AI default so a transcript still comes back.
 *
 * No `AI` binding, no tool.
 */

/** The Workers AI model used unless TRANSCRIBE_MODEL names another. See "Transcribing voice notes" in the README. */
export const DEFAULT_TRANSCRIBE_MODEL = '@cf/openai/whisper-large-v3-turbo';
/** The gateway used for Groq unless AI_GATEWAY_ID names another. Every account has one called `default`. */
export const DEFAULT_GATEWAY_ID = 'default';
/** Longest voice note sent in one request. WhatsApp voice notes run about 2 KB a second, so this is over an hour. */
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

/** WhatsApp sends "audio/ogg; codecs=opus"; the models want the plain type. */
const baseMime = (mime?: string) => mime?.split(';')[0].trim().toLowerCase() || 'audio/ogg';
/** A file name whose extension Groq accepts for the type. */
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

/** The Groq model a TRANSCRIBE_MODEL names, or null when it names a Workers AI one. */
export const groqModel = (model?: string) => (/^groq\/(.+)$/.exec(model ?? '')?.[1] ?? null);

/** What the transcript came from, for the debug note when Groq fell back. */
export interface Transcript { text: string; fellBack?: string }

export async function transcribe(ai: Ai, audio: Uint8Array, opts: TranscribeOpts): Promise<Transcript> {
  const groq = groqModel(opts.model);
  if (!groq) return { text: await workersAi(ai, audio, opts.mime, opts.model || DEFAULT_TRANSCRIBE_MODEL) };
  try {
    return { text: await viaGateway(ai, audio, groq, opts) };
  } catch (e: any) {
    // keep the reason short and free of content: it goes to the debug log
    const reason = String(e?.message ?? 'unknown error').slice(0, 120);
    return { text: await workersAi(ai, audio, opts.mime, DEFAULT_TRANSCRIBE_MODEL), fellBack: reason };
  }
}

async function viaGateway(ai: Ai, audio: Uint8Array, model: string, opts: TranscribeOpts): Promise<string> {
  if (!opts.gatewayToken) throw new Error('AI_GATEWAY_TOKEN is not set');
  const base = (await ai.gateway(opts.gatewayId || DEFAULT_GATEWAY_ID).getUrl('groq')).replace(/\/+$/, '');
  const mime = baseMime(opts.mime);
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), fileName(mime));
  form.append('model', model);
  form.append('response_format', 'json');
  const res = await (opts.fetch ?? fetch)(`${base}/audio/transcriptions`, {
    method: 'POST',
    // no provider Authorization header: the gateway adds the Groq key stored on it (BYOK)
    headers: { 'cf-aig-authorization': `Bearer ${opts.gatewayToken}`, 'cf-aig-collect-log': 'false' },
    body: form,
  });
  if (!res.ok) throw new Error(`groq ${res.status}`);
  const out = (await res.json()) as { text?: string };
  return (out?.text ?? '').trim();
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
