// Turns a raw cheer into something safe and pleasant to read aloud.

import { stripTags } from '../public/template.js';

export { stripTags };

// Each style works three ways, depending on what the voice can do:
//   tag      - acted out by ElevenLabs v3/v4 models, e.g. "[whispering] hello"
//   settings - approximated on older ElevenLabs models by changing the voice sliders
//   pitch/rate - approximated on Windows voices
export const STYLES = {
  angry: { label: 'Angry', tag: 'angry', settings: { stability: 0.25, style: 0.7, speed: 1.1 }, pitch: 0.7, rate: 1.15 },
  cheerful: { label: 'Cheerful', tag: 'cheerful', settings: { stability: 0.35, style: 0.5, speed: 1.05 }, pitch: 1.3, rate: 1.1 },
  crying: { label: 'Crying', tag: 'crying', settings: { stability: 0.2, style: 0.6, speed: 0.85 }, pitch: 1.4, rate: 0.8 },
  excited: { label: 'Excited', tag: 'excited', settings: { stability: 0.25, style: 0.7, speed: 1.15 }, pitch: 1.4, rate: 1.3 },
  hopeful: { label: 'Hopeful', tag: 'hopeful', settings: { stability: 0.45, style: 0.35, speed: 1 }, pitch: 1.15, rate: 1 },
  laughing: { label: 'Laughing', tag: 'laughing', settings: { stability: 0.2, style: 0.7, speed: 1.05 }, pitch: 1.35, rate: 1.1 },
  sad: { label: 'Sad', tag: 'sad', settings: { stability: 0.5, style: 0.4, speed: 0.85 }, pitch: 0.75, rate: 0.75 },
  sarcastic: { label: 'Sarcastic', tag: 'sarcastic', settings: { stability: 0.35, style: 0.6, speed: 0.95 }, pitch: 0.9, rate: 0.9 },
  shouting: { label: 'Shouting', tag: 'shouting', settings: { stability: 0.15, style: 0.9, speed: 1.1 }, pitch: 1.1, rate: 1.2 },
  singing: { label: 'Singing', tag: 'sings', settings: { stability: 0.2, style: 0.8, speed: 0.9 }, pitch: 1.5, rate: 0.8 },
  terrified: { label: 'Terrified', tag: 'terrified', settings: { stability: 0.15, style: 0.8, speed: 1.15 }, pitch: 1.7, rate: 1.35 },
  unfriendly: { label: 'Unfriendly', tag: 'annoyed', settings: { stability: 0.5, style: 0.4, speed: 0.95 }, pitch: 0.8, rate: 0.95 },
  whispering: { label: 'Whispering', tag: 'whispering', settings: { stability: 0.6, style: 0.2, speed: 0.85 }, pitch: 0.6, rate: 0.8 },
};

const STYLE_ALIASES = {
  cry: 'crying', happy: 'cheerful', laugh: 'laughing', mad: 'angry', scared: 'terrified',
  shout: 'shouting', sing: 'singing', whisper: 'whispering', yell: 'shouting', yelling: 'shouting',
};

const STYLE_NAMES = Object.keys(STYLES);

const BRACKETS = /(\[[^[\]]*\])/; // splitting by this puts "[...]" at every odd position
const MAX_PARTS = 12; // each one is made separately, so one cheer can't ask for hundreds

/** "shout" -> "shouting", "random" -> any real style, unknown -> null. */
export function resolveStyle(name, random = Math.random) {
  const key = String(name ?? '').trim().toLowerCase();
  if (key === 'random') return STYLE_NAMES[Math.floor(random() * STYLE_NAMES.length)];
  if (Object.hasOwn(STYLES, key)) return key;
  if (Object.hasOwn(STYLE_ALIASES, key)) return STYLE_ALIASES[key];
  return null;
}

const URL_PATTERN =
  /(?:\bhttps?:\/\/|\bwww\.)\S+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|gg|tv|io|co|ly|me|xyz|ru|live|link|be|app|dev|info|shop)\b(?:\/\S*)?/gi;

/** Twitch gives emote positions counted in whole characters, so emoji must count as one. */
export function removeEmotes(text, emotesTag) {
  if (!emotesTag) return text;
  const chars = Array.from(text);
  for (const entry of emotesTag.split('/')) {
    const ranges = entry.split(':')[1];
    if (!ranges) continue;
    for (const range of ranges.split(',')) {
      const [start, end] = range.split('-').map(Number);
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
      for (let i = start; i <= end && i < chars.length; i++) chars[i] = '';
    }
  }
  return chars.join('');
}

/** Cuts at a word. [Key words] don't count towards the length and are never cut in half. */
function shorten(text, maxLength) {
  let left = maxLength;
  let kept = '';
  for (const [index, piece] of text.split(BRACKETS).entries()) {
    const chars = Array.from(piece);
    if (index % 2 || chars.length <= left) {
      kept += piece;
      if (!(index % 2)) left -= chars.length;
      continue;
    }
    const cut = chars.slice(0, left).join('');
    const lastSpace = cut.lastIndexOf(' ');
    return (kept + (lastSpace > left * 0.6 || kept ? cut.slice(0, Math.max(0, lastSpace)) : cut)).trim();
  }
  return kept.trim();
}

