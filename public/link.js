// Shared by the dashboard and the overlay: talks to the bot and plays the sounds.

const FRAME_MS = 20;
const DING_SECONDS = 0.7; // matches DING_MS in src/app.js

export async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new Error("Can't reach the bot. Is the Cheer TTS window still open?");
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? 'Something went wrong.');
}

export const action = (type, details = {}) => post('/api/action', { type, ...details });

// ------------------------------------------------------------------ sound shaping

/** Loudness over time, scaled so the loudest moment is 1. */
function envelopeOf(buffer) {
  const samples = buffer.getChannelData(0);
  const step = Math.max(1, Math.round((buffer.sampleRate * FRAME_MS) / 1000));
  const levels = [];
  for (let start = 0; start < samples.length; start += step) {
    let sum = 0;
    const end = Math.min(start + step, samples.length);
    for (let i = start; i < end; i++) sum += samples[i] * samples[i];
    levels.push(Math.sqrt(sum / (end - start)));
  }
  const peak = levels.reduce((a, b) => Math.max(a, b), 0.0001);
  return levels.map((level) => Math.min(1, (level / peak) * 1.15));
}

/** Made-up movement for Speaker.bot voices, whose sound we can't hear. */
function pretendLevel(ms) {
  const syllable = Math.abs(Math.sin(ms / 95)) * (0.55 + 0.45 * Math.sin(ms / 230 + 1));
  return Math.max(0, syllable * (Math.sin(ms / 610) > -0.85 ? 1 : 0.1));
}

/**
 * Makes speech `factor` times as long without changing its pitch: short overlapping slices are laid
 * out further apart (or closer), each nudged to where it lines up best with the one before.
 */
export function stretch(samples, sampleRate, factor) {
  const hop = Math.round(sampleRate * 0.02);
  const size = hop * 2;
  const search = Math.round(sampleRate * 0.01);
  const source = new Float32Array(samples.length + size + search * 2);
  source.set(samples);
  const fade = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const output = new Float32Array(Math.ceil(samples.length * factor) + size);
  let previous = 0;
  for (let at = 0; at + size <= output.length; at += hop) {
    const ideal = Math.round(at / factor);
    if (ideal >= samples.length) break;
    let best = ideal;
    if (at) {
      const wanted = previous + hop; // where the last slice would have carried on
      let bestScore = -Infinity;
      for (let from = Math.max(0, ideal - search); from <= ideal + search; from += 4) {
        let score = 0;
        for (let i = 0; i < hop; i += 4) score += source[from + i] * source[wanted + i];
        if (score > bestScore) [bestScore, best] = [score, from];
      }
    }
    for (let i = 0; i < size; i++) output[at + i] += source[best + i] * fade[i];
    previous = best;
  }
  return output.subarray(0, Math.ceil(samples.length * factor));
}

function changeLength(context, buffer, factor) {
  if (Math.abs(factor - 1) < 0.01) return buffer;
  const samples = stretch(buffer.getChannelData(0), buffer.sampleRate, factor);
  const changed = context.createBuffer(1, Math.max(1, samples.length), buffer.sampleRate);
  changed.copyToChannel(samples, 0);
  return changed;
}

/** A short two-note bell. */
function makeDing(context) {
  const rate = context.sampleRate;
  const buffer = context.createBuffer(1, Math.round(rate * DING_SECONDS), rate);
  const data = buffer.getChannelData(0);
  for (const [start, frequency] of [[0, 988], [0.11, 1319]]) {
    for (let i = Math.round(start * rate); i < data.length; i++) {
      const t = i / rate - start;
      const ring = Math.sin(2 * Math.PI * frequency * t) + 0.3 * Math.sin(4 * Math.PI * frequency * t);
      data[i] += 0.28 * ring * Math.exp(-7 * t) * Math.min(1, t * 400) * Math.min(1, (data.length - i) / 400);
    }
  }
  return buffer;
}

function makeCave(context) {
  const length = Math.round(context.sampleRate * 2.2);
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3;
  }
  return buffer;
}

