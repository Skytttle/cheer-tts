// Ties cheers, voices, OBS and the web pages together.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fillTemplate } from '../public/template.js';
import { cleanPhrases, cleanVoiceName, Config, hasStarterName, MAX_VOICES, newVoice } from './config.js';
import { ElevenLabs, FALLBACK_MODELS, supportsTags } from './elevenlabs.js';
import { Obs } from './obs.js';
import { SpeakerBot } from './speakerbot.js';
import { cleanPhrase, containsBlockedWord, estimateSpeechMs, isSpeakable, prepareMessage, resolveStyle, splitAtKeyWords, stripTags, STYLES } from './text.js';
import { normalizeChannel, TwitchChat } from './twitch.js';
import { WindowsVoices } from './windows-voices.js';

const MAX_RECENT = 100;
const MAX_LOG = 60;
const START_TIMEOUT_MS = 12_000;
const GAP_MS = 900; // between one message and the next
const DING_MS = 700; // the built-in alert sound, made in public/link.js
const MODEL_PREFERENCE = FALLBACK_MODELS.map((m) => m.id);
const starts = (...bytes) => (b) => b.subarray(0, bytes.length).equals(Buffer.from(bytes));
const riff = (kind) => (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === kind;
const FILE_TYPES = {
  image: {
    png: starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    gif: (b) => /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)),
    webp: riff('WEBP'),
    jpg: starts(0xff, 0xd8, 0xff),
  },
  sound: {
    wav: riff('WAVE'),
    ogg: starts(0x4f, 0x67, 0x67, 0x53),
    mp3: (b) => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  },
};

/** An error whose message is meant for the person using the dashboard. */
export class UserError extends Error {}

