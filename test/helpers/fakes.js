// Stand-ins for Twitch, Speaker.bot, OBS, ElevenLabs and the Windows voices.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** Just enough of a WebSocket server for short text messages. */
export async function fakeWebSocket(onMessage = () => {}, onOpen = () => {}) {
  const received = [];
  const sockets = new Set();
  const server = http.createServer();
  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    let pending = Buffer.alloc(0);
    socket.on('data', (data) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 6) {
        let length = pending[1] & 127;
        let at = 2;
        if (length === 126) [length, at] = [pending.readUInt16BE(2), 4];
        if (pending.length < at + 4 + length) return;
        const mask = pending.subarray(at, at + 4);
        const body = Buffer.from(pending.subarray(at + 4, at + 4 + length)).map((byte, i) => byte ^ mask[i % 4]);
        const opcode = pending[0] & 15;
        pending = pending.subarray(at + 4 + length);
        if (opcode === 8) return socket.end();
        if (opcode !== 1) continue;
        received.push(body.toString());
        onMessage(body.toString(), send);
      }
    });
    socket.on('close', () => sockets.delete(socket));
    onOpen(send);
    socket.on('error', () => {});
  });
  function send(text) {
    const body = Buffer.from(text);
    const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
    for (const socket of sockets) socket.write(Buffer.concat([head, body]));
  }
  const port = await listen(server);
  return {
    url: `ws://127.0.0.1:${port}/`, received, send,
    dropAll: () => sockets.forEach((s) => s.destroy()),
    closeWith: (code) => sockets.forEach((s) => s.end(Buffer.from([0x88, 2, code >> 8, code & 255]))),
    close: () => { sockets.forEach((s) => s.destroy()); server.close(); },
  };
}

export const fakeTwitch = () => fakeWebSocket((text, send) => {
  const join = text.match(/^JOIN #(\w+)/);
  if (join && join[1] !== 'nosuchchannel') send(`@room-id=1 :tmi.twitch.tv ROOMSTATE #${join[1]}\r\n`);
});

export async function fakeElevenLabs({ audio = Buffer.from('fake mp3') } = {}) {
  const spoken = [];
  const fake = { spoken, fail: null, failed: 0 };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const json = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.headers['xi-api-key'] !== 'test-key-1234') return json(401, { detail: { code: 'invalid_api_key', message: 'Invalid API key' } });
    const url = new URL(request.url, 'http://x');
    if (url.pathname === '/v2/voices') {
      return url.searchParams.get('next_page_token')
        ? json(200, { voices: [{ voice_id: 'clone1', name: 'My Clone', category: 'cloned' }], has_more: false, next_page_token: null })
        : json(200, { voices: [{ voice_id: 'stock1', name: 'Rachel', category: 'premade' }], has_more: true, next_page_token: 'p2' });
    }
    if (url.pathname === '/v1/models') {
      return json(200, [
        { model_id: 'eleven_v4', name: 'Eleven v4', can_do_text_to_speech: true },
        { model_id: 'eleven_flash_v2_5', name: 'Eleven Flash v2.5', can_do_text_to_speech: true },
        { model_id: 'scribe_v2', name: 'Scribe', can_do_text_to_speech: false },
      ]);
    }
    if (url.pathname === '/v1/user/subscription') return json(200, { character_count: 1500, character_limit: 10000 });
    if (url.pathname.startsWith('/v1/text-to-speech/')) {
      if (fake.fail) return fake.failed++, json(fake.fail.status, fake.fail.body);
      spoken.push({ voice: url.pathname.split('/').pop(), ...JSON.parse(Buffer.concat(chunks)) });
      response.writeHead(200, { 'content-type': 'audio/mpeg' });
      return response.end(audio);
    }
    json(404, {});
  });
  fake.url = `http://127.0.0.1:${await listen(server)}`;
  fake.close = () => server.close();
  return fake;
}

/** The parts of OBS's WebSocket server that the bot uses. */
export async function fakeObs({ password = 'obs-test', desktopAudio = true, inputs = [] } = {}) {
  const sha256 = (text) => createHash('sha256').update(text).digest('base64');
  const obs = { inputs, items: [], calls: [] };
  const answers = {
    GetSceneList: () => ({ currentProgramSceneName: 'Game', scenes: [{ sceneName: 'Game' }, { sceneName: 'Starting soon' }] }),
    GetInputList: () => ({ inputs: obs.inputs }),
    GetSpecialInputs: () => ({ desktop1: desktopAudio ? 'Desktop Audio' : null, desktop2: null }),
    GetVideoSettings: () => ({ baseWidth: 2560, baseHeight: 1440 }),
    CreateInput: (d) => { obs.inputs.push({ inputName: d.inputName, inputKind: d.inputKind }); obs.items.push(d.sceneName); return { sceneItemId: 7 }; },
    CreateSceneItem: (d) => { obs.items.push(d.sceneName); return { sceneItemId: 8 }; },
    GetSceneItemId: (d) => (obs.items.includes(d.sceneName) ? { sceneItemId: 7 } : null),
  };
  const server = await fakeWebSocket((text, send) => {
    const { op, d } = JSON.parse(text);
    if (op === 1) {
      if (d.authentication !== sha256(sha256(password + 'salt') + 'challenge')) return server.closeWith(4009);
      return send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
    }
    obs.calls.push([d.requestType, d.requestData]);
    const responseData = answers[d.requestType] ? answers[d.requestType](d.requestData) : {};
    send(JSON.stringify({ op: 7, d: { requestId: d.requestId, requestStatus: responseData ? { result: true, code: 100 } : { result: false, code: 600, comment: 'Not found' }, responseData } }));
  }, (send) => send(JSON.stringify({ op: 0, d: { rpcVersion: 1, authentication: { challenge: 'challenge', salt: 'salt' } } })));
  return Object.assign(obs, { url: server.url, close: server.close });
}

export class FakeWindows extends EventEmitter {
  voices = [{ id: 'modern:David', name: 'David' }, { id: 'modern:Zira', name: 'Zira' }];
  fonts = ['Arial'];
  spoken = [];
  broken = false;
  slow = 0; // milliseconds
  start() { this.emit('status', { state: 'connected', error: '', voices: this.voices }); }
  stop() {}
  async speak(request) {
    if (this.broken) throw new Error("The Windows voices aren't available.");
    this.spoken.push(request);
    if (this.slow) await new Promise((resolve) => setTimeout(resolve, this.slow));
    return Buffer.from('RIFF fake wav');
  }
}