/** Connects source -> effect -> target. Returns how long the effect rings on after the voice stops. */
function connectEffect(context, effect, source, target, made) {
  const node = (type, options) => Object.assign(context[`create${type}`](), options);
  const gain = (value) => {
    const g = context.createGain();
    g.gain.value = value;
    made.push(g);
    return g;
  };
  const chain = (...nodes) => nodes.reduce((from, to) => (from.connect(to), to));
  if (effect === 'echo') {
    const delay = context.createDelay(1);
    delay.delayTime.value = 0.27;
    chain(source, target);
    chain(source, delay, gain(0.5), target);
    chain(delay, gain(0.42), delay);
    return 1100;
  }
  if (effect === 'cave') {
    chain(source, gain(0.65), target);
    chain(source, node('Convolver', { buffer: makeCave(context) }), gain(0.8), target);
    return 1500;
  }
  if (effect === 'radio') {
    const filter = (type, frequency) => {
      const f = node('BiquadFilter', { type });
      f.frequency.value = frequency;
      return f;
    };
    const curve = Float32Array.from({ length: 257 }, (_, i) => Math.tanh(((i - 128) / 128) * 6));
    chain(source, filter('highpass', 600), filter('highpass', 600), node('WaveShaper', { curve }), filter('lowpass', 2800), gain(0.55), target);
    return 0;
  }
  if (effect === 'robot') {
    const ring = gain(0);
    const buzz = node('Oscillator', { type: 'sawtooth' });
    buzz.frequency.value = 55;
    buzz.connect(ring.gain);
    buzz.start();
    made.push({ disconnect: () => buzz.stop() });
    chain(source, ring, gain(1.3), target);
    chain(source, gain(0.35), target);
    return 0;
  }
  source.connect(target);
  return 0;
}

// ------------------------------------------------------------------ the connection

/**
 * handlers: onState(state), onSpeak(event), onPart(event), onEnd(event), onOnline(boolean), onReady(boolean)
 */