export class App {
  constructor({ dataDir, elevenBase, twitchUrl, twitchJoinTimeout, port, overlayFile = '', windows = new WindowsVoices() }) {
    this.port = port;
    this.overlayFile = overlayFile;
    this.pageVersion = ''; // set by the web server
    this.fileDir = join(dataDir, 'files');
    mkdirSync(this.fileDir, { recursive: true });
    this.config = new Config(dataDir);
    this.eleven = new ElevenLabs({ base: elevenBase });
    this.twitch = new TwitchChat({ url: twitchUrl, joinTimeout: twitchJoinTimeout });
    this.speakerbot = new SpeakerBot();
    this.windows = windows;
    this.obs = new Obs();

    this.clients = new Map(); // id -> { role, ready, send }
    this.queue = [];
    this.current = null;
    this.paused = false;
    this.muted = false;
    this.log = [];
    this.recent = []; // newest first, so a cheer can be played again
    this.status = {
      twitch: { state: 'off', error: '' },
      speakerbot: { state: 'off', error: '' },
      elevenlabs: { state: 'off', error: '', voices: [], models: FALLBACK_MODELS, credits: null },
      windows: { state: 'off', error: '', voices: [] },
      obs: { state: 'off', error: '', scenes: [], currentScene: '', added: false },
    };

    for (const name of ['twitch', 'speakerbot', 'windows', 'obs']) this[name].on('status', (status) => this.#setStatus(name, status));
    this.speakerbot.on('status', () => this.#pump());
    this.obs.on('connected', () => this.#obsConnected());
    this.twitch.on('message', (message) => this.handleChat(message));
    this.twitch.on('messageDeleted', (id) => this.#forgetCheers((cheer) => id && cheer.messageId === id));
    this.twitch.on('chatCleared', () => this.#forgetCheers((cheer) => cheer.messageId));
    this.twitch.on('userCleared', (login) => this.#forgetCheers((cheer) => cheer.login === login));
  }

  start() {
    const { channel, obs } = this.config.values;
    this.windows.start();
    if (channel) this.twitch.connect(channel);
    if (obs.enabled) this.obs.connect(obs);
    this.#connectSpeakerBot();
    this.refreshElevenLabs();
  }

  stop() {
    this.stopped = true;
    for (const timer of [this.creditsTimer, this.pumpTimer, this.obsTimer, this.current?.timer]) clearTimeout(timer);
    this.current = null;
    this.queue = [];
    this.twitch.disconnect();
    this.speakerbot.disconnect();
    this.obs.disconnect();
    this.windows.stop();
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
    if (this.publishTimer || this.stopped) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.#broadcast('state', this.state());
    }, 40);
  }

  state() {
    const { elevenlabs, obs, voices, ...settings } = this.config.values;
    const key = elevenlabs.apiKey;
    const brief = ({ id, name, bits, text, note }) => ({ id, name, bits, text, note });
    return {
      pageVersion: this.pageVersion,
      settings: {
        ...settings,
        // Keys and passwords never leave the server, so showing the dashboard on stream can't leak them.
        elevenlabs: { model: elevenlabs.model, hasKey: Boolean(key), keyHint: key.slice(-4) },
        obs: { url: obs.url, enabled: obs.enabled, hasPassword: Boolean(obs.password) },
      },
      voices,
      status: this.status,
      fonts: this.windows.fonts,
      queue: this.queue.map(brief),
      current: this.current && brief(this.current),
      recent: this.recent.map(brief),
      paused: this.paused,
      muted: this.muted,
      waiting: !this.paused && !this.current && this.queue.length > 0 && this.#needsPage(this.queue[0]),
      overlayOpen: this.#overlayOpen(),
      log: this.log,
      styles: Object.entries(STYLES).map(([id, { label }]) => ({ id, label })),
      maxVoices: MAX_VOICES,
      overlayUrl: `http://127.0.0.1:${this.port}/overlay`,
      overlayFile: this.overlayFile,
    };
  }

  #overlayOpen() {
    return [...this.clients.values()].some((client) => client.role === 'overlay');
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

  // ---------------------------------------------------------------- cheers

  handleChat(message) {
    const { cheers, filters, voices } = this.config.values;
    if (!message.bits || message.fromOtherChannel || filters.blockedUsers.includes(message.login)) return;

    const text = prepareMessage(message.text, {
      bits: message.bits,
      emotes: message.emotes,
      stripEmotes: filters.stripEmotes,
      maxLength: cheers.maxLength,
      allowTags: filters.allowTags,
      voices: cheers.keyWords ? voices : null,
    });
    if (!text && !cheers.showEmpty) return; // bits without a message

    const cheer = {
      id: randomUUID(),
      messageId: message.id,
      login: message.login,
      name: message.name,
      bits: message.bits,
      text, // still has its [key words], which are looked up when it's read
      note: '',
    };
    if ([message.text, stripTags(text), message.name].some((words) => containsBlockedWord(words, filters.blockedWords))) cheer.note = 'Not read: blocked word';
    else if (message.bits < cheers.minBits) cheer.note = `Not read: under ${cheers.minBits.toLocaleString('en-US')} bits`;
    else if (!cheers.on) cheer.note = 'Not read: TTS was off';

    this.recent.unshift(cheer);
    this.recent.length = Math.min(this.recent.length, MAX_RECENT);
    if (cheer.note) this.publish();
    else this.#enqueue(cheer);
  }

  /** A mod deleted the message or timed out the viewer: stop it, and don't offer to replay it. */
  #forgetCheers(test) {
    this.recent = this.recent.filter((cheer) => !test(cheer));
    this.#dropWhere(test);
  }

  // ---------------------------------------------------------------- queue

  #enqueue(cheer) {
    this.queue.push({ ...cheer, id: randomUUID(), note: '', job: null });
    if (this.current) this.#prepare(this.queue[0]);
    this.publish();
    this.#pump();
  }

  #dropWhere(test) {
    for (const item of this.queue) if (test(item)) this.#forgetSound(item);
    this.queue = this.queue.filter((item) => !test(item));
    if (this.current && test(this.current)) this.#cutOff();
    this.publish();
  }

  /** Stops whatever is being said right now. */
  #cutOff() {
    const item = this.current;
    if (!item) return;
    if (item.job?.parts.some((part) => part.speakerBot)) this.speakerbot.stop();
    this.#finish(item, true);
  }

