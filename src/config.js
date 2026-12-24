// Settings, saved to data/config.json.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveStyle } from './text.js';
import { normalizeChannel } from './twitch.js';

export const MAX_SLOTS = 6;
const SLOT_COLORS = ['#ff6b4a', '#4fd6a5', '#ffc53d', '#5cb8ff', '#ff8fc4', '#b79bff'];
const PROVIDERS = ['browser', 'elevenlabs', 'speakerbot'];

export function newSlot(id) {
  return {
    id,
    keyword: `!player${id}`,
    color: SLOT_COLORS[(id - 1) % SLOT_COLORS.length],
    image: '',
    voice: { provider: 'browser', id: '' },
    style: '',
    ttsOn: true,
  };
}

const defaults = () => ({
  channel: '',
  elevenlabs: { apiKey: '', model: 'eleven_v4' },
  speakerbot: { url: 'ws://127.0.0.1:7680/', aliases: [] },
  audio: { output: 'dashboard', volume: 0.9 },
  chat: {
    maxLength: 200,
    stripEmotes: true,
    allowTags: false,
    sayNames: false,
    fallback: true,
    poolMinutes: 8,
    blockedWords: [],
    blockedUsers: [],
  },
  ttsCommand: { enabled: false, command: '!tts', who: 'everyone', cooldown: 30, voice: { provider: 'browser', id: '' }, style: '' },
  overlay: { showText: true, showJoinHint: true },
  slots: [newSlot(1), newSlot(2), newSlot(3)],
});

const text = (max) => (v) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const flag = (v) => (typeof v === 'boolean' ? v : undefined);
const number = (min, max) => (v) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined;
const oneOf = (...options) => (v) => (options.includes(v) ? v : undefined);
const list = (clean = (s) => s) => (v) =>
  Array.isArray(v)
    ? [...new Set(v.filter((s) => typeof s === 'string').map((s) => clean(s.trim())).filter(Boolean))].slice(0, 1000)
    : undefined;
const command = (v) => (typeof v === 'string' && /^\S{2,30}$/.test(v.trim()) ? v.trim().toLowerCase() : undefined);
const voice = (v) =>
  PROVIDERS.includes(v?.provider) && typeof v.id === 'string' ? { provider: v.provider, id: v.id.slice(0, 300) } : undefined;
const style = (v) => (v === '' || v === 'random' ? v : (resolveStyle(v) ?? undefined));
const wsUrl = (v) => (typeof v === 'string' && /^wss?:\/\/\S+$/i.test(v.trim()) ? v.trim() : undefined);

// Every setting the dashboard may change, with the check it must pass.
const SCHEMA = {
  channel: (v) => (v === '' ? '' : normalizeChannel(v) || undefined),
  elevenlabs: { apiKey: text(200), model: text(100) },
  speakerbot: { url: wsUrl, aliases: list() },
  audio: { output: oneOf('dashboard', 'overlay'), volume: number(0, 1) },
  chat: {
    maxLength: number(20, 500),
    stripEmotes: flag,
    allowTags: flag,
    sayNames: flag,
    fallback: flag,
    poolMinutes: number(1, 120),
    blockedWords: list(),
    blockedUsers: list((s) => s.replace(/^@/, '').toLowerCase()),
  },
  ttsCommand: {
    enabled: flag,
    command,
    who: oneOf('everyone', 'subs', 'vips', 'mods'),
    cooldown: number(0, 3600),
    voice,
    style,
  },
  overlay: { showText: flag, showJoinHint: flag },
};

const SLOT_SCHEMA = {
  keyword: command,
  color: (v) => (/^#[0-9a-f]{6}$/i.test(v) ? v : undefined),
  image: (v) => (v === '' || /^[\w-]+\.(png|gif|webp|jpg)$/.test(v) ? v : undefined),
  voice,
  style,
  ttsOn: flag,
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
    if (Array.isArray(saved.slots) && saved.slots.length) {
      this.values.slots = saved.slots.slice(0, MAX_SLOTS).map((savedSlot, index) => {
        const slot = newSlot(index + 1);
        merge(slot, savedSlot, SLOT_SCHEMA);
        return slot;
      });
    }
  }

  update(patch) {
    const rejected = merge(this.values, patch, SCHEMA);
    this.save();
    return rejected;
  }

  updateSlot(slot, patch) {
    const rejected = merge(slot, patch, SLOT_SCHEMA);
    this.save();
    return rejected;
  }

  save() {
    const temporary = `${this.#file}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.values, null, 2));
    renameSync(temporary, this.#file);
  }
}
