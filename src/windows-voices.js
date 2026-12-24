// The voices built into Windows. They need no account, so they're the default and the backup
// for when ElevenLabs or Speaker.bot isn't set up or isn't working.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 15_000;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
const decode = (text) => JSON.parse(Buffer.from(text, 'base64').toString('utf8'));

/** Events: status({state, error, voices}) with state 'starting' | 'connected' | 'error' */
export class WindowsVoices extends EventEmitter {
  voices = [];
  fonts = [];
  #process = null;
  #waiting = new Map(); // request id -> { resolve, reject, timer }
  #nextId = 1;
  #crashes = 0;

  get available() {
    return this.voices.length > 0 && this.#process !== null;
  }

  start() {
    if (process.platform !== 'win32') {
      this.emit('status', { state: 'error', error: 'The built-in voices only work on Windows.', voices: [] });
      return;
    }
    this.emit('status', { state: 'starting', error: '', voices: [] });
    const script = join(import.meta.dirname, 'windows-voices.ps1');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#process = child;
    createInterface({ input: child.stdout }).on('line', (line) => this.#receive(line));
    child.stdin.on('error', () => {}); // reported by 'exit'
    const ended = () => {
      if (this.#process !== child) return;
      this.#process = null;
      for (const { reject } of this.#take()) reject(new Error('The Windows voices stopped working.'));
      if (this.#crashes++ < 3) setTimeout(() => this.#process ?? this.start(), 1000).unref();
      else this.emit('status', { state: 'error', error: "Couldn't start the Windows voices.", voices: [] });
    };
    child.on('error', ended);
    child.on('exit', ended);
  }

  stop() {
    const child = this.#process;
    this.#process = null;
    for (const { reject } of this.#take()) reject(new Error('Stopped.'));
    child?.stdin.end(); // the script ends when its input does
  }

  #take() {
    const all = [...this.#waiting.values()];
    this.#waiting.clear();
    all.forEach(({ timer }) => clearTimeout(timer));
    return all;
  }

  #receive(line) {
    const [kind, ...rest] = line.split(' ');
    if (kind === 'A') return this.#settle(Number(rest[0]), ({ resolve }) => resolve(Buffer.from(rest[1], 'base64')));
    if (kind !== 'J') return;
    const message = decode(rest[0]);
    if (message.voices) {
      this.#crashes = 0;
      this.fonts = message.fonts;
      this.voices = message.voices
        .sort((a, b) => b.default - a.default)
        .map((v) => ({ id: `${v.engine}:${v.name}`, name: v.name.replace(/^Microsoft /, ''), language: v.language }));
      const error = this.voices.length ? '' : 'Windows has no voices installed.';
      this.emit('status', { state: error ? 'error' : 'connected', error, voices: this.voices });
    } else {
      this.#settle(message.id, ({ reject }) => reject(new Error(`The Windows voice failed: ${message.error}`)));
    }
  }

  #settle(id, finish) {
    const request = this.#waiting.get(id);
    if (!request) return;
    this.#waiting.delete(id);
    clearTimeout(request.timer);
    finish(request);
  }

  /** @returns {Promise<Buffer>} WAV audio. An empty or unknown voiceId uses the Windows default. */
  speak({ voiceId, text, rate = 1, pitch = 1 }) {
    if (!this.available) return Promise.reject(new Error("The Windows voices aren't available."));
    const known = this.voices.find((v) => v.id === voiceId) ?? this.voices[0];
    const [engine, voice] = [known.id.slice(0, known.id.indexOf(':')), known.id.slice(known.id.indexOf(':') + 1)];
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#settle(id, () => reject(new Error('The Windows voice took too long.'))), TIMEOUT_MS);
      this.#waiting.set(id, { resolve, reject, timer });
      this.#process.stdin.write(`${encode({ id, engine, voice, text, rate, pitch })}\n`);
    });
  }
}