  /** Only one page makes the sound, otherwise OBS and the dashboard would talk over each other. */
  #findPlayer() {
    const { output } = this.config.values.audio;
    const latest = (role) => [...this.clients].filter(([, client]) => client.role === role && client.ready).at(-1)?.[0] ?? null;
    return output === 'auto' ? (latest('overlay') ?? latest('dashboard')) : latest(output);
  }

  #needsPage(item) {
    const parts = item.job?.parts ?? this.#split(item);
    return parts.some(({ voice }) => !(voice.voice.provider === 'speakerbot' && this.speakerbot.connected)) && !this.#findPlayer();
  }

  #pump() {
    if (this.paused || this.current || !this.queue.length || this.stopped) return;
    if (this.#needsPage(this.queue[0])) return this.publish();
    this.current = this.queue.shift();
    this.publish();
    this.#speak(this.current);
  }

  /** The voice for everything outside a [key word]. */
  #mainVoice(item) {
    const { cheers, voices } = this.config.values;
    const wanted = item.voiceId || cheers.voiceId || (item.randomId ??= voices[Math.floor(Math.random() * voices.length)].id);
    return voices.find((voice) => voice.id === wanted) ?? voices[0];
  }

  /** What to say, cut into the parts said by different voices. `from` is how far into the message each one starts, 0 to 1. */
  #split(item) {
    const { cheers, filters, voices } = this.config.values;
    const mainVoice = this.#mainVoice(item);
    const useKeyWords = cheers.keyWords && !item.say;
    const message = splitAtKeyWords(item.text, useKeyWords ? voices : null).map((part, index) => ({
      text: (index ? ' ' : '') + (filters.allowTags ? part.text : stripTags(part.text)),
      style: part.style,
      voice: part.voice && item.bits >= part.voice.minBits ? part.voice : mainVoice,
      length: stripTags(part.text).length + 1,
      fromViewer: true,
    }));
    const total = message.reduce((sum, part) => sum + part.length, 0);
    let at = 0;
    for (const part of message) {
      part.from = at / total;
      at += part.length;
    }
    // Anything the streamer added around {message} is said by the main voice.
    const template = item.say ? '{message}' : cheers.spoken;
    const around = fillTemplate(template, { name: item.name, bits: item.bits, message: '\0' }).split('\0');
    const said = around.flatMap((text, index) => [{ text, style: '', voice: mainVoice, from: index ? 1 : 0 }, ...(index < around.length - 1 ? message : [])]);

    const parts = [];
    for (const { voice, style, text, from, fromViewer = false } of said) {
      if (!text.trim()) continue;
      const last = parts.at(-1);
      if (last?.voice === voice && last.style === style) {
        last.text += text;
        last.fromViewer ||= fromViewer;
      } else {
        parts.push({ voice, style, text, from, fromViewer });
      }
    }
    const worthSaying = parts.filter(({ text, fromViewer }) => (fromViewer ? isSpeakable(text) : /[\p{L}\p{N}]/u.test(text)));
    return worthSaying.length ? worthSaying : [{ voice: mainVoice, style: '', text: '', from: 0 }];
  }

  /** Starts making the sound. The next message in line is made early so there's no long gap. */
  #prepare(item) {
    if (item.job) return item.job;
    const { elevenlabs } = this.config.values;
    const job = { over: false, elevenLabsDown: null, parts: this.#split(item) };
    item.job = job;
    let before = null;
    for (const part of job.parts) {
      const actsOutTags = part.voice.voice.provider === 'elevenlabs' && supportsTags(elevenlabs.model);
      const spoken = actsOutTags ? part.text.trim() : stripTags(part.text);
      Object.assign(part, { spoken, style: part.style || resolveStyle(part.voice.style) || '', audio: null, speakerBot: false, problem: '', speed: 1, pitch: 1 });
      // One at a time, because ElevenLabs limits how many can be made at once.
      part.ready = before ? before.then(() => job.over || this.#makeSound(part, job)) : this.#makeSound(part, job);
      before = part.ready;
    }
    return job;
  }

  /** Stops making a message that won't be read, so it doesn't use up credits. */
  #forgetSound(item) {
    if (item.job) item.job.over = true;
    item.job = null;
  }

  async #makeSound(part, job) {
    const { voice, speed, pitch } = part.voice;
    const plain = stripTags(part.spoken);
    if (!plain) return; // nothing to say, so it's only shown
    try {
      if (voice.provider === 'speakerbot') {
        if (!this.speakerbot.connected) throw new Error("Speaker.bot isn't connected.");
        part.speakerBot = true;
        return;
      }
      if (voice.provider === 'elevenlabs') {
        const { apiKey, model } = this.config.values.elevenlabs;
        if (!apiKey) throw new Error('Add your ElevenLabs API key in Setup to use that voice.');
        if (job.elevenLabsDown) throw job.elevenLabsDown;
        part.audio = await this.eleven.speak({ apiKey, voiceId: voice.id, text: part.spoken, style: part.style, model });
        Object.assign(part, { speed, pitch }); // the page does these, since not every model can
        this.#refreshCreditsSoon();
        return;
      }
    } catch (error) {
      part.problem = error.message;
      // Not just this voice, so don't make viewers wait for the other parts to fail too.
      if (['network', 'credits', 'key', 'busy'].includes(error.code)) job.elevenLabsDown = error;
    }
    try {
      const mood = STYLES[part.style];
      const voiceId = voice.provider === 'windows' ? voice.id : '';
      part.audio = await this.windows.speak({ voiceId, text: plain, rate: speed * (mood?.rate ?? 1), pitch: pitch * (mood?.pitch ?? 1) });
      if (part.problem) part.problem += ' Used a Windows voice instead.';
    } catch (error) {
      part.problem = `${part.problem} ${error.message} Showed the message without reading it.`.trim();
    }
  }

  /** Something about the voices changed, so anything made early for the queue is out of date. */
  #remakeQueue() {
    for (const item of this.queue) this.#forgetSound(item);
    if (this.current && this.queue.length) this.#prepare(this.queue[0]);
  }

  async #speak(item) {
    const job = this.#prepare(item);
    const [first] = job.parts;
    await this.#soundOf(first, job);
    if (this.current !== item) return;
    item.playerId = this.#findPlayer();
    if (first.audio && !item.playerId) {
      // The page closed while the voice was being made: put it back and wait.
      this.current = null;
      this.queue.unshift(item);
      return this.publish();
    }
    if (this.queue.length) this.#prepare(this.queue[0]);
    this.#sayPart(item, 0);
  }

  async #soundOf(part, job) {
    await part.ready;
    if (!part.speakerBot || this.speakerbot.connected) return;
    part.speakerBot = false; // Speaker.bot closed since this was prepared
    await this.#makeSound(part, job);
  }

  /** The first part also shows the message. The others only change the voice and its picture. */
  #sayPart(item, index) {
    const { parts } = item.job;
    const part = parts[index];
    if (part.problem) this.#note(part.problem, 'error');

    const { look } = this.config.values;
    const soundMs = index ? 0 : { none: 0, ding: DING_MS, custom: look.soundFile ? look.soundMs : 0 }[look.sound];
    const talkMs = estimateSpeechMs(part.spoken);
    item.part = index;
    if (part.audio) item.playerId ??= this.#findPlayer();
    for (const [id, client] of this.clients) {
      client.send(index ? 'part' : 'speak', {
        id: item.id,
        part: index,
        name: item.name,
        bits: item.bits,
        title: item.title ?? null,
        text: stripTags(item.text),
        image: part.voice.image,
        play: id === item.playerId,
        audioUrl: part.audio ? `/audio/${item.id}/${index}` : '',
        speed: part.speed,
        pitch: part.pitch,
        effect: part.voice.effect,
        volume: part.voice.volume,
        soundMs,
        talkMs,
        talking: part.speakerBot,
        from: part.from,
        to: parts[index + 1]?.from ?? 1,
        last: index === parts.length - 1,
      });
    }
    if (part.audio && item.playerId) {
      item.timer = setTimeout(() => {
        this.#note("A message didn't start playing, so it was skipped.", 'error');
        this.#finish(item);
      }, START_TIMEOUT_MS);
      return;
    }
    // Nothing reports back when Speaker.bot is done, so go by the length of the message.
    item.timer = setTimeout(() => {
      if (part.speakerBot && !this.muted && this.speakerbot.connected) this.speakerbot.speak(part.voice.voice.id, part.spoken);
      item.timer = setTimeout(() => this.#partDone(item, index), talkMs);
    }, soundMs);
  }

  async #partDone(item, index) {
    if (this.current !== item || item.part !== index) return;
    clearTimeout(item.timer);
    item.part = -1; // between parts
    const next = item.job.parts[index + 1];
    if (!next) return this.#finish(item);
    await this.#soundOf(next, item.job);
    if (this.current === item) this.#sayPart(item, index + 1);
  }

  /** path: "<message id>/<part>" */
  audioFor(path) {
    const [id, index] = path.split('/');
    return this.current?.id === id ? this.current.job?.parts[Number(index)]?.audio : null;
  }

  /** Reports from the page that is playing the sound. */
  playback(clientId, { id, part = 0, event, durationMs, error }) {
    const item = this.current;
    if (!item || item.id !== id || item.playerId !== clientId || item.part !== part || !item.job.parts[part].audio) return;
    if (event === 'started') {
      clearTimeout(item.timer);
      const expected = Number.isFinite(durationMs) ? Math.min(durationMs, 600_000) + 3000 : 60_000;
      item.timer = setTimeout(() => this.#partDone(item, part), expected);
    } else if (event === 'finished') {
      if (error) this.#note(`Couldn't play that message: ${String(error).slice(0, 120)}`, 'error');
      this.#partDone(item, part);
    }
  }

  #finish(item, cut = false) {
    if (this.current !== item) return;
    clearTimeout(item.timer);
    if (item.job) item.job.over = true;
    this.current = null;
    this.#broadcast('end', { id: item.id, cut });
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
      if (assign) this.#assignFirstVoice('elevenlabs', status.voices);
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
    if (this.stopped) return;
    this.creditsTimer = setTimeout(async () => {
      try {
        const credits = await this.eleven.credits(this.config.values.elevenlabs.apiKey);
        this.#setStatus('elevenlabs', { credits });
      } catch {
        /* the credit count is only a nicety */
      }
    }, 5000);
  }

  /** First-time setup: swap the untouched Windows voice for one of the new ones. */
  #assignFirstVoice(provider, found) {
    const untouched = this.config.values.voices.find((v) => hasStarterName(v) && v.voice.provider === 'windows' && v.voice.id === '');
    if (!found.length || !untouched) return;
    this.#giveVoice(untouched, provider, found[0]);
    this.config.save();
    this.#remakeQueue();
    this.publish();
  }

  #giveVoice(voice, provider, { id, name }) {
    voice.voice = { provider, id };
    // "Rachel - calm narrator" -> "Rachel", with the key word [rachel].
    const label = cleanVoiceName(name.split(/ [-–—|(]/)[0]);
    if (label && hasStarterName(voice) && !this.#nameTaken(label, voice)) this.#rename(voice, label);
  }

  /** The key word follows the name until the streamer picks their own. */
  #rename(voice, name) {
    const [before, after] = [voice.name, name].map(cleanPhrase);
    voice.name = name;
    if (voice.phrases.length === 1 && voice.phrases[0] === before && after && !this.#phraseOwner(after, voice)) voice.phrases = [after];
  }

  #nameTaken(name, except) {
    return this.config.values.voices.some((voice) => voice !== except && voice.name.toLowerCase() === name.toLowerCase());
  }

  #phraseOwner(phrase, except) {
    return this.config.values.voices.find((voice) => voice !== except && voice.phrases.includes(phrase));
  }

  // ---------------------------------------------------------------- OBS

  async #obsConnected() {
    await this.#lookAtObs().catch((error) => this.#note(error.message, 'error'));
    // An overlay that opened before the bot did may be stuck on an error page.
    clearTimeout(this.obsTimer);
    this.obsTimer = setTimeout(() => {
      if (!this.#overlayOpen()) this.obs.refresh().catch(() => {});
    }, 5000);
  }

  async #lookAtObs() {
    this.#setStatus('obs', await this.obs.look());
  }

  // ---------------------------------------------------------------- dashboard buttons

  #voice(id) {
    const voice = this.config.values.voices.find((v) => v.id === id);
    if (!voice) throw new UserError("That voice doesn't exist any more.");
    return voice;
  }

  actions = {
    updateVoice: ({ voiceId, patch: changes }) => {
      const patch = changes ?? {};
      const voice = this.#voice(voiceId);
      const { image, name, ...allowed } = patch; // images only change through an upload or removeFile
      if (name !== undefined) {
        const label = cleanVoiceName(name);
        if (!label) throw new UserError('Type a name for this voice.');
        if (this.#nameTaken(label, voice)) throw new UserError(`Another voice is already called ${label}.`);
        this.#rename(voice, label);
      }
      for (const phrase of cleanPhrases(allowed.phrases) ?? []) {
        const owner = this.#phraseOwner(phrase, voice);
        if (owner) throw new UserError(`[${phrase}] already switches to ${owner.name}. Each key word can only have one voice.`);
      }
      this.config.updateVoice(voice, allowed);
      if (['name', 'voice', 'phrases', 'minBits', 'style', 'speed', 'pitch'].some((key) => key in patch)) this.#remakeQueue();
      this.publish();
    },
    addVoice: () => {
      const { voices } = this.config.values;
      if (voices.length >= MAX_VOICES) throw new UserError(`You can have up to ${MAX_VOICES} voices.`);
      let id = 1;
      while (voices.some((voice) => voice.id === id)) id++;
      const voice = newVoice(id);
      while (this.#nameTaken(voice.name, voice)) voice.name += '2';
      voice.phrases = voice.phrases.filter((phrase) => !this.#phraseOwner(phrase, voice));
      // Offer a voice nobody is using yet, when there is one.
      const inUse = new Set(voices.map((v) => v.voice.id));
      const pick = (provider, list) => {
        const found = list.find((v) => !inUse.has(v.id));
        if (found) this.#giveVoice(voice, provider, found);
        return found;
      };
      pick('elevenlabs', this.status.elevenlabs.voices) ||
        pick('speakerbot', this.config.values.speakerbot.aliases.map((name) => ({ id: name, name }))) ||
        pick('windows', this.windows.voices.slice(1)); // the first is the default, which '' already means
      voices.push(voice);
      this.config.save();
      this.publish();
    },
    removeVoice: ({ voiceId }) => {
      const { voices, cheers } = this.config.values;
      const voice = this.#voice(voiceId);
      if (voices.length <= 1) throw new UserError('You need at least one voice.');
      voices.splice(voices.indexOf(voice), 1);
      if (cheers.voiceId === voiceId) cheers.voiceId = voices[0].id;
      this.#deleteFile(voice.image);
      this.config.save();
      this.#remakeQueue();
      this.publish();
    },
    testVoice: ({ voiceId }) => {
      const { id, name } = this.#voice(voiceId);
      const say = 'Thanks for the bits! This is my voice.';
      this.#enqueue({ messageId: '', login: '', name, title: name, bits: 0, text: say, say, voiceId: id });
    },
    testCheer: ({ name, bits, text }) => {
      const login = normalizeChannel(name);
      if (!login) throw new UserError('Enter a Twitch-style username, like test_viewer.');
      const amount = Math.floor(Number(bits));
      if (!(amount >= 1 && amount <= 1_000_000)) throw new UserError('Enter how many bits to cheer, 1 or more.');
      this.handleChat({
        id: randomUUID(), login, name: String(name).trim().replace(/^@/, ''), text: `Cheer${amount} ${String(text ?? '').slice(0, 500)}`, emotes: '', bits: amount, fromOtherChannel: false,
      });
    },
    replay: ({ id }) => {
      const cheer = this.recent.find((c) => c.id === id);
      if (!cheer) throw new UserError('That cheer is no longer available.');
      cheer.note = '';
      this.#enqueue(cheer);
    },
    editCheer: ({ id, text }) => {
      const item = this.queue.find((i) => i.id === id);
      if (!item) throw new UserError("That cheer isn't waiting any more.");
      if (typeof text !== 'string' || !text.trim()) throw new UserError('Type a message, or remove the cheer instead.');
      item.text = text.trim().slice(0, 500);
      this.#forgetSound(item);
      if (this.current && this.queue[0] === item) this.#prepare(item);
      this.publish();
    },
    removeCheer: ({ id }) => this.#dropWhere((item) => item.id === id),
    skip: () => this.#cutOff(),
    clearQueue: () => this.#dropWhere(() => true),
    setPaused: ({ paused }) => {
      this.paused = Boolean(paused);
      this.publish();
      this.#pump();
    },
    setMuted: ({ muted }) => {
      this.muted = Boolean(muted);
      if (this.muted && this.current?.job?.parts.some((part) => part.speakerBot)) this.speakerbot.stop();
      this.publish();
    },
    updateSettings: ({ patch }) => this.#updateSettings(patch),
    resetLook: () => {
      this.config.resetLook();
      this.publish();
    },
    refreshVoices: () => this.refreshElevenLabs(),
    removeFile: ({ from, voiceId }) => {
      const { look } = this.config.values;
      if (from === 'voice') {
        const voice = this.#voice(voiceId);
        this.#deleteFile(voice.image);
        this.config.updateVoice(voice, { image: '' });
      } else if (from === 'image') {
        this.#deleteFile(look.image);
        this.config.update({ look: { image: '' } });
      } else if (from === 'sound') {
        this.#deleteFile(look.soundFile);
        this.config.update({ look: { soundFile: '', soundMs: 0, sound: 'none' } });
      }
      this.publish();
    },
    connectObs: ({ password, url }) => {
      const rejected = this.config.update({ obs: { enabled: true, ...(typeof password === 'string' && password && { password }), ...(url && { url }) } });
      if (rejected.length) throw new UserError('The OBS address should start with ws://');
      this.obs.connect(this.config.values.obs);
    },
    disconnectObs: () => {
      this.config.update({ obs: { enabled: false, password: '' } });
      this.obs.disconnect();
    },
    addToObs: async ({ scene }) => {
      try {
        await this.obs.install({ scene, url: `http://127.0.0.1:${this.port}/overlay`, file: this.overlayFile });
        await this.#lookAtObs();
      } catch (error) {
        throw new UserError(error.message);
      }
    },
    showOverlayFile: () => {
      if (process.platform !== 'win32' || !this.overlayFile) throw new UserError('Open the bot folder and look for obs-overlay.html.');
      // Explorer wants this exact form, so Node must not add quotes of its own.
      spawn('explorer.exe', [`/select,"${this.overlayFile}"`], { windowsVerbatimArguments: true, stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    },
  };

  #updateSettings(patch) {
    if (typeof patch?.channel === 'string' && patch.channel.trim() && !normalizeChannel(patch.channel)) {
      throw new UserError("That doesn't look like a Twitch channel name.");
    }
    if (patch?.speakerbot?.url !== undefined && !/^wss?:\/\/\S+$/i.test(patch.speakerbot.url)) {
      throw new UserError('The Speaker.bot address should start with ws://');
    }
    if (patch?.cheers?.spoken !== undefined && !String(patch.cheers.spoken).includes('{message}')) {
      throw new UserError('Keep {message} in there, or the cheer itself would never be read.');
    }
    const { obs, look, ...allowed } = patch ?? {};
    if (look) {
      const { image, soundFile, soundMs, ...rest } = look; // these only change through uploads
      allowed.look = rest;
    }
    const before = structuredClone(this.config.values);
    const rejected = this.config.update(allowed);
    const after = this.config.values;
    const changed = (pick) => JSON.stringify(pick(before)) !== JSON.stringify(pick(after));

    if (after.channel !== before.channel || (patch?.channel && this.status.twitch.state === 'error')) {
      this.recent = [];
      this.twitch.connect(after.channel);
    }
    if (after.elevenlabs.apiKey !== before.elevenlabs.apiKey) this.refreshElevenLabs({ assign: true });
    if (changed((c) => [c.elevenlabs, c.cheers.voiceId, c.cheers.spoken, c.cheers.keyWords])) this.#remakeQueue();
    if (changed((c) => c.speakerbot)) {
      if (after.speakerbot.url !== before.speakerbot.url || !after.speakerbot.aliases.length || !before.speakerbot.aliases.length) {
        this.#connectSpeakerBot();
      }
      if (!before.speakerbot.aliases.length) this.#assignFirstVoice('speakerbot', after.speakerbot.aliases.map((name) => ({ id: name, name })));
    }
    this.publish();
    this.#pump();
    if (rejected.length) throw new UserError(`Some settings weren't saved because they aren't valid: ${rejected.join(', ')}`);
  }

  // ---------------------------------------------------------------- uploads

  /** to: 'image' (the alert's picture), 'voice' (one voice's picture) or 'sound' (the alert sound) */
  saveFile({ to, voiceId, ms }, data) {
    const kind = to === 'sound' ? 'sound' : 'image';
    const type = Object.entries(FILE_TYPES[kind]).find(([, matches]) => matches(data))?.[0];
    if (!type) throw new UserError(kind === 'sound' ? 'Use an MP3, WAV or OGG sound.' : 'Use a PNG, GIF, WebP or JPG image.');
    const voice = to === 'voice' ? this.#voice(voiceId) : null;
    const { look } = this.config.values;
    const old = voice ? voice.image : kind === 'sound' ? look.soundFile : look.image;
    const name = `${to}${voice?.id ?? ''}-${Date.now()}.${type}`;
    writeFileSync(join(this.fileDir, name), data);
    this.#deleteFile(old);
    if (voice) this.config.updateVoice(voice, { image: name });
    else if (kind === 'sound') this.config.update({ look: { sound: 'custom', soundFile: name, soundMs: Number.isFinite(ms) ? ms : 0 } });
    else this.config.update({ look: { image: name } });
    this.publish();
  }

  #deleteFile(name) {
    if (name) rmSync(join(this.fileDir, name), { force: true });
  }
}
