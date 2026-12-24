// Speaker.bot client (https://speaker.bot/api/websocket).
// Speaker.bot makes and plays the sound itself; we only tell it what to say.

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const RETRY_MS = 5000;

/** Events: status({state, error}) */
export class SpeakerBot extends EventEmitter {
  #url = '';
  #socket = null;
  #retryTimer = null;

  get connected() {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  connect(url) {
    this.disconnect();
    this.#url = url;
    this.#open();
  }

  disconnect() {
    clearTimeout(this.#retryTimer);
    const socket = this.#socket;
    this.#socket = null;
    this.#url = '';
    try {
      socket?.close();
    } catch {
      /* already closed */
    }
    this.emit('status', { state: 'off', error: '' });
  }

  #open() {
    let socket;
    try {
      socket = new WebSocket(this.#url);
    } catch {
      this.emit('status', { state: 'error', error: "That Speaker.bot address isn't valid." });
      return;
    }
    this.#socket = socket;
    socket.addEventListener('open', () => {
      if (this.#socket === socket) this.emit('status', { state: 'connected', error: '' });
    });
    const lost = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.emit('status', {
        state: 'connecting',
        error: "Can't reach Speaker.bot. In Speaker.bot, open Settings > WebSocket Server and click Start Server.",
      });
      clearTimeout(this.#retryTimer);
      this.#retryTimer = setTimeout(() => this.#open(), RETRY_MS);
    };
    socket.addEventListener('close', lost);
    socket.addEventListener('error', lost);
  }

  #send(request, fields = {}) {
    if (!this.connected) return false;
    this.#socket.send(JSON.stringify({ id: randomUUID(), request, ...fields }));
    return true;
  }

  speak(voice, message) {
    if (!this.#send('Speak', { voice, message, badWordFilter: true })) {
      throw new Error("Speaker.bot isn't connected.");
    }
  }

  stop() {
    this.#send('Stop');
  }
}
