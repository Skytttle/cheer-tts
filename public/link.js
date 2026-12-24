// Shared by the dashboard and the overlay: talks to the bot, plays voices, and
// tells the puppets how wide to open their mouths.

const FRAME_MS = 20;

export async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new Error("Can't reach the bot. Is the Chat Puppets window still open?");
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? 'Something went wrong.');
}

export const action = (type, details = {}) => post('/api/action', { type, ...details });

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
  const peak = Math.max(...levels, 0.0001);
  return levels.map((level) => Math.min(1, (level / peak) * 1.15));
}

/** Made-up mouth movement for voices whose sound we can't hear (Speaker.bot, free voices). */
function pretendLevel(ms) {
  const syllable = Math.abs(Math.sin(ms / 95)) * (0.55 + 0.45 * Math.sin(ms / 230 + 1));
  const pause = Math.sin(ms / 610) > -0.85 ? 1 : 0.1;
  return Math.max(0, syllable * pause);
}

/**
 * handlers: onState(state), onSpeak(event), onEnd(event), onOnline(boolean), onReady(boolean)
 */
export function connect(role, handlers) {
  const clientId = crypto.randomUUID();
  const context = new AudioContext();
  const volume = context.createGain();
  volume.connect(context.destination);
  const speaking = new Map(); // slot id -> what is being said
  let ready = null;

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

  const report = (id, event, extra = {}) => post('/api/playback', { clientId, id, event, ...extra }).catch(() => {});

  async function playAudio(event, entry) {
    const response = await fetch(event.audioUrl);
    if (!response.ok) throw new Error('the audio was missing');
    const buffer = await context.decodeAudioData(await response.arrayBuffer());
    if (speaking.get(event.slotId) !== entry) return;
    entry.envelope = envelopeOf(buffer);
    entry.startedAt = performance.now();
    if (!event.play) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(volume);
    source.onended = () => report(event.id, 'finished');
    entry.stop = () => {
      source.onended = null;
      source.stop();
    };
    source.start();
    report(event.id, 'started', { durationMs: buffer.duration * 1000 });
  }

  function playBrowserVoice(event, entry) {
    const { id, text, pitch, rate } = event.browserVoice;
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = speechSynthesis.getVoices().find((v) => v.voiceURI === id);
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }
    utterance.pitch = pitch;
    utterance.rate = rate;
    utterance.volume = volume.gain.value;
    let started = false;
    utterance.onstart = () => {
      started = true;
      entry.startedAt = performance.now();
      report(event.id, 'started');
    };
    // Some browsers have no speech engine and "finish" straight away without a sound.
    utterance.onend = () =>
      report(event.id, 'finished', started ? {} : { error: "this browser can't play free voices. Open the dashboard in Chrome or Edge" });
    utterance.onerror = (e) => report(event.id, 'finished', { error: `the free voice failed (${e.error})` });
    entry.utterance = utterance; // keep a reference, or Chrome may drop it mid-sentence
    entry.stop = () => {
      utterance.onend = utterance.onerror = null;
      speechSynthesis.cancel();
    };
    speechSynthesis.cancel();
    speechSynthesis.speak(utterance);
  }

  function end(slotId, id) {
    const entry = speaking.get(slotId);
    if (!entry || (id && entry.id !== id)) return;
    speaking.delete(slotId);
    entry.stop?.();
  }

  const events = new EventSource(`/api/events?role=${role}&client=${clientId}`);
  events.addEventListener('open', () => {
    handlers.onOnline?.(true);
    ready = null; // the bot forgets us when it restarts, so say it again
    reportReady();
  });
  events.addEventListener('error', () => {
    handlers.onOnline?.(false);
    for (const slotId of [...speaking.keys()]) end(slotId);
  });
  events.addEventListener('state', (message) => {
    const state = JSON.parse(message.data);
    volume.gain.value = state.settings.audio.volume;
    handlers.onState?.(state);
  });
  events.addEventListener('speak', (message) => {
    const event = JSON.parse(message.data);
    end(event.slotId);
    const entry = { id: event.id, startedAt: performance.now(), envelope: null, silent: Boolean(event.audioUrl) };
    speaking.set(event.slotId, entry);
    handlers.onSpeak?.(event);
    if (event.audioUrl) {
      playAudio(event, entry).catch((error) => {
        if (event.play) report(event.id, 'finished', { error: error.message });
      });
    } else if (event.play) {
      playBrowserVoice(event, entry);
    }
  });
  events.addEventListener('end', (message) => {
    const event = JSON.parse(message.data);
    end(event.slotId, event.id);
    handlers.onEnd?.(event);
  });

  return {
    level(slotId) {
      const entry = speaking.get(slotId);
      if (!entry) return 0;
      const elapsed = performance.now() - entry.startedAt;
      if (entry.envelope) return entry.envelope[Math.floor(elapsed / FRAME_MS)] ?? 0;
      return entry.silent ? 0 : pretendLevel(elapsed);
    },
  };
}
