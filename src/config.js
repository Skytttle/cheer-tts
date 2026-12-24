// Settings, saved to data/config.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanPhrase, resolveStyle } from './text.js';
import { normalizeChannel } from './twitch.js';

export const MAX_VOICES = 24;
const STARTER_NAME = 'voice';

export function newVoice(id) {
  return {
    id,
    name: `${STARTER_NAME}${id}`,
    phrases: [`${STARTER_NAME}${id}`], // the [key words] that switch to it
    voice: { provider: 'windows', id: '' }, // '' is the Windows default voice
    style: '',
    effect: 'none',
    speed: 1,
    pitch: 1,
    volume: 1,
    minBits: 1,
    image: '',
  };
}

/** True until the streamer (or voice setup) gives it a real name. */
export const hasStarterName = (voice) => voice.name === `${STARTER_NAME}${voice.id}`;

const defaults = () => ({
  channel: '',
  elevenlabs: { apiKey: '', model: 'eleven_v4' },
  speakerbot: { url: 'ws://127.0.0.1:7680/', aliases: [] },
  obs: { url: 'ws://127.0.0.1:4455', password: '', enabled: false },
  audio: { output: 'auto', volume: 0.9 },
  cheers: {
    on: true,
    minBits: 300,
    voiceId: 1, // 0 = a random one
    keyWords: true, // "[goblin] hi" is read by the voice with that key word
    spoken: '{message}',
    showEmpty: false,
    maxLength: 300,
  },
  filters: { stripEmotes: true, allowTags: false, blockedWords: [], blockedUsers: [] },
  look: {
    x: 50, y: 92, width: 760,
    layout: 'above', align: 'center',
    image: '', imageSize: 300, motion: 'bob', motionAmount: 100,
    title: '{name} cheered {bits} bits', showMessage: true, reveal: 'all',
    font: 'Bahnschrift', weight: 700, uppercase: false,
    titleSize: 38, titleColor: '#ffc53d', messageSize: 46, messageColor: '#ffffff',
    outlineWidth: 0, outlineColor: '#000000',
    boxColor: '#17132e', boxOpacity: 88, boxRadius: 14, boxPadding: 26, borderWidth: 0, borderColor: '#ffc53d',
    enter: 'pop', enterMs: 350, staySeconds: 2.5,
    sound: 'none', soundFile: '', soundMs: 0, soundVolume: 0.7,
    css: '',
  },
  voices: [newVoice(1)],
});

const text = (max) => (v) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const flag = (v) => (typeof v === 'boolean' ? v : undefined);
const number = (min, max) => (v) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
const whole = (min, max) => (v) => (Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : undefined);
const oneOf = (...options) => (v) => (options.includes(v) ? v : undefined);
const list = (clean = (s) => s) => (v) =>
  Array.isArray(v)
    ? [...new Set(v.filter((s) => typeof s === 'string').map((s) => clean(s.trim())).filter(Boolean))].slice(0, 1000)
    : undefined;
const color = (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v : undefined);
const file = (v) => (v === '' || /^[\w-]+\.(png|gif|webp|jpg|mp3|wav|ogg)$/.test(v) ? v : undefined);
const voice = (v) =>
  ['windows', 'elevenlabs', 'speakerbot'].includes(v?.provider) && typeof v.id === 'string'
    ? { provider: v.provider, id: v.id.slice(0, 300) }
    : undefined;
const style = (v) => (v === '' || v === 'random' ? v : (resolveStyle(v) ?? undefined));
const wsUrl = (v) => (typeof v === 'string' && /^wss?:\/\/\S+$/i.test(v.trim()) ? v.trim() : undefined);

export function cleanVoiceName(v) {
  return typeof v === 'string' ? Array.from(v.replace(/\s+/g, ' ').trim()).slice(0, 40).join('') || undefined : undefined;
}

export const cleanPhrases = (v) => (Array.isArray(v) ? [...new Set(v.map(cleanPhrase).filter(Boolean))].slice(0, 20) : undefined);

