import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { App } from '../src/app.js';
import { createWebServer } from '../src/web.js';
import { fakeElevenLabs, fakeTwitch, fakeWebSocket } from './helpers/fakes.js';

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function until(check, what = 'condition') {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

async function setup() {
  const twitch = await fakeTwitch();
  const eleven = await fakeElevenLabs();
  const dataDir = mkdtempSync(join(tmpdir(), 'puppets-'));
  const app = new App({ dataDir, elevenBase: eleven.url, twitchUrl: twitch.url, twitchJoinTimeout: 500, port: 0 });
  app.start();
  cleanups.push(() => {
    app.stop();
    twitch.close();
    eleven.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { app, twitch, eleven, dataDir };
}

/** A pretend browser tab. With auto on, it "plays" each message instantly. */
function openPage(app, role = 'dashboard', { auto = true } = {}) {
  const id = `page-${Math.random().toString(36).slice(2)}`;
  const events = [];
  app.addClient(id, role, (event, data) => {
    if (event === 'state') return;
    events.push({ event, ...data });
    if (event === 'speak' && data.play && auto) {
      setImmediate(() => {
        app.playback(id, { id: data.id, event: 'started', durationMs: 5 });
        app.playback(id, { id: data.id, event: 'finished' });
      });
    }
  });
  app.setClientReady(id, true);
  return { id, events, spoken: () => events.filter((e) => e.event === 'speak') };
}

const chat = (login, text, extra = {}) => ({ id: `${login}-${text}`, login, name: login, text, emotes: '', mod: false, vip: false, sub: false, ...extra });

test('full show: join over Twitch chat, get picked, speak with a style', async () => {
  const { app, twitch, eleven } = await setup();
  const page = openPage(app);
  await app.actions.updateSettings({ patch: { channel: 'https://twitch.tv/Streamer', elevenlabs: { apiKey: 'test-key-1234' } } });
  await until(() => app.status.twitch.state === 'connected', 'twitch');
  await until(() => app.status.elevenlabs.state === 'connected', 'elevenlabs');
  assert.ok(twitch.received.includes('JOIN #streamer'));

  // New voices go to players automatically, your own first, and pages are followed.
  assert.deepEqual(app.config.values.slots.map((s) => s.voice.id), ['clone1', 'stock1', 'clone1']);
  assert.deepEqual(app.status.elevenlabs.credits, { used: 1500, limit: 10000 });

  const line = (login, text) => twitch.send(`@display-name=${login.toUpperCase()};id=m-${login} :${login}!${login}@x PRIVMSG #streamer :${text}\r\n`);
  line('ann', '!PLAYER1');
  line('bob', 'just chatting');
  await until(() => app.state().slots[0].waiting === 1, 'ann in the pool');
  app.actions.pick({ slotId: 1 });
  assert.equal(app.state().slots[0].player.name, 'ANN');

  line('bob', 'nobody picked me');
  line('ann', '(shout) hello streamer');
  await until(() => page.spoken().length === 1, 'speech');
  assert.equal(page.spoken()[0].text, 'hello streamer');
  assert.equal(eleven.spoken.length, 1);
  assert.equal(eleven.spoken[0].text, '[shouting] hello streamer');
  assert.equal(eleven.spoken[0].voice, 'clone1');
  await until(() => !app.current, 'end');
});

test('says so when the channel does not exist', async () => {
  const { app } = await setup();
  await app.actions.updateSettings({ patch: { channel: 'nosuchchannel' } });
  await until(() => app.status.twitch.state === 'error', 'channel not found');
  assert.match(app.status.twitch.error, /nosuchchannel/);
});

test('reconnects when Twitch drops the connection', async () => {
  const { app, twitch } = await setup();
  await app.actions.updateSettings({ patch: { channel: 'streamer' } });
  await until(() => app.status.twitch.state === 'connected');
  twitch.dropAll();
  await until(() => app.status.twitch.state === 'connecting', 'drop noticed');
  await until(() => app.status.twitch.state === 'connected', 'reconnected');
  assert.equal(twitch.received.filter((l) => l.startsWith('JOIN')).length, 2);
});

test('only one page makes the sound, and one message plays at a time', async () => {
  const { app } = await setup();
  const first = openPage(app, 'dashboard', { auto: false });
  const second = openPage(app, 'dashboard', { auto: false });
  app.actions.choose({ slotId: 1, name: 'ann' });
  app.handleChat(chat('ann', 'one'));
  app.handleChat(chat('ann', 'two'));
  await until(() => first.spoken().length === 1);
  assert.deepEqual([first.spoken()[0].play, second.spoken()[0].play], [false, true]);
  assert.equal(app.queue.length, 1);
  app.playback(first.id, { id: app.current.id, event: 'finished' }); // not the page playing it
  assert.ok(app.current);
  app.playback(second.id, { id: app.current.id, event: 'finished' });
  await until(() => second.spoken().length === 2, 'second message');
});

test('messages wait until a page can play sound', async () => {
  const { app } = await setup();
  app.actions.choose({ slotId: 1, name: 'ann' });
  app.handleChat(chat('ann', 'hello'));
  assert.equal(app.state().waitingFor, 'dashboard');
  const page = openPage(app);
  await until(() => page.spoken().length === 1);
});

test('moves on if the playing page closes', async () => {
  const { app } = await setup();
  const page = openPage(app, 'dashboard', { auto: false });
  app.actions.choose({ slotId: 1, name: 'ann' });
  app.handleChat(chat('ann', 'hello'));
  await until(() => page.spoken().length === 1);
  app.removeClient(page.id);
  assert.equal(app.current, null);
});

test('deleting a message or timing out a player stops them', async () => {
  const { app, twitch } = await setup();
  const page = openPage(app, 'dashboard', { auto: false });
  await app.actions.updateSettings({ patch: { channel: 'streamer' } });
  await until(() => app.status.twitch.state === 'connected');
  app.actions.choose({ slotId: 1, name: 'ann' });
  for (const text of ['one', 'two', 'three']) app.handleChat(chat('ann', text));
  await until(() => page.spoken().length === 1);
  twitch.send('@login=ann;target-msg-id=ann-two :tmi.twitch.tv CLEARMSG #streamer :two\r\n');
  await until(() => app.queue.length === 1, 'deleted');
  assert.equal(app.queue[0].display, 'three');
  twitch.send('@ban-duration=600 :tmi.twitch.tv CLEARCHAT #streamer :ann\r\n');
  await until(() => !app.current && !app.queue.length, 'silenced');
  assert.equal(app.state().slots[0].player, null);
  assert.ok(page.events.some((e) => e.event === 'end'));
});

test('uses a free voice when ElevenLabs runs out of credits', async () => {
  const { app, eleven } = await setup();
  const page = openPage(app);
  await app.actions.updateSettings({ patch: { elevenlabs: { apiKey: 'test-key-1234' } } });
  await until(() => app.status.elevenlabs.state === 'connected');
  eleven.fail = { status: 402, body: { detail: { code: 'insufficient_credits' } } };
  app.actions.choose({ slotId: 1, name: 'ann' });
  app.handleChat(chat('ann', '(sad) hello'));
  await until(() => page.spoken().length === 1);
  assert.equal(page.spoken()[0].audioUrl, '');
  assert.equal(page.spoken()[0].browserVoice.text, 'hello');
  assert.match(app.log[0].text, /out of credits/);

  await until(() => !app.current);
  await app.actions.updateSettings({ patch: { chat: { fallback: false } } });
  app.handleChat(chat('ann', 'again'));
  await until(() => !app.current && !app.queue.length);
  assert.equal(page.spoken().length, 1);
});

test('reports a rejected ElevenLabs key', async () => {
  const { app } = await setup();
  await app.actions.updateSettings({ patch: { elevenlabs: { apiKey: 'wrong' } } });
  await until(() => app.status.elevenlabs.state === 'error');
  assert.match(app.status.elevenlabs.error, /didn't accept the API key/);
});

test('sends messages to Speaker.bot in its documented format', async () => {
  const { app } = await setup();
  const bot = await fakeWebSocket();
  cleanups.push(bot.close);
  const page = openPage(app, 'overlay');
  await app.actions.updateSettings({ patch: { speakerbot: { url: bot.url, aliases: ['Goblin', ' King ', 'Goblin'] } } });
  await until(() => app.status.speakerbot.state === 'connected');
  assert.deepEqual(app.config.values.slots.map((s) => s.voice.id), ['Goblin', 'King', 'Goblin']);
  app.actions.choose({ slotId: 1, name: 'ann' });
  app.handleChat(chat('ann', '(angry) hello'));
  await until(() => bot.received.length === 1);
  const { id, ...request } = JSON.parse(bot.received[0]);
  assert.ok(id);
  assert.deepEqual(request, { request: 'Speak', voice: 'Goblin', message: 'hello', badWordFilter: true });
  assert.equal(page.spoken()[0].play, false); // Speaker.bot makes the sound, the overlay only animates
  app.actions.skip();
  await until(() => bot.received.length === 2);
  assert.equal(JSON.parse(bot.received[1]).request, 'Stop');
});

test('!tts respects who can use it, the cooldown and emotes', async () => {
  const { app } = await setup();
  app.paused = true;
  app.handleChat(chat('ann', '!tts off by default'));
  assert.equal(app.queue.length, 0);
  await app.actions.updateSettings({ patch: { ttsCommand: { enabled: true, who: 'subs' } } });
  app.handleChat(chat('ann', '!tts not a sub'));
  app.handleChat(chat('sue', '!TTS Kappa hello', { sub: true, emotes: '25:5-9' }));
  app.handleChat(chat('sue', '!tts too soon', { sub: true }));
  app.handleChat(chat('mod', '!tts one', { mod: true, vip: true }));
  app.handleChat(chat('mod', '!tts two', { mod: true, vip: true }));
  assert.deepEqual(app.queue.map((i) => i.display), ['hello', 'one', 'two']);
  assert.equal(app.queue[0].slotId, 'guest');
});

test('blocked words, blocked viewers, muted players and the queue limit', async () => {
  const { app } = await setup();
  app.paused = true;
  app.actions.choose({ slotId: 1, name: 'ann' });
  await app.actions.updateSettings({ patch: { chat: { blockedWords: ['heck'], blockedUsers: ['@Bot'] } } });
  app.handleChat(chat('ann', 'what the h3ck'));
  app.handleChat(chat('bot', '!player1'));
  app.actions.updateSlot({ slotId: 1, patch: { ttsOn: false } });
  app.handleChat(chat('ann', 'muted'));
  assert.equal(app.queue.length, 0);
  assert.equal(app.state().slots[0].waiting, 0);
  app.actions.updateSlot({ slotId: 1, patch: { ttsOn: true } });
  for (let i = 0; i < 30; i++) app.handleChat(chat('ann', `message ${i}`));
  assert.equal(app.queue.length, 20);
  assert.equal(app.queue[0].display, 'message 10');
});

test('settings survive a restart, bad values are refused and a damaged file is kept', async () => {
  const { app, dataDir } = await setup();
  await app.actions.updateSettings({ patch: { chat: { maxLength: 120 }, elevenlabs: { apiKey: 'test-key-1234' } } });
  app.actions.updateSlot({ slotId: 2, patch: { keyword: '!Goblin', color: '#123456', image: '../../secret.png' } });
  app.actions.addSlot();
  assert.throws(() => app.actions.updateSlot({ slotId: 1, patch: { keyword: '!goblin' } }), /already uses/);
  assert.throws(() => app.actions.updateSlot({ slotId: 1, patch: { keyword: 'two words' } }), /no spaces/);
  assert.throws(() => app.actions.updateSettings({ patch: { audio: { output: 'moon' }, __proto__: { x: 1 } } }), /audio.output/);

  const again = new App({ dataDir, port: 0 });
  assert.equal(again.config.values.chat.maxLength, 120);
  assert.equal(again.config.values.slots.length, 4);
  assert.equal(again.config.values.slots[1].keyword, '!goblin');
  assert.equal(again.config.values.slots[1].image, '');

  writeFileSync(join(dataDir, 'config.json'), '{oops');
  assert.equal(new App({ dataDir, port: 0 }).config.values.chat.maxLength, 200);
  assert.equal(readFileSync(join(dataDir, 'config.json.broken'), 'utf8'), '{oops');
});

test('web server: serves pages, hides the key and refuses other sites', async () => {
  const { app } = await setup();
  await app.actions.updateSettings({ patch: { elevenlabs: { apiKey: 'test-key-1234' } } });
  assert.ok(!JSON.stringify(app.state()).includes('test-key'));

  const server = createWebServer(app, { publicDir: join(import.meta.dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const send = (path, options) => fetch(base + path, options).then((r) => r.status);
  const act = (headers, body = '{"type":"skip"}') => send('/api/action', { method: 'POST', headers, body });

  for (const path of ['/', '/overlay', '/dashboard.js', '/link.js', '/puppet.js', '/icon.svg']) assert.equal(await send(path), 200, path);
  for (const path of ['/server.js', '/data/config.json', '/images/..%2fconfig.json', '/audio/nope']) assert.equal(await send(path), 404, path);

  const json = { 'content-type': 'application/json' };
  assert.equal(await act({ ...json, origin: base }), 200);
  assert.equal(await act({ ...json, origin: 'https://evil.example' }), 403);
  assert.equal(await act({ 'content-type': 'text/plain' }), 415);
  assert.equal(await act(json, '{"type":"constructor"}'), 404);
  assert.equal(await act(json, 'nope'), 400);
  const rebound = await new Promise((resolve) => http.get({ port, host: '127.0.0.1', path: '/', headers: { host: 'evil.example' } }, (r) => resolve(r.statusCode)));
  assert.equal(rebound, 403);

  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const upload = (body) => send('/api/image?slot=1', { method: 'POST', headers: { 'content-type': 'image/png' }, body });
  assert.equal(await upload(Buffer.from('<svg onload=alert(1)>')), 400);
  assert.equal(await upload(png), 200);
  const { image } = app.config.values.slots[0];
  assert.equal(await send(`/images/${image}`), 200);
  app.actions.removeImage({ slotId: 1 });
  assert.equal(await send(`/images/${image}`), 404);
});
