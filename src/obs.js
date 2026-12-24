// Adds the alert to OBS and keeps it fresh, using the WebSocket server built into OBS 28 and newer.

import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

export const SOURCE_NAME = 'Cheer TTS';
const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 8000;
const WRONG_PASSWORD = 4009;
const sha256 = (text) => createHash('sha256').update(text).digest('base64');

/** Events: status({state, error}), connected() */
export class Obs extends EventEmitter {
  #options = null;
  #socket = null;
  #retryTimer = null;
  #waiting = new Map(); // request id -> { resolve, reject, timer }
  #ready = false;

  get connected() {
    return this.#ready;
  }

  connect(options) {
    this.disconnect();
    this.#options = options;
    this.#open();
  }

  disconnect() {
    clearTimeout(this.#retryTimer);
    this.#options = null;
    this.#drop();
    this.emit('status', { state: 'off', error: '' });
  }

  #drop() {
    const socket = this.#socket;
    this.#socket = null;
    this.#ready = false;
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer);
      reject(new Error('Lost the connection to OBS.'));
    }
    this.#waiting.clear();
    try {
      socket?.close();
    } catch {
      /* already closed */
    }
  }

  #open() {
    this.emit('status', { state: 'connecting', error: '' });
    let socket;
    try {
      socket = new WebSocket(this.#options.url);
    } catch {
      this.emit('status', { state: 'error', error: "That OBS address isn't valid." });
      return;
    }
    this.#socket = socket;
    socket.addEventListener('message', (event) => {
      if (this.#socket === socket) this.#receive(JSON.parse(event.data));
    });
    const lost = (event) => {
      if (this.#socket !== socket) return;
      const wrongPassword = event.code === WRONG_PASSWORD;
      this.#drop();
      this.emit('status', {
        state: wrongPassword ? 'error' : 'connecting',
        error: wrongPassword
          ? "OBS didn't accept that password. In OBS, open Tools > WebSocket Server Settings > Show Connect Info and copy it again."
          : "Can't reach OBS. Open it, then turn on Tools > WebSocket Server Settings > Enable WebSocket server.",
      });
      if (!wrongPassword) this.#retryTimer = setTimeout(() => this.#open(), RETRY_MS);
    };
    socket.addEventListener('close', lost);
    socket.addEventListener('error', () => {}); // always followed by 'close', which has the reason
  }

  #receive({ op, d }) {
    if (op === 0) {
      const { challenge, salt } = d.authentication ?? {};
      const authentication = challenge ? sha256(sha256(this.#options.password + salt) + challenge) : undefined;
      this.#socket.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: 0, authentication } }));
    } else if (op === 2) {
      this.#ready = true;
      this.emit('status', { state: 'connected', error: '' });
      this.emit('connected');
    } else if (op === 7) {
      const request = this.#waiting.get(d.requestId);
      if (!request) return;
      this.#waiting.delete(d.requestId);
      clearTimeout(request.timer);
      if (d.requestStatus.result) request.resolve(d.responseData ?? {});
      else request.reject(new Error(`OBS said: ${d.requestStatus.comment ?? `error ${d.requestStatus.code}`}`));
    }
  }

  #request(requestType, requestData = {}) {
    if (!this.#ready) return Promise.reject(new Error("OBS isn't connected."));
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(requestId);
        reject(new Error('OBS took too long to answer.'));
      }, REQUEST_TIMEOUT_MS);
      this.#waiting.set(requestId, { resolve, reject, timer });
      this.#socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    });
  }

  async #source() {
    const { inputs } = await this.#request('GetInputList');
    return inputs.find((input) => input.inputName === SOURCE_NAME) ?? null;
  }

  /** @returns {Promise<{scenes: string[], currentScene: string, added: boolean}>} */
  async look() {
    const [list, source] = await Promise.all([this.#request('GetSceneList'), this.#source()]);
    return {
      scenes: list.scenes.map((scene) => scene.sceneName).reverse(), // OBS lists them bottom to top
      currentScene: list.currentProgramSceneName ?? '',
      added: Boolean(source),
    };
  }

  /** Adds the alert to a scene. Safe to repeat: it reuses the source and leaves its position alone. */
  async install({ scene, url, file }) {
    const [special, video, existing] = await Promise.all([this.#request('GetSpecialInputs'), this.#request('GetVideoSettings'), this.#source()]);
    if (existing && existing.inputKind !== 'browser_source') {
      throw new Error(`OBS already has something else called "${SOURCE_NAME}". Rename it and try again.`);
    }
    // With desktop audio in OBS, plain playback is heard by both the streamer and the stream.
    // Without it, OBS has to take the sound itself and play it back to the streamer.
    const throughObs = !special.desktop1 && !special.desktop2;
    // The file waits for the bot to start, where a plain address would show an error page until refreshed.
    const page = file ? { is_local_file: true, local_file: file.replaceAll('\\', '/') } : { is_local_file: false, url };
    const inputSettings = { ...page, width: 1920, height: 1080, shutdown: false, reroute_audio: throughObs };
    let isNew = false;
    if (existing) {
      await this.#request('SetInputSettings', { inputName: SOURCE_NAME, inputSettings });
      const inScene = await this.#request('GetSceneItemId', { sceneName: scene, sourceName: SOURCE_NAME }).catch(() => null);
      if (!inScene) {
        await this.#request('CreateSceneItem', { sceneName: scene, sourceName: SOURCE_NAME });
        isNew = true;
      }
    } else {
      await this.#request('CreateInput', { sceneName: scene, inputName: SOURCE_NAME, inputKind: 'browser_source', inputSettings, sceneItemEnabled: true });
      isNew = true;
    }
    if (isNew) {
      const { sceneItemId } = await this.#request('GetSceneItemId', { sceneName: scene, sourceName: SOURCE_NAME });
      await this.#request('SetSceneItemTransform', {
        sceneName: scene,
        sceneItemId,
        sceneItemTransform: {
          positionX: 0, positionY: 0, alignment: 5, boundsAlignment: 0,
          boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsWidth: video.baseWidth, boundsHeight: video.baseHeight,
        },
      });
    }
    if (throughObs) {
      await this.#request('SetInputAudioMonitorType', { inputName: SOURCE_NAME, monitorType: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' });
    }
  }

  /** If OBS opened before the bot, its page failed to load. This loads it again. */
  async refresh() {
    if (await this.#source()) {
      await this.#request('PressInputPropertiesButton', { inputName: SOURCE_NAME, propertyName: 'refreshnocache' });
    }
  }
}