// Twitch's standard cheermotes. Channels can add their own, which are worked out from the bits total.
const CHEERMOTES = new Set(
  ('cheer cheerwhal biblethump corgo uni showlove party seemsgood pride kappa frankerz heyguys dansgame elegiggle trihard ' +
    'kreygasm 4head swiftrage notlikethis failfish vohiyo pjsalt mrdestructoid bday ripcheer shamrock doodlecheer bitboss ' +
    'streamlabs muxy holidaycheer goal anon charity').split(' '),
);

/** "Cheer100 hello" -> "hello". The amounts always add up to the bits Twitch says were cheered. */
export function removeCheermotes(text, bits) {
  const parts = text.split(/(\s+)/);
  const found = [];
  parts.forEach((part, index) => {
    const match = part.match(/^([a-z0-9]*[a-z])([1-9]\d{0,6})$/i);
    if (match) found.push({ index, amount: Number(match[2]), known: CHEERMOTES.has(match[1].toLowerCase()) });
  });
  // Known names first, then the biggest amounts, so "mp3" or "ps5" in the message is left alone.
  found.sort((a, b) => b.known - a.known || b.amount - a.amount);
  let left = bits;
  for (const { index, amount } of found) {
    if (amount > left) continue;
    left -= amount;
    parts[index] = '';
  }
  return parts.join('');
}

/** How a key word is stored and compared, so "[Evil  King]" matches "evil king". */
export const cleanPhrase = (text) =>
  Array.from(String(text ?? '').normalize('NFKC').toLowerCase().replace(/[[\],\s]+/g, ' ').trim()).slice(0, 40).join('').trim();

/** What "[...]" switches to: one of the streamer's voices, a style, or null for neither. */
function readKeyWord(inside, voices) {
  const phrase = cleanPhrase(inside);
  const voice = phrase && voices.find((v) => v.phrases.includes(phrase));
  if (voice) return { voice };
  const style = resolveStyle(phrase);
  return style && { style };
}

/**
 * Cuts "one [goblin] two [king] three" into parts. Each key word changes the text after it, up to the
 * next one. A style ("[whisper]") keeps the voice, and a new voice goes back to its own style.
 * @param voices as in prepareMessage
 * @returns {{ voice: object|null, style: string, text: string }[]} voice is null until one is chosen.
 */
export function splitAtKeyWords(text, voices) {
  const parts = [{ voice: null, style: '', text: '' }];
  for (const [index, piece] of text.split(BRACKETS).entries()) {
    let part = parts.at(-1);
    const found = voices && index % 2 ? readKeyWord(piece.slice(1, -1), voices) : null;
    if (!found) {
      part.text += piece;
      continue;
    }
    // Key words right next to each other work together, like "[goblin] [whisper] hi".
    if (stripTags(part.text)) {
      if (parts.length >= MAX_PARTS) continue;
      parts.push((part = { voice: part.voice, style: found.voice ? '' : part.style, text: '' }));
    }
    Object.assign(part, found);
  }
  return parts.map((part) => ({ ...part, text: part.text.replace(/\s+/g, ' ').trim() }));
}

/** False for things like "..." that a voice can't say. */
export const isSpeakable = (text) => /[\p{L}\p{N}\p{Extended_Pictographic}?!]/u.test(stripTags(text));

/**
 * @param voices the voices whose key words viewers may use, or null if they may not use any
 * @returns {string} '' when there's nothing to say. [Key words] stay in, and so do [sound tags] with allowTags.
 */
export function prepareMessage(raw, { bits = 0, emotes = '', stripEmotes = true, maxLength = 300, allowTags = false, voices = null } = {}) {
  const cleaned = removeCheermotes(stripEmotes ? removeEmotes(raw, emotes) : raw, bits)
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/gu, (c) => (c === '\u200d' ? c : ' '))
    .replace(/\s+/g, ' ');
  const keep = (inside) => (voices && readKeyWord(inside, voices)) || (allowTags && /^[a-z][a-z ,'-]{0,38}$/i.test(inside));
  const text = cleaned
    .split(BRACKETS)
    .map((piece, index) => {
      if (index % 2) return keep(piece.slice(1, -1)) ? piece : ' ';
      return piece
        .replace(URL_PATTERN, ' ')
        .replace(/[<>{}[\]]/g, ' ')
        .replace(/(.)\1{4,}/gu, '$1$1$1'); // "aaaaaaaaaa" -> "aaa"
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const short = shorten(text, maxLength);
  return isSpeakable(short) ? short : '';
}

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
const fold = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
// Only words that also contain letters, so "455" stays a number. A "!" counts only mid-word.
const unleet = (s) =>
  s.replace(/\S+/g, (word) => (/[a-z]/.test(word) ? word.replace(/[013457@$]|!(?=[a-z])/g, (c) => LEET[c]) : word));
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word match that also catches accents, l33t spelling and streeetched letters. */
export function containsBlockedWord(text, words) {
  const plain = fold(text);
  const versions = [plain, unleet(plain)];
  return words.some((entry) => {
    const word = fold(entry).trim();
    if (!word) return false;
    // Each letter may repeat, but never fewer times than in the word itself.
    const letters = word.replace(/(.)\1*/gu, (run, c) => `(?:${escapeRegExp(c)}){${Array.from(run).length},}`);
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${letters}(?![\\p{L}\\p{N}])`, 'u');
    return versions.some((version) => pattern.test(version));
  });
}

/** Rough speaking time, used when the voice app doesn't tell us how long it will talk. */
export function estimateSpeechMs(text) {
  return Math.max(1200, 500 + Array.from(text).length * 68);
}