// Every setting the dashboard may change, with the check it must pass.
const SCHEMA = {
  channel: (v) => (v === '' ? '' : normalizeChannel(v) || undefined),
  elevenlabs: { apiKey: text(200), model: text(100) },
  speakerbot: { url: wsUrl, aliases: list() },
  obs: { url: wsUrl, password: text(200), enabled: flag },
  audio: { output: oneOf('auto', 'overlay', 'dashboard'), volume: number(0, 1) },
  cheers: {
    on: flag,
    minBits: whole(1, 1_000_000),
    voiceId: whole(0, 1_000_000),
    keyWords: flag,
    spoken: (v) => (typeof v === 'string' && v.includes('{message}') ? v.trim().slice(0, 200) : undefined),
    showEmpty: flag,
    maxLength: whole(20, 500),
  },
  filters: {
    stripEmotes: flag,
    allowTags: flag,
    blockedWords: list(),
    blockedUsers: list((s) => s.replace(/^@/, '').toLowerCase()),
  },
  look: {
    x: number(0, 100), y: number(0, 100), width: whole(200, 1920),
    layout: oneOf('above', 'below', 'left', 'right'), align: oneOf('left', 'center', 'right'),
    image: file, imageSize: whole(40, 1080), motion: oneOf('none', 'bob', 'grow', 'shake', 'squash'), motionAmount: whole(0, 300),
    title: text(200), showMessage: flag, reveal: oneOf('all', 'words'),
    font: text(100), weight: whole(100, 900), uppercase: flag,
    titleSize: whole(10, 200), titleColor: color, messageSize: whole(10, 200), messageColor: color,
    outlineWidth: whole(0, 30), outlineColor: color,
    boxColor: color, boxOpacity: whole(0, 100), boxRadius: whole(0, 200), boxPadding: whole(0, 200),
    borderWidth: whole(0, 40), borderColor: color,
    enter: oneOf('none', 'fade', 'pop', 'up', 'down', 'left', 'right'), enterMs: whole(0, 3000), staySeconds: number(0, 30),
    sound: oneOf('none', 'ding', 'custom'), soundFile: file, soundMs: whole(0, 10_000), soundVolume: number(0, 1),
    css: text(20_000),
  },
};

const VOICE_SCHEMA = {
  name: cleanVoiceName,
  phrases: cleanPhrases,
  voice,
  style,
  effect: oneOf('none', 'echo', 'cave', 'radio', 'robot'),
  speed: number(0.5, 2),
  pitch: number(0.5, 2),
  volume: number(0, 2),
  minBits: whole(1, 1_000_000),
  image: file,
};

/** Copies valid values from `patch` onto `target`; unknown keys and bad values are reported, not applied. */
function merge(target, patch, schema, path = '') {
  const rejected = [];
  if (!patch || typeof patch !== 'object') return rejected;
  for (const [key, value] of Object.entries(patch)) {
    const rule = Object.hasOwn(schema, key) ? schema[key] : null;
    if (typeof rule === 'function') {
      const clean = rule(value);
      if (clean === undefined) rejected.push(path + key);
      else target[key] = clean;
    } else if (rule) {
      rejected.push(...merge(target[key], value, rule, `${path}${key}.`));
    }
  }
  return rejected;
}

export class Config {
  #file;

  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true });
    this.#file = join(dataDir, 'config.json');
    this.values = defaults();
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // Keep the damaged file so nothing (like an API key) is lost for good.
        renameSync(this.#file, `${this.#file}.broken`);
        console.warn('Your settings file was damaged, so it was renamed to config.json.broken and settings were reset.');
      }
      return;
    }
    merge(this.values, saved, SCHEMA);
    if (Array.isArray(saved.voices) && saved.voices.length) {
      const used = new Set();
      this.values.voices = saved.voices.slice(0, MAX_VOICES).map((savedVoice, index) => {
        let id = Number.isInteger(savedVoice?.id) && savedVoice.id > 0 ? savedVoice.id : index + 1;
        while (used.has(id)) id++;
        used.add(id);
        const character = newVoice(id);
        merge(character, savedVoice, VOICE_SCHEMA);
        if (!savedVoice?.phrases) character.phrases = cleanPhrases([character.name]); // saved before key words existed
        return character;
      });
    }
  }

  update(patch) {
    const rejected = merge(this.values, patch, SCHEMA);
    this.save();
    return rejected;
  }

  updateVoice(character, patch) {
    const rejected = merge(character, patch, VOICE_SCHEMA);
    this.save();
    return rejected;
  }

  /** Puts the look back to how it came, keeping uploaded files. */
  resetLook() {
    const { image, soundFile, soundMs } = this.values.look;
    this.values.look = { ...defaults().look, image, soundFile, soundMs };
    this.save();
  }

  save() {
    const temporary = `${this.#file}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.values, null, 2));
    renameSync(temporary, this.#file);
  }
}
