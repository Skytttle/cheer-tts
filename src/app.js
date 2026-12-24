// Ties chat, players, voices and the web pages together.

import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Config, MAX_SLOTS, newSlot } from './config.js';
import { ElevenLabs, FALLBACK_MODELS, supportsTags } from './elevenlabs.js';
import { Pools } from './pools.js';
import { SpeakerBot } from './speakerbot.js';
import { containsBlockedWord, estimateSpeechMs, prepareMessage, resolveStyle, stripTags, STYLES } from './text.js';
import { normalizeChannel, TwitchChat } from './twitch.js';

const MAX_QUEUE = 20;
const MAX_LOG = 60;
const MAX_RECENT = 40;
const START_TIMEOUT_MS = 12_000;
const GAP_MS = 250;
const MODEL_PREFERENCE = FALLBACK_MODELS.map((m) => m.id);
const GUEST = 'guest'; // the puppet used by the !tts command
const FREE_VOICE = { provider: 'browser', id: '' };
const IMAGE_TYPES = [
  ['png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['gif', (b) => /^GIF8[79]a$/.test(b.toString('latin1', 0, 6))],
  ['webp', (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'],
  ['jpg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
];

/** An error whose message is meant for the person using the dashboard. */
export class UserError extends Error {}

export class App {
  constructor({ dataDir, elevenBase, twitchUrl, twitchJoinTimeout, port }) {
    this.port = port;
    this.imageDir = join(dataDir, 'images');
    mkdirSync(this.imageDir, { recursive: true });
    this.config = new Config(dataDir);
    this.pools = new Pools();
    this.eleven = new ElevenLabs({ base: elevenBase });
    this.twitch = new TwitchChat({ url: twitchUrl, joinTimeout: twitchJoinTimeout });
    this.speakerbot = new SpeakerBot();

    this.clients = new Map(); // id -> { role, ready, send }
    this.players = new Map(); // slot id -> { login, name, lastMessage }
    this.audio = new Map(); // queue item id -> MP3 buffer
    this.queue = [];
    this.current = null;
    this.paused = false;
    this.log = [];
    this.recent = new Map(); // login -> display name
    this.cooldowns = new Map(); // login -> time they may use !tts again
    this.status = {
      twitch: { state: 'off', error: '' },
      speakerbot: { state: 'off', error: '' },
      elevenlabs: { state: 'off', error: '', voices: [], models: FALLBACK_MODELS, credits: null },
    };

    this.twitch.on('status', (status) => this.#setStatus('twitch', status));
    this.speakerbot.on('status', (status) => {
      this.#setStatus('speakerbot', status);
      this.#pump();
    });
    this.twitch.on('message', (message) => this.handleChat(message));
    this.twitch.on('messageDeleted', (id) => this.#dropWhere((item) => id && item.messageId === id));
    this.twitch.on('chatCleared', () => this.#dropWhere((item) => item.messageId));
    this.twitch.on('userCleared', (login) => this.#banned(login));
  }

  start() {
    if (this.config.values.channel) this.twitch.connect(this.config.values.channel);
    this.#connectSpeakerBot();
    this.refreshElevenLabs();
    this.ticker = setInterval(() => {
      this.#prune();
      this.publish();
    }, 5000);
  }

  stop() {
    clearInterval(this.ticker);
    clearTimeout(this.publishTimer);
    clearTimeout(this.creditsTimer);
    clearTimeout(this.pumpTimer);
    clearTimeout(this.current?.timer);
    this.current = null;
    this.queue = [];
    this.twitch.disconnect();
    this.speakerbot.disconnect();
    clearTimeout(this.publishTimer);
  }

  // ---------------------------------------------------------------- pages

  addClient(id, role, send) {
    this.clients.set(id, { role, ready: false, send });
    send('state', this.state());
    this.publish();
  }

  removeClient(id) {
    this.clients.delete(id);
    if (this.current?.playerId === id) this.#finish(this.current);
    this.publish();
  }

  #broadcast(event, data) {
    for (const client of this.clients.values()) client.send(event, data);
  }

  publish() {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.#broadcast('state', this.state());
    }, 40);
  }

  state() {
    const { elevenlabs, slots, ...settings } = this.config.values;
    const active = this.#activeLogins();
    const key = elevenlabs.apiKey;
    return {
      settings: {
        ...settings,
        // The key itself never leaves the server, so it can't be leaked by showing the dashboard on stream.
        elevenlabs: { model: elevenlabs.model, hasKey: Boolean(key), keyHint: key.slice(-4), tags: supportsTags(elevenlabs.model) },
      },
      slots: slots.map((slot) => ({
        ...slot,
        player: this.players.get(slot.id) ?? null,
        waiting: this.pools.size(slot.id, active),
      })),
      status: this.status,
      queue: this.queue.map(({ id, slotId, name, display }) => ({ id, slotId, name, text: display })),
      current: this.current && { id: this.current.id, slotId: this.current.slotId, name: this.current.name, text: this.current.display },
      paused: this.paused,
      waitingFor: this.paused || this.current || !this.queue.length ? '' : this.#blockedBy(this.queue[0]),
      overlayOpen: [...this.clients.values()].some((c) => c.role === 'overlay'),
      log: this.log,
      recent: [...this.recent.values()],
      styles: Object.entries(STYLES).map(([id, { label }]) => ({ id, label })),
      maxSlots: MAX_SLOTS,
      overlayUrl: `http://127.0.0.1:${this.port}/overlay`,
    };
  }

  #note(text, kind = 'info') {
    if (this.log[0]?.text === text) {
      this.log[0] = { ...this.log[0], at: Date.now(), times: this.log[0].times + 1 };
    } else {
      this.log.unshift({ id: randomUUID(), at: Date.now(), text, kind, times: 1 });
      this.log.length = Math.min(this.log.length, MAX_LOG);
    }
    if (kind === 'error') console.warn(text);
    this.publish();
  }

  #setStatus(name, status) {
    const before = this.status[name];
    this.status[name] = { ...before, ...status };
    if (status.error && status.error !== before.error) this.#note(status.error, 'error');
    this.publish();
  }

  // ---------------------------------------------------------------- chat

  #activeLogins() {
    return new Set([...this.players.values()].map((p) => p.login));
  }

  #prune() {
    this.pools.prune(this.config.values.chat.poolMinutes * 60_000);
    const now = Date.now();
    for (const [login, until] of this.cooldowns) if (until <= now) this.cooldowns.delete(login);
  }

  handleChat(message) {
    const { chat, ttsCommand, slots } = this.config.values;
    if (chat.blockedUsers.includes(message.login)) return;
    this.recent.delete(message.login);
    this.recent.set(message.login, message.name);
    if (this.recent.size > MAX_RECENT) this.recent.delete(this.recent.keys().next().value);

    const typed = message.text.trim();
    const lower = typed.toLowerCase();
    const joined = slots.find((slot) => slot.keyword === lower);
    if (joined) {
      this.pools.join(joined.id, message.login, message.name);
      this.publish();
      return;
    }
    if (ttsCommand.enabled && lower.startsWith(`${ttsCommand.command} `)) {
      this.#handleTtsCommand(message, typed.slice(ttsCommand.command.length + 1));
      return;
    }
    const slot = slots.find((s) => this.players.get(s.id)?.login === message.login);
    if (!slot || !slot.ttsOn || typed.startsWith('!')) return;
    this.#say(message, message.text, message.emotes, { slotId: slot.id, voice: slot.voice, style: slot.style });
  }

  #handleTtsCommand(message, text) {
    const { ttsCommand } = this.config.values;
    const allowed = { everyone: true, subs: message.sub || message.vip, vips: message.vip, mods: message.mod }[ttsCommand.who];
    if (!allowed) return;
    if (!message.mod && (this.cooldowns.get(message.login) ?? 0) > Date.now()) return;
    // Emote positions count from the start of the full message, so shift them past the command.
    const offset = Array.from(message.text).length - Array.from(message.text.trimStart()).length + Array.from(ttsCommand.command).length + 1;
    const emotes = message.emotes.replace(/(\d+)-(\d+)/g, (_, a, b) => `${a - offset}-${b - offset}`);
    if (this.#say(message, text, emotes, { slotId: GUEST, voice: ttsCommand.voice, style: ttsCommand.style })) {
      this.cooldowns.set(message.login, Date.now() + ttsCommand.cooldown * 1000);
    }
  }

  #say(message, text, emotes, { slotId, voice, style }) {
    const { chat, elevenlabs } = this.config.values;
    const allowTags = chat.allowTags && voice.provider === 'elevenlabs' && supportsTags(elevenlabs.model);
    const ready = prepareMessage(text, { emotes, stripEmotes: chat.stripEmotes, maxLength: chat.maxLength, allowTags });
    if (!ready) return false;
    if (containsBlockedWord(message.text, chat.blockedWords) || containsBlockedWord(ready.text, chat.blockedWords)) {
      this.#note(`Skipped a message from ${message.name}: it has a blocked word.`);
      return false;
    }
    const player = this.players.get(slotId);
    const display = stripTags(ready.text) || ready.text;
    if (player) player.lastMessage = display;
    this.#enqueue({
      messageId: message.id,
      login: message.login,
      name: message.name,
      slotId,
      voice,
      style: ready.style ?? resolveStyle(style) ?? '',
      display,
      spoken: chat.sayNames ? `${message.name} says: ${ready.text}` : ready.text,
    });
    return true;
  }

  #banned(login) {
    this.pools.remove(login);
    this.recent.delete(login);
    for (const [slotId, player] of this.players) {
      if (player.login !== login) continue;
      this.players.delete(slotId);
      this.#note(`${player.name} was timed out or banned, so they were removed.`);
    }
    this.#dropWhere((item) => item.login === login);
    this.publish();
  }

  // ---------------------------------------------------------------- queue

  #enqueue(item) {
    this.queue.push({ id: randomUUID(), ...item });
    if (this.queue.length > MAX_QUEUE) this.#forget(this.queue.shift());
    this.publish();
    this.#pump();
  }

  #forget(item) {
    item.dropped = true;
    this.audio.delete(item.id);
  }

  #dropWhere(test) {
    this.queue = this.queue.filter((item) => {
      if (!test(item)) return true;
      this.#forget(item);
      return false;
    });
    if (this.current && test(this.current)) this.#cutOff();
    this.publish();
  }

  /** Stops whatever is being said right now. */
  #cutOff() {
    const item = this.current;
    if (!item) return;
    if (item.sentToSpeakerBot) this.speakerbot.stop();
    this.#finish(item);
  }

  #findClient(role) {
    // Only one page makes the sound, otherwise two open tabs would talk over each other.
    let found = null;
    for (const [id, client] of this.clients) if (client.role === role && client.ready) found = id;
    return found;
  }

  #soundRole(voice) {
    // The free voices come from the browser itself, which OBS's built-in browser doesn't have.
    return voice.provider === 'browser' ? 'dashboard' : this.config.values.audio.output;
  }

  #blockedBy({ voice }) {
    if (voice.provider === 'speakerbot') return '';
    const role = this.#soundRole(voice);
    return this.#findClient(role) ? '' : role;
  }

  #pump() {
    if (this.paused || this.current || !this.queue.length) return;
    if (this.#blockedBy(this.queue[0])) return this.publish();
    const item = this.queue.shift();
    this.current = item;
    this.publish();
    this.#speak(item);
  }

  #synthesize(item) {
    item.synthesis ??= (async () => {
      const { apiKey, model } = this.config.values.elevenlabs;
      const audio = await this.eleven.speak({ apiKey, voiceId: item.voice.id, text: item.spoken, style: item.style, model });
      if (!item.dropped) this.audio.set(item.id, audio);
      this.#refreshCreditsSoon();
    })();
    item.synthesis.catch(() => {}); // reported by #speak when this item's turn comes
    return item.synthesis;
  }

  async #speak(item) {
    try {
      if (item.voice.provider === 'elevenlabs') {
        if (!this.config.values.elevenlabs.apiKey) throw new Error('Add your ElevenLabs API key in Settings to use this voice.');
        await this.#synthesize(item);
      }
      if (this.current !== item) return;
      this.#prepareNext();
      if (item.voice.provider === 'speakerbot') {
        const spoken = stripTags(item.spoken);
        this.speakerbot.speak(item.voice.id, spoken);
        item.sentToSpeakerBot = true;
        this.#announce(item, null);
        // Speaker.bot doesn't report when it's done, so go by the length of the message.
        item.timer = setTimeout(() => this.#finish(item), estimateSpeechMs(spoken));
        return;
      }
    } catch (error) {
      if (this.current !== item) return;
      const canFallBack = this.config.values.chat.fallback && this.#findClient('dashboard');
      this.#note(`${error.message}${canFallBack ? ' Used a free voice instead.' : ''}`, 'error');
      if (!canFallBack) return this.#finish(item);
      item.voice = FREE_VOICE;
      item.spoken = stripTags(item.spoken);
    }
    const client = this.#findClient(this.#soundRole(item.voice));
    if (!client) {
      // The page closed while the voice was being made: put it back and wait.
      this.current = null;
      this.queue.unshift(item);
      return this.publish();
    }
    item.playerId = client;
    item.timer = setTimeout(() => {
      this.#note("A message didn't start playing, so it was skipped.", 'error');
      this.#finish(item);
    }, START_TIMEOUT_MS);
    this.#announce(item, client);
  }

  #prepareNext() {
    const next = this.queue[0];
    if (next?.voice.provider === 'elevenlabs' && this.config.values.elevenlabs.apiKey) this.#synthesize(next);
  }

  #announce(item, playerId) {
    const mood = STYLES[item.style];
    for (const [id, client] of this.clients) {
      client.send('speak', {
        id: item.id,
        slotId: item.slotId,
        name: item.name,
        text: item.display,
        play: id === playerId,
        audioUrl: item.voice.provider === 'elevenlabs' ? `/audio/${item.id}` : '',
        browserVoice:
          item.voice.provider === 'browser'
            ? { id: item.voice.id, text: stripTags(item.spoken), pitch: mood?.pitch ?? 1, rate: mood?.rate ?? 1 }
            : null,
      });
    }
  }

  /** Reports from the page that is playing the sound. */
  playback(clientId, { id, event, durationMs, error }) {
    const item = this.current;
    if (!item || item.id !== id || item.playerId !== clientId) return;
    if (event === 'started') {
      clearTimeout(item.timer);
      const expected = Number.isFinite(durationMs) ? Math.min(durationMs, 300_000) + 3000 : estimateSpeechMs(item.spoken) * 3 + 5000;
      item.timer = setTimeout(() => this.#finish(item), expected);
    } else if (event === 'finished') {
      if (error) this.#note(`Couldn't play that message: ${String(error).slice(0, 120)}`, 'error');
      this.#finish(item);
    }
  }

  #finish(item) {
    if (this.current !== item) return;
    clearTimeout(item.timer);
    this.current = null;
    this.#forget(item);
    this.#broadcast('end', { id: item.id, slotId: item.slotId });
    this.publish();
    clearTimeout(this.pumpTimer);
    this.pumpTimer = setTimeout(() => this.#pump(), GAP_MS);
  }

  setClientReady(clientId, ready) {
    const client = this.clients.get(clientId);
    if (!client) return;
    client.ready = ready;
    this.publish();
    this.#pump();
  }

  // ---------------------------------------------------------------- voices

  #connectSpeakerBot() {
    const { url, aliases } = this.config.values.speakerbot;
    if (aliases.length) this.speakerbot.connect(url);
    else this.speakerbot.disconnect();
  }

  async refreshElevenLabs({ assign = false } = {}) {
    const { apiKey } = this.config.values.elevenlabs;
    if (!apiKey) {
      this.#setStatus('elevenlabs', { state: 'off', error: '', voices: [], models: FALLBACK_MODELS, credits: null });
      return;
    }
    this.#setStatus('elevenlabs', { state: 'connecting', error: '' });
    const [voices, models, credits] = await Promise.allSettled([
      this.eleven.listVoices(apiKey),
      this.eleven.listModels(apiKey),
      this.eleven.credits(apiKey),
    ]);
    if (this.config.values.elevenlabs.apiKey !== apiKey) return; // changed while we were waiting

    const status = { voices: voices.value ?? [], credits: credits.value ?? null };
    if (models.value?.length) {
      status.models = models.value;
      if (!models.value.some((m) => m.id === this.config.values.elevenlabs.model)) {
        const best = MODEL_PREFERENCE.find((id) => models.value.some((m) => m.id === id)) ?? models.value[0].id;
        this.config.update({ elevenlabs: { model: best } });
      }
    }
    if (voices.status === 'fulfilled') {
      this.#setStatus('elevenlabs', { state: 'connected', error: '', ...status });
      if (assign) this.#assignVoices('elevenlabs', status.voices.map((v) => v.id));
    } else if (voices.reason.code === 'permission') {
      this.#setStatus('elevenlabs', {
        state: 'connected',
        error: 'This key can\'t list your voices. Turn on "Voices: Read" for it, or paste voice IDs yourself.',
        ...status,
      });
    } else {
      this.#setStatus('elevenlabs', { state: 'error', error: voices.reason.message, ...status });
    }
  }

  #refreshCreditsSoon() {
    clearTimeout(this.creditsTimer);
    this.creditsTimer = setTimeout(async () => {
      try {
        const credits = await this.eleven.credits(this.config.values.elevenlabs.apiKey);
        this.#setStatus('elevenlabs', { credits });
      } catch {
        /* the credit count is only a nicety */
      }
    }, 5000);
  }

  /** First-time setup: give each player still on the default voice one of the new ones. */
  #assignVoices(provider, ids) {
    if (!ids.length) return;
    const { slots, ttsCommand } = this.config.values;
    const untouched = (v) => v.provider === 'browser' && v.id === '';
    slots.forEach((slot, index) => {
      if (untouched(slot.voice)) slot.voice = { provider, id: ids[index % ids.length] };
    });
    if (untouched(ttsCommand.voice)) ttsCommand.voice = { provider, id: ids[slots.length % ids.length] };
    this.config.save();
    this.publish();
  }

  // ---------------------------------------------------------------- dashboard buttons

  #slot(id) {
    const slot = this.config.values.slots.find((s) => s.id === id);
    if (!slot) throw new UserError("That player doesn't exist any more.");
    return slot;
  }

  #setPlayer(slot, login, name) {
    for (const [slotId, player] of this.players) if (player.login === login) this.#removePlayer(slotId);
    this.#removePlayer(slot.id);
    this.pools.remove(login);
    this.players.set(slot.id, { login, name, lastMessage: '' });
    this.#note(`${name} is now player ${slot.id}.`);
  }

  #removePlayer(slotId) {
    if (this.players.delete(slotId)) this.#dropWhere((item) => item.slotId === slotId && item.login);
  }

  #pick(slot) {
    this.#prune();
    const excluded = new Set([...this.#activeLogins(), ...this.config.values.chat.blockedUsers]);
    const picked = this.pools.pick(slot.id, excluded);
    if (picked) this.#setPlayer(slot, picked.login, picked.name);
    return Boolean(picked);
  }

  actions = {
    pick: ({ slotId }) => {
      const slot = this.#slot(slotId);
      if (!this.#pick(slot)) throw new UserError(`Nobody is waiting. Ask chat to type ${slot.keyword}.`);
    },
    pickAll: () => {
      const picked = this.config.values.slots.filter((slot) => this.#pick(slot));
      if (!picked.length) throw new UserError('Nobody is waiting. Ask chat to type a player keyword.');
    },
    choose: ({ slotId, name }) => {
      const slot = this.#slot(slotId);
      const login = normalizeChannel(name);
      if (!login) {
        // People with non-Latin display names: look them up among recent chatters.
        const known = [...this.recent].find(([, display]) => display === String(name ?? '').trim().replace(/^@/, ''));
        if (!known) throw new UserError("That doesn't look like a Twitch username.");
        return this.#setPlayer(slot, ...known);
      }
      this.#setPlayer(slot, login, this.recent.get(login) ?? String(name).trim().replace(/^@/, ''));
    },
    removePlayer: ({ slotId }) => {
      this.#removePlayer(this.#slot(slotId).id);
      this.publish();
    },
    clearPool: ({ slotId }) => {
      this.pools.clear(this.#slot(slotId).id);
      this.publish();
    },
    updateSlot: ({ slotId, patch }) => {
      const slot = this.#slot(slotId);
      const keyword = typeof patch?.keyword === 'string' ? patch.keyword.trim().toLowerCase() : null;
      if (keyword && this.config.values.slots.some((s) => s !== slot && s.keyword === keyword)) {
        throw new UserError(`Another player already uses ${keyword}.`);
      }
      const { image, ...allowed } = patch ?? {}; // images only change through an upload or removeImage
      const rejected = this.config.updateSlot(slot, allowed);
      this.publish();
      if (rejected.includes('keyword')) throw new UserError('Keywords need at least 2 characters and no spaces.');
    },
    addSlot: () => {
      const { slots } = this.config.values;
      if (slots.length >= MAX_SLOTS) throw new UserError(`You can have up to ${MAX_SLOTS} players.`);
      const slot = newSlot(slots.length + 1);
      const { elevenlabs } = this.status;
      if (elevenlabs.voices.length) slot.voice = { provider: 'elevenlabs', id: elevenlabs.voices[slots.length % elevenlabs.voices.length].id };
      slots.push(slot);
      this.config.save();
      this.publish();
    },
    removeSlot: () => {
      const { slots } = this.config.values;
      if (slots.length <= 1) throw new UserError('You need at least one player.');
      const slot = slots.pop();
      this.#removePlayer(slot.id);
      this.pools.clear(slot.id);
      this.#deleteImage(slot.image);
      this.config.save();
      this.publish();
    },
    removeImage: ({ slotId }) => {
      const slot = this.#slot(slotId);
      this.#deleteImage(slot.image);
      this.config.updateSlot(slot, { image: '' });
      this.publish();
    },
    testVoice: ({ slotId }) => {
      const guest = slotId === GUEST;
      const { voice, style } = guest ? this.config.values.ttsCommand : this.#slot(slotId);
      const line = 'Hello chat, this is my voice.';
      const name = guest ? 'Chat' : (this.players.get(slotId)?.name ?? `Player ${slotId}`);
      this.#enqueue({ messageId: '', login: '', name, slotId, voice, style: resolveStyle(style) ?? '', display: line, spoken: line });
    },
    testChat: ({ name, text }) => {
      const login = normalizeChannel(name);
      if (!login) throw new UserError('Enter a Twitch-style username, like test_viewer.');
      if (typeof text !== 'string' || !text.trim()) throw new UserError('Type a message to test.');
      this.handleChat({
        id: randomUUID(), login, name: String(name).trim().replace(/^@/, ''), text: text.slice(0, 500), emotes: '', mod: false, vip: false, sub: false,
      });
    },
    skip: () => this.#cutOff(),
    clearQueue: () => this.#dropWhere(() => true),
    setPaused: ({ paused }) => {
      this.paused = Boolean(paused);
      this.publish();
      this.#pump();
    },
    updateSettings: ({ patch }) => this.#updateSettings(patch),
    refreshVoices: () => this.refreshElevenLabs(),
  };

  #updateSettings(patch) {
    if (typeof patch?.channel === 'string' && patch.channel.trim() && !normalizeChannel(patch.channel)) {
      throw new UserError("That doesn't look like a Twitch channel name.");
    }
    if (patch?.speakerbot?.url !== undefined && !/^wss?:\/\/\S+$/i.test(patch.speakerbot.url)) {
      throw new UserError('The Speaker.bot address should start with ws://');
    }
    const before = structuredClone(this.config.values);
    const rejected = this.config.update(patch);
    const after = this.config.values;

    if (after.channel !== before.channel || (patch?.channel && this.status.twitch.state === 'error')) {
      for (const slot of after.slots) this.pools.clear(slot.id);
      this.recent.clear();
      this.twitch.connect(after.channel);
    }
    if (after.elevenlabs.apiKey !== before.elevenlabs.apiKey) this.refreshElevenLabs({ assign: true });
    if (JSON.stringify(after.speakerbot) !== JSON.stringify(before.speakerbot)) {
      if (after.speakerbot.url !== before.speakerbot.url || !after.speakerbot.aliases.length || !before.speakerbot.aliases.length) {
        this.#connectSpeakerBot();
      }
      if (!before.speakerbot.aliases.length) this.#assignVoices('speakerbot', after.speakerbot.aliases);
    }
    this.publish();
    this.#pump();
    if (rejected.length) throw new UserError(`Some settings weren't saved because they aren't valid: ${rejected.join(', ')}`);
  }

  // ---------------------------------------------------------------- images

  saveImage(slotId, data) {
    const slot = this.#slot(slotId);
    const type = IMAGE_TYPES.find(([, matches]) => matches(data))?.[0];
    if (!type) throw new UserError('Use a PNG, GIF, WebP or JPG image.');
    const name = `player${slot.id}-${Date.now()}.${type}`;
    writeFileSync(join(this.imageDir, name), data);
    this.#deleteImage(slot.image);
    this.config.updateSlot(slot, { image: name });
    this.publish();
  }

  #deleteImage(name) {
    if (name) rmSync(join(this.imageDir, name), { force: true });
  }
}