export function connect(role, handlers) {
  const clientId = crypto.randomUUID();
  const context = new AudioContext();
  const master = context.createGain();
  master.connect(context.destination);
  const custom = { url: '', buffer: null };
  let ding = null;
  let look = null;
  let entry = null; // what is being said
  let ready = null;
  let pageVersion = null;

  function reportReady() {
    const clicked = role === 'overlay' || (navigator.userActivation?.hasBeenActive ?? true);
    const now = context.state === 'running' && clicked;
    if (now !== ready) {
      ready = now;
      handlers.onReady?.(ready);
      post('/api/ready', { clientId, ready }).catch(() => {});
    }
  }
  // Browsers only allow sound after a click. OBS allows it straight away.
  const unlock = () => context.resume().then(reportReady, () => {});
  context.addEventListener('statechange', reportReady);
  for (const type of ['pointerup', 'keydown']) addEventListener(type, unlock);

  const report = ({ id, part }, event, extra = {}) => post('/api/playback', { clientId, id, part, event, ...extra }).catch(() => {});

  async function load(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error('the sound was missing');
    return context.decodeAudioData(await response.arrayBuffer());
  }

  async function alertSound() {
    if (look.sound === 'ding') return (ding ??= makeDing(context));
    if (look.sound !== 'custom' || !look.soundFile) return null;
    const url = `/files/${look.soundFile}`;
    if (custom.url !== url) Object.assign(custom, { url, buffer: await load(url) });
    return custom.buffer;
  }

  /** Plays a buffer and returns what's needed to stop it. */
  function playBuffer(buffer, { at, volume, rate = 1, effect = 'none', seconds }) {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const gain = context.createGain();
    gain.gain.value = volume;
    gain.connect(master);
    const made = [gain];
    const tail = connectEffect(context, effect, source, gain, made);
    source.start(at, 0, seconds);
    return { source, tail, stop: () => { source.onended = null; source.stop(); made.forEach((node) => node.disconnect()); } };
  }

  async function perform(event, mine) {
    const [alert, voice] = await Promise.all([
      event.play && event.soundMs ? alertSound().catch(() => null) : null,
      event.audioUrl ? load(event.audioUrl) : null,
    ]);
    if (entry !== mine) return;
    // First change the length, then play faster or slower to change the pitch and undo the length again.
    const buffer = voice && changeLength(context, voice, event.pitch / event.speed);
    const voiceMs = buffer ? (buffer.duration * 1000) / event.pitch : event.talkMs;
    Object.assign(mine, {
      startedAt: performance.now() + event.soundMs,
      durationMs: voiceMs,
      envelope: buffer && envelopeOf(buffer),
      rate: event.pitch,
    });
    if (!event.play) return;
    const now = context.currentTime + 0.02;
    if (alert) mine.stops.push(playBuffer(alert, { at: now, volume: look.soundVolume, seconds: event.soundMs / 1000 }).stop);
    if (!buffer) return;
    const playing = playBuffer(buffer, { at: now + event.soundMs / 1000, volume: event.volume, rate: event.pitch, effect: event.effect });
    mine.stops.push(playing.stop);
    const tail = event.last ? playing.tail : 0; // the next voice can start while an echo fades
    const finished = () => entry === mine && report(event, 'finished');
    playing.source.onended = () => (tail ? setTimeout(finished, tail) : finished());
    report(event, 'started', { durationMs: event.soundMs + voiceMs + tail });
  }

  function end() {
    entry?.stops.forEach((stop) => stop());
    entry = null;
  }

  const events = new EventSource(`/api/events?role=${role}&client=${clientId}`);
  events.addEventListener('open', () => {
    handlers.onOnline?.(true);
    ready = null; // the bot forgets us when it restarts, so say it again
    reportReady();
  });
  events.addEventListener('error', () => {
    handlers.onOnline?.(false);
    if (entry) handlers.onEnd?.({ id: entry.id, cut: true });
    end();
  });
  events.addEventListener('state', (message) => {
    const state = JSON.parse(message.data);
    pageVersion ??= state.pageVersion;
    if (state.pageVersion !== pageVersion) return location.reload(); // the bot was updated
    look = state.settings.look;
    master.gain.value = state.muted ? 0 : state.settings.audio.volume;
    handlers.onState?.(state);
  });
  /** Says one part of a message. Each [key word] starts another part. */
  function say(event) {
    const mine = entry;
    Object.assign(mine, { talking: event.talking, startedAt: Infinity, durationMs: 1, envelope: null, rate: 1, from: event.from, to: event.to });
    perform(event, mine).catch((error) => {
      if (event.play && event.audioUrl) report(event, 'finished', { error: error.message });
    });
  }
  events.addEventListener('speak', (message) => {
    const event = JSON.parse(message.data);
    end();
    entry = { id: event.id, stops: [] };
    handlers.onSpeak?.(event);
    say(event);
  });
  events.addEventListener('part', (message) => {
    const event = JSON.parse(message.data);
    if (entry?.id !== event.id) return; // this page opened partway through
    handlers.onPart?.(event);
    say(event);
  });
  events.addEventListener('end', (message) => {
    const event = JSON.parse(message.data);
    if (entry?.id === event.id) end();
    handlers.onEnd?.(event);
  });

  return {
    /** How long a sound file is, or an error if it can't be played. */
    measure: async (file) => (await context.decodeAudioData(await file.arrayBuffer())).duration * 1000,
    /** level: how loud the voice is right now, 0 to 1. progress: how much of the message has been said, 0 to 1. */
    now() {
      if (!entry) return { level: 0, progress: 1 };
      const elapsed = performance.now() - entry.startedAt;
      if (!(elapsed >= 0)) return { level: 0, progress: entry.from };
      const progress = entry.from + (entry.to - entry.from) * Math.min(1, elapsed / entry.durationMs);
      if (entry.envelope) return { level: entry.envelope[Math.floor((elapsed * entry.rate) / FRAME_MS)] ?? 0, progress };
      return { level: entry.talking ? pretendLevel(elapsed) : 0, progress };
    },
  };
}
