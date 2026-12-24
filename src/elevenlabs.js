// ElevenLabs text to speech.

import { STYLES, stripTags } from './text.js';

const DEFAULT_BASE = 'https://api.elevenlabs.io';

// Shown until the account's own list has loaded, or if the key isn't allowed to list models.
export const FALLBACK_MODELS = [
  { id: 'eleven_v4', name: 'Eleven v4' },
  { id: 'eleven_v4_turbo', name: 'Eleven v4 Turbo' },
  { id: 'eleven_v3', name: 'Eleven v3' },
  { id: 'eleven_flash_v2_5', name: 'Eleven Flash v2.5' },
  { id: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2' },
];

/** v3 and v4 models act out [whispering]-style tags. Older ones read them out loud. */
export const supportsTags = (model) => /^eleven_v[34]/.test(model);

export class ElevenLabsError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function explainError(status, body) {
  const detail = body?.detail;
  const first = Array.isArray(detail) ? detail[0] : detail;
  const codes = [first?.code, first?.status].filter(Boolean);
  const message = typeof detail === 'string' ? detail : (first?.message ?? first?.msg ?? '');
  const is = (...names) => names.some((name) => codes.includes(name));

  if (is('insufficient_permissions', 'missing_permissions')) {
    return new ElevenLabsError(`This ElevenLabs key isn't allowed to do that. ${message}`.trim(), 'permission');
  }
  if (is('quota_exceeded', 'insufficient_credits')) {
    return new ElevenLabsError('ElevenLabs is out of credits.', 'credits');
  }
  if (is('concurrent_limit_exceeded', 'rate_limit_exceeded', 'system_busy', 'too_many_concurrent_requests') || status === 429) {
    return new ElevenLabsError('ElevenLabs is busy or rate limited.', 'busy');
  }
  if (is('invalid_api_key', 'missing_api_key') || (status === 401 && codes.length === 0)) {
    return new ElevenLabsError("ElevenLabs didn't accept the API key. Copy it again from your ElevenLabs account.", 'key');
  }
  return new ElevenLabsError(`ElevenLabs error ${status}${message ? `: ${message}` : ''}`, 'other');
}

export function buildSpeechRequest({ text, style, model }) {
  const mood = style ? STYLES[style] : null;
  if (supportsTags(model)) {
    return {
      text: mood ? `[${mood.tag}] ${text}` : text,
      model_id: model,
      voice_settings: { stability: mood ? 0 : 0.5, similarity_boost: 0.75 },
    };
  }
  return {
    text: stripTags(text),
    model_id: model,
    voice_settings: { stability: 0.5, similarity_boost: 0.75, ...mood?.settings },
  };
}

export class ElevenLabs {
  #base;

  constructor({ base = DEFAULT_BASE } = {}) {
    this.#base = base.replace(/\/$/, '');
  }

  async #request(path, apiKey, { timeout = 15_000, ...options } = {}) {
    let response;
    try {
      response = await fetch(this.#base + path, {
        ...options,
        headers: { 'xi-api-key': apiKey, ...options.headers },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw new ElevenLabsError(
        error.name === 'TimeoutError' ? 'ElevenLabs took too long to answer.' : "Couldn't reach ElevenLabs. Check your internet connection.",
        'network',
      );
    }
    if (!response.ok) throw explainError(response.status, await response.json().catch(() => null));
    return response;
  }

  async listVoices(apiKey) {
    const voices = [];
    let token = '';
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ page_size: '100', include_total_count: 'false' });
      if (token) query.set('next_page_token', token);
      const body = await (await this.#request(`/v2/voices?${query}`, apiKey)).json();
      for (const voice of body.voices ?? []) {
        voices.push({ id: voice.voice_id, name: voice.name, own: voice.category !== 'premade' });
      }
      token = body.next_page_token;
      if (!body.has_more || !token) break;
    }
    return voices.sort((a, b) => b.own - a.own || a.name.localeCompare(b.name));
  }

  async listModels(apiKey) {
    const body = await (await this.#request('/v1/models', apiKey)).json();
    return body.filter((m) => m.can_do_text_to_speech).map((m) => ({ id: m.model_id, name: m.name }));
  }

  async credits(apiKey) {
    const body = await (await this.#request('/v1/user/subscription', apiKey)).json();
    return { used: body.character_count, limit: body.character_limit };
  }

  /** @returns {Promise<Buffer>} MP3 audio */
  async speak({ apiKey, voiceId, text, style, model }) {
    const path = `/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify(buildSpeechRequest({ text, style, model })),
      timeout: 30_000,
    };
    let response;
    try {
      response = await this.#request(path, apiKey, options);
    } catch (error) {
      if (error.code !== 'busy') throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      response = await this.#request(path, apiKey, options);
    }
    return Buffer.from(await response.arrayBuffer());
  }
}
