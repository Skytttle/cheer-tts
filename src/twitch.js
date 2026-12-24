// Reads a Twitch channel's public chat. Uses Twitch's anonymous read-only login,
// so there is no account, token or developer app to set up.

import { EventEmitter } from 'node:events';

const DEFAULT_URL = 'wss://irc-ws.chat.twitch.tv:443';
const JOIN_TIMEOUT_MS = 10_000;
const SILENCE_LIMIT_MS = 7 * 60_000; // Twitch pings about every 5 minutes
const TAG_ESCAPES = { '\\:': ';', '\\s': ' ', '\\\\': '\\', '\\r': '\r', '\\n': '\n' };

/** Accepts "Name", "@name", "#name" or a full twitch.tv link. Returns '' if it isn't a channel name. */
export function normalizeChannel(input) {
  const name = String(input ?? '')
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\//i, '')
    .replace(/^[@#]/, '')
    .split(/[/?#]/)[0]
    .toLowerCase();
  return /^[a-z0-9_]{2,25}$/.test(name) ? name : '';
}

export function parseIrcLine(line) {
  let rest = line;
  const tags = {};
  if (rest.startsWith('@')) {
    const space = rest.indexOf(' ');
    for (const pair of rest.slice(1, space).split(';')) {
      const eq = pair.indexOf('=');
      const key = eq < 0 ? pair : pair.slice(0, eq);
      tags[key] = eq < 0 ? '' : pair.slice(eq + 1).replace(/\\[:s\\rn]/g, (m) => TAG_ESCAPES[m]);
    }
    rest = rest.slice(space + 1);
  }
  let prefix = '';
  if (rest.startsWith(':')) {
    const space = rest.indexOf(' ');
    prefix = rest.slice(1, space);
    rest = rest.slice(space + 1);
  }
  const trailingAt = rest.indexOf(' :');
  const params = (trailingAt < 0 ? rest : rest.slice(0, trailingAt)).split(' ').filter(Boolean);
  if (trailingAt >= 0) params.push(rest.slice(trailingAt + 2));
  return { tags, prefix, command: params.shift() ?? '', params };
}

export function toChatMessage({ tags, prefix, params }) {
  let text = params[1] ?? '';
  const action = text.match(/^\u0001ACTION ([\s\S]*?)\u0001?$/);
  if (action) text = action[1];
  let emotes = tags.emotes ?? '';
  const mention = tags['reply-parent-msg-id'] && text.match(/^@\S+\s+/);
  if (mention) {
    // Replies start with "@name "; drop it and move the emote positions to match.
    const shift = Array.from(mention[0]).length;
    text = text.slice(mention[0].length);
    emotes = emotes.replace(/(\d+)-(\d+)/g, (_, a, b) => `${a - shift}-${b - shift}`);
  }
  const login = prefix.split('!')[0].toLowerCase();
  const badges = (tags.badges ?? '').split(',').map((b) => b.split('/')[0]);
  const broadcaster = badges.includes('broadcaster');
  const mod = broadcaster || tags.mod === '1' || badges.includes('moderator') || badges.includes('lead_moderator');
  return {
    id: tags.id ?? '',
    login,
    name: tags['display-name']?.trim() || login,
    text,
    emotes,
    mod,
    vip: mod || badges.includes('vip'),
    sub: tags.subscriber === '1' || badges.includes('founder'),
  };
}

/**
 * Events: status({state, error}), message(chatMessage), userCleared(login), chatCleared(), messageDeleted(id)
 */
export class TwitchChat extends EventEmitter {
  #url;
  #joinTimeout;
  #socket = null;
  #channel = '';
  #retries = 0;
  #retryTimer = null;
  #joinTimer = null;
  #silenceTimer = null;

  constructor({ url = DEFAULT_URL, joinTimeout = JOIN_TIMEOUT_MS } = {}) {
    super();
    this.#url = url;
    this.#joinTimeout = joinTimeout;
  }

  connect(channel) {
    this.disconnect();
    this.#channel = channel;
    this.#retries = 0;
    if (channel) this.#open();
  }

  disconnect() {
    clearTimeout(this.#retryTimer);
    this.#channel = '';
    this.#drop();
    this.emit('status', { state: 'off', error: '' });
  }

  #drop() {
    clearTimeout(this.#joinTimer);
    clearTimeout(this.#silenceTimer);
    const socket = this.#socket;
    this.#socket = null; // handlers ignore events from any socket that isn't current
    try {
      socket?.close();
    } catch {
      /* already closed */
    }
  }

  #open() {
    this.emit('status', { state: 'connecting', error: '' });
    const socket = new WebSocket(this.#url);
    this.#socket = socket;
    const current = () => this.#socket === socket;

    socket.addEventListener('open', () => {
      if (!current()) return;
      socket.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
      socket.send(`NICK justinfan${10_000 + Math.floor(Math.random() * 80_000)}`);
      socket.send(`JOIN #${this.#channel}`);
      // Twitch silently ignores a JOIN for a channel that doesn't exist.
      this.#joinTimer = setTimeout(() => {
        if (!current()) return;
        this.#drop();
        this.emit('status', {
          state: 'error',
          error: `Couldn't find a Twitch channel called "${this.#channel}". Check the spelling.`,
        });
      }, this.#joinTimeout);
      this.#watchSilence();
    });
    socket.addEventListener('message', (event) => {
      if (!current()) return;
      this.#watchSilence();
      for (const line of String(event.data).split('\r\n')) if (line) this.#handle(line);
    });
    const lost = () => {
      if (current()) this.#reconnect();
    };
    socket.addEventListener('close', lost);
    socket.addEventListener('error', lost);
  }

  #watchSilence() {
    clearTimeout(this.#silenceTimer);
    this.#silenceTimer = setTimeout(() => this.#reconnect(), SILENCE_LIMIT_MS);
  }

  #reconnect() {
    this.#drop();
    const wait = Math.min(30_000, 1000 * 2 ** this.#retries++);
    this.emit('status', { state: 'connecting', error: 'Lost the connection to Twitch. Reconnecting.' });
    clearTimeout(this.#retryTimer);
    this.#retryTimer = setTimeout(() => this.#open(), wait);
  }

  #handle(line) {
    const message = parseIrcLine(line);
    switch (message.command) {
      case 'PING':
        this.#socket?.send(`PONG :${message.params[0] ?? 'tmi.twitch.tv'}`);
        break;
      case 'RECONNECT':
        this.#reconnect();
        break;
      case 'ROOMSTATE':
        clearTimeout(this.#joinTimer);
        this.#retries = 0;
        this.emit('status', { state: 'connected', error: '' });
        break;
      case 'NOTICE':
        if (message.tags['msg-id'] === 'msg_channel_suspended') {
          this.#drop();
          this.emit('status', { state: 'error', error: 'That Twitch channel is suspended or no longer exists.' });
        }
        break;
      case 'PRIVMSG':
        this.emit('message', toChatMessage(message));
        break;
      case 'CLEARCHAT':
        if (message.params[1]) this.emit('userCleared', message.params[1].toLowerCase());
        else this.emit('chatCleared');
        break;
      case 'CLEARMSG':
        this.emit('messageDeleted', message.tags['target-msg-id'] ?? '');
        break;
    }
  }
}
