import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { App } from '../src/app.js';
import { createWebServer } from '../src/web.js';
import { fakeElevenLabs, fakeObs, fakeTwitch, fakeWebSocket, FakeWindows } from './helpers/fakes.js';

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

async function setup(patch) {
  const twitch = await fakeTwitch();
  const eleven = await fakeElevenLabs();
  const windows = new FakeWindows();
  const dataDir = mkdtempSync(join(tmpdir(), 'cheer-tts-'));
  const app = new App({ dataDir, elevenBase: eleven.url, twitchUrl: twitch.url, twitchJoinTimeout: 500, port: 0, windows });
  app.start();
  cleanups.push(() => {
    app.stop();
    twitch.close();
    eleven.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  if (patch) await app.actions.updateSettings({ patch });
  return { app, twitch, eleven, windows, dataDir, look: () => app.config.values.look };
}

const withKey = { elevenlabs: { apiKey: 'test-key-1234' } };
const elevenReady = (app) => until(() => app.status.elevenlabs.state === 'connected', 'elevenlabs');

/** A pretend browser tab. With auto on, it "plays" each message instantly. */
function openPage(app, role = 'overlay', { auto = true } = {}) {
  const id = `page-${Math.random().toString(36).slice(2)}`;
  const events = [];
  app.addClient(id, role, (event, data) => {
    if (event === 'state') return;
    events.push({ event, ...data });
    if ((event === 'speak' || event === 'part') && data.play && data.audioUrl && auto) {
      setImmediate(() => {
        app.playback(id, { id: data.id, part: data.part, event: 'started', durationMs: 5 });
        app.playback(id, { id: data.id, part: data.part, event: 'finished' });
      });
    }
  });
  app.setClientReady(id, true);
  return { id, events, spoken: () => events.filter((e) => e.event === 'speak') };
}

const cheer = (login, text, bits = 300, extra = {}) => ({
  id: `${login}-${text}`, login, name: login, text: `Cheer${bits} ${text}`, emotes: '', bits, fromOtherChannel: false, ...extra,
});

test('out of the box: a 300 bit cheer is shown and read by the Windows voice', async () => {
  const { app, twitch, windows } = await setup({ channel: 'https://twitch.tv/Streamer' });
  const page = openPage(app);
  await until(() => app.status.twitch.state === 'connected', 'twitch');
  assert.ok(twitch.received.includes('JOIN #streamer'));

  const line = (tags, text) => twitch.send(`@display-name=Ann;id=m1;room-id=1;${tags} :ann!ann@x PRIVMSG #streamer :${text}\r\n`);
  line('bits=', 'just chatting, no bits');
  line('bits=300;source-room-id=2', 'Cheer300 sent to another streamer');
  line('bits=299', 'Cheer299 not quite enough');
  line('bits=300', 'cheer200 hello (streamer) cheer100');
  await until(() => page.spoken().length === 1, 'speech');
  const [event] = page.spoken();
  assert.deepEqual([event.name, event.bits, event.text, event.play], ['Ann', 300, 'hello (streamer)', true]);
  assert.deepEqual(windows.spoken, [{ voiceId: '', text: 'hello (streamer)', rate: 1, pitch: 1 }]);
  assert.deepEqual(app.state().recent.map((c) => c.note), ['', 'Not read: under 300 bits']);
  await until(() => !app.current, 'end');
});

test('uses ElevenLabs once there is a key, and the streamer picks the voice', async () => {
  const { app, eleven } = await setup(withKey);
  await elevenReady(app);
  const [voice] = app.config.values.voices;
  assert.deepEqual([voice.name, voice.phrases, voice.voice], ['My Clone', ['my clone'], { provider: 'elevenlabs', id: 'clone1' }], 'your own voices come first');
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 2, patch: { speed: 1.5, pitch: 0.8, effect: 'cave', style: 'shouting' } });
  assert.equal(app.config.values.voices[1].name, 'Rachel');

  const page = openPage(app);
  await app.actions.updateSettings({ patch: { cheers: { voiceId: 2 } } });
  app.handleChat(cheer('ann', '(my clone) hello'));
  await until(() => page.spoken().length === 1);
  assert.deepEqual([eleven.spoken[0].voice, eleven.spoken[0].text], ['stock1', '[shouting] (my clone) hello']);
  const { speed, pitch, effect } = page.spoken()[0];
  assert.deepEqual([speed, pitch, effect], [1.5, 0.8, 'cave']);
});

test('key words switch voices partway through, and the page plays the parts in order', async () => {
  const { app, windows } = await setup({ cheers: { minBits: 1, spoken: '{name} says {message}!' } });
  const page = openPage(app, 'overlay', { auto: false });
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 2, patch: { phrases: ['Goblin', ' [Evil  Goblin] ', 'goblin', ''], speed: 0.5, effect: 'robot' } });
  assert.deepEqual(app.config.values.voices[1].phrases, ['goblin', 'evil goblin']);
  app.handleChat(cheer('Ann', 'give me [evil goblin] gold [voice1] please'));
  await until(() => page.spoken().length === 1 && windows.spoken.length === 3);
  assert.deepEqual(windows.spoken.map((s) => [s.voiceId, s.text, s.rate]), [['', 'Ann says give me', 1], ['modern:Zira', 'gold', 0.5], ['', 'please!', 1]]);

  const [first] = page.spoken();
  assert.deepEqual([first.text, first.from, first.last], ['give me gold please', 0, false], 'viewers never see the key words');
  assert.equal(app.state().current.text, 'give me [evil goblin] gold [voice1] please', 'but the streamer does');
  assert.ok(app.audioFor(`${first.id}/2`));
  assert.equal(app.audioFor(`${first.id}/9`) ?? null, null);

  const parts = () => page.events.filter((e) => e.event === 'part');
  app.playback(page.id, { id: first.id, part: 0, event: 'finished' });
  app.playback(page.id, { id: first.id, part: 0, event: 'finished' }); // a repeat must not skip a part
  await until(() => parts().length === 1);
  assert.deepEqual([parts()[0].part, parts()[0].effect, parts()[0].from, parts()[0].to, parts()[0].soundMs], [1, 'robot', 8 / 20, 13 / 20, 0]);
  app.playback(page.id, { id: first.id, part: 1, event: 'finished' });
  await until(() => parts().length === 2);
  assert.deepEqual([parts()[1].to, parts()[1].last], [1, true]);
  assert.ok(app.current);
  app.playback(page.id, { id: first.id, part: 2, event: 'finished' });
  assert.equal(app.current, null);
});

test('key words can cost more bits, be turned off, and be changed in a waiting cheer', async () => {
  const { app, windows } = await setup({ cheers: { minBits: 1 } });
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 2, patch: { name: 'Goblin', minBits: 500 } });
  assert.deepEqual(app.config.values.voices[1].phrases, ['goblin'], 'the key word follows the name until you change it');
  app.handleChat(cheer('ann', '[goblin] cheap', 499));
  app.handleChat(cheer('ann', '[goblin] [sad] rich', 500));
  app.handleChat(cheer('ann', 'plain', 500));
  app.actions.editCheer({ id: app.queue[2].id, text: 'plain [goblin] fancy' });
  const page = openPage(app);
  await until(() => page.spoken().length === 3 && !app.current, 'all three');
  assert.deepEqual(windows.spoken.map((s) => [s.voiceId, s.text, s.rate]), [['', 'cheap', 1], ['modern:Zira', 'rich', 0.75], ['', 'plain', 1], ['modern:Zira', 'fancy', 1]]);

  await app.actions.updateSettings({ patch: { cheers: { keyWords: false } } });
  app.handleChat(cheer('ann', '[goblin] nope [whisper] sorry', 500));
  await until(() => page.spoken().length === 4);
  assert.deepEqual([windows.spoken.at(-1).voiceId, windows.spoken.at(-1).text], ['', 'nope sorry']);
});

test('each key word has one voice, and old settings get key words from the names', async () => {
  const { app, dataDir } = await setup();
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 1, patch: { phrases: ['goblin', 'king'] } });
  assert.throws(() => app.actions.updateVoice({ voiceId: 2, patch: { phrases: ['queen', 'KING'] } }), /\[king\] already switches to voice1/);
  app.actions.updateVoice({ voiceId: 2, patch: { name: 'Goblin' } });
  assert.deepEqual(app.config.values.voices.map((v) => v.phrases), [['goblin', 'king'], ['zira']]);
  app.actions.updateVoice({ voiceId: 1, patch: { phrases: [] } });

  const load = () => new App({ dataDir, port: 0, windows: new FakeWindows() }).config.values.voices.map((v) => v.phrases);
  assert.deepEqual(load(), [[], ['zira']]);
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ voices: [{ id: 1, name: 'Old Name' }] }));
  assert.deepEqual(load(), [['old name']]);
});

test('ElevenLabs reads the parts one at a time, and gives up on the rest of a cheer if it is down', async () => {
  const { app, eleven, windows } = await setup({ ...withKey, cheers: { minBits: 1 } });
  await elevenReady(app);
  app.actions.addVoice();
  const page = openPage(app);
  app.handleChat(cheer('ann', '[rachel] one [my clone] two [whisper] three'));
  await until(() => page.spoken().length === 1 && !app.current);
  assert.deepEqual(eleven.spoken.map((s) => [s.voice, s.text]), [['stock1', 'one'], ['clone1', 'two'], ['clone1', '[whispering] three']]);
  eleven.fail = { status: 402, body: { detail: { code: 'insufficient_credits' } } };
  app.handleChat(cheer('ann', '[rachel] four [my clone] five'));
  await until(() => page.spoken().length === 2 && !app.current);
  assert.deepEqual(windows.spoken.map((s) => s.text), ['four', 'five']);
  assert.equal(eleven.failed, 1, 'it was only asked once');
});

test('skipping stops the parts that are left', async () => {
  const { app, windows } = await setup();
  app.actions.addVoice();
  const page = openPage(app, 'overlay', { auto: false });
  windows.slow = 30;
  app.handleChat(cheer('ann', 'one [zira] two [voice1] three [zira] four'));
  await until(() => page.spoken().length === 1);
  app.actions.skip();
  const made = windows.spoken.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(windows.spoken.length <= made + 1 && windows.spoken.length < 4, 'the rest is not made');
  assert.ok(!page.events.some((e) => e.event === 'part'));
});

test('small, blocked, ignored and switched-off cheers are not read, but can be played by hand', async () => {
  const { app } = await setup({ cheers: { minBits: 50 }, filters: { blockedWords: ['heck'], blockedUsers: ['@Troll'] } });
  app.actions.setPaused({ paused: true });
  app.handleChat(cheer('ann', 'too small', 49));
  app.handleChat(cheer('bob', 'what the h3ck'));
  app.handleChat(cheer('heck', 'rude name'));
  app.handleChat(cheer('troll', 'hi'));
  app.handleChat(cheer('cat', '')); // bits with no message
  await app.actions.updateSettings({ patch: { cheers: { on: false } } });
  app.handleChat(cheer('dan', 'anyone there'));
  assert.equal(app.queue.length, 0);
  const { recent } = app.state();
  assert.deepEqual(recent.map((c) => c.note), ['Not read: TTS was off', 'Not read: blocked word', 'Not read: blocked word', 'Not read: under 50 bits']);
  app.actions.replay({ id: recent[3].id });
  assert.equal(app.queue[0].text, 'too small');
  assert.equal(app.state().recent[3].note, '');
});

test('says what you tell it to, and can show cheers without a message', async () => {
  const { app, windows } = await setup({ cheers: { spoken: '{name} gave {bits} bits. {message}', showEmpty: true } });
  const page = openPage(app);
  app.handleChat(cheer('Ann', 'hello'));
  await until(() => page.spoken().length === 1 && !app.current);
  app.handleChat(cheer('Bob', ''));
  await until(() => page.spoken().length === 2);
  assert.deepEqual(windows.spoken.map((s) => s.text), ['Ann gave 300 bits. hello', 'Bob gave 300 bits.']);
  assert.deepEqual(page.spoken().map((e) => e.text), ['hello', '']);
  assert.throws(() => app.actions.updateSettings({ patch: { cheers: { spoken: 'thanks' } } }), /Keep \{message\}/);
});

test('waiting cheers can be edited or removed', async () => {
  const { app, windows } = await setup();
  const page = openPage(app, 'overlay', { auto: false });
  for (const text of ['one', 'two', 'three', 'four']) app.handleChat(cheer('ann', text));
  await until(() => page.spoken().length === 1 && windows.spoken.length === 2, 'the next one is made early');
  app.actions.editCheer({ id: app.queue[0].id, text: ' nicer words ' });
  app.actions.removeCheer({ id: app.queue[1].id });
  assert.throws(() => app.actions.editCheer({ id: app.queue[0].id, text: ' ' }), /Type a message/);
  app.playback(page.id, { id: app.current.id, event: 'finished' });
  await until(() => page.spoken().length === 2);
  assert.equal(page.spoken()[1].text, 'nicer words');
  assert.equal(windows.spoken.at(-2).text, 'nicer words');
  assert.deepEqual(app.queue.map((i) => i.text), ['four']);
});

test('changing the voice applies to cheers already waiting', async () => {
  const { app, windows } = await setup();
  app.actions.addVoice();
  const page = openPage(app, 'overlay', { auto: false });
  app.handleChat(cheer('ann', 'one'));
  app.handleChat(cheer('ann', 'two'));
  await until(() => page.spoken().length === 1 && windows.spoken.length === 2);
  await app.actions.updateSettings({ patch: { cheers: { voiceId: 2 } } });
  assert.deepEqual([windows.spoken[2].text, windows.spoken[2].voiceId], ['two', 'modern:Zira']);
  app.actions.removeVoice({ voiceId: 2 });
  assert.equal(app.config.values.cheers.voiceId, 1);
});

test('a random voice uses all of them, and paid messages are never dropped', async () => {
  const { app, windows } = await setup({ cheers: { voiceId: 0 } });
  app.actions.addVoice();
  const page = openPage(app, 'overlay', { auto: false });
  for (let i = 0; i < 40; i++) app.handleChat(cheer('ann', `number ${i}`));
  await until(() => page.spoken().length === 1);
  assert.equal(app.queue.length, 39);
  for (let i = 0; i < 30; i++) app.actions.replay({ id: app.recent[i].id });
  while (app.queue.length > 30) app.actions.removeCheer({ id: app.queue[0].id });
  for (const item of app.queue) app.actions.editCheer({ id: item.id, text: 'x' });
  while (app.queue.length > 1) { app.actions.editCheer({ id: app.queue[0].id, text: 'x' }); app.actions.removeCheer({ id: app.queue[0].id }); }
  assert.equal(new Set(windows.spoken.map((s) => s.voiceId)).size, 2);
});

test('says so when the channel does not exist, and reconnects when Twitch drops', async () => {
  const { app, twitch } = await setup({ channel: 'nosuchchannel' });
  await until(() => app.status.twitch.state === 'error', 'channel not found');
  assert.match(app.status.twitch.error, /nosuchchannel/);
  await app.actions.updateSettings({ patch: { channel: 'streamer' } });
  await until(() => app.status.twitch.state === 'connected');
  twitch.dropAll();
  await until(() => app.status.twitch.state === 'connecting', 'drop noticed');
  await until(() => app.status.twitch.state === 'connected', 'reconnected');
  assert.equal(twitch.received.filter((l) => l === 'JOIN #streamer').length, 2);
});

test('OBS makes the sound when it is open, otherwise the dashboard does, never both', async () => {
  const { app } = await setup();
  app.handleChat(cheer('ann', 'one'));
  assert.equal(app.state().waiting, true, 'waits for somewhere to play');
  const dashboard = openPage(app, 'dashboard', { auto: false });
  await until(() => dashboard.spoken().length === 1);
  assert.equal(dashboard.spoken()[0].play, true);
  const overlay = openPage(app, 'overlay', { auto: false });
  app.handleChat(cheer('ann', 'two'));
  app.playback(overlay.id, { id: app.current.id, event: 'finished' }); // not the page playing it
  assert.ok(app.current);
  app.playback(dashboard.id, { id: app.current.id, event: 'finished' });
  await until(() => overlay.spoken().length === 1, 'second message');
  assert.deepEqual([overlay.spoken()[0].play, dashboard.spoken()[1].play], [true, false]);
  app.removeClient(overlay.id);
  assert.equal(app.current, null, 'moves on if the playing page closes');
});

test('deleting a cheer or timing out the viewer stops it for good', async () => {
  const { app, twitch } = await setup({ channel: 'streamer' });
  const page = openPage(app, 'overlay', { auto: false });
  await until(() => app.status.twitch.state === 'connected');
  for (const text of ['one', 'two', 'three']) app.handleChat(cheer('ann', text));
  app.handleChat(cheer('bob', 'innocent'));
  await until(() => page.spoken().length === 1);
  twitch.send('@login=ann;target-msg-id=ann-two :tmi.twitch.tv CLEARMSG #streamer :two\r\n');
  await until(() => app.queue.length === 2, 'deleted');
  assert.deepEqual(app.queue.map((i) => i.text), ['three', 'innocent']);
  twitch.send('@ban-duration=600 :tmi.twitch.tv CLEARCHAT #streamer :ann\r\n');
  await until(() => app.queue.length === 1 && !app.current, 'silenced');
  assert.deepEqual(app.state().recent.map((c) => c.name), ['bob']);
  assert.ok(page.events.some((e) => e.event === 'end' && e.cut));
});

test('falls back to a Windows voice, and still shows the cheer if that fails too', async () => {
  const { app, eleven, windows } = await setup(withKey);
  const page = openPage(app);
  await elevenReady(app);
  eleven.fail = { status: 402, body: { detail: { code: 'insufficient_credits' } } };
  app.handleChat(cheer('ann', 'hello'));
  await until(() => page.spoken().length === 1);
  assert.deepEqual([windows.spoken[0].text, windows.spoken[0].voiceId], ['hello', '']);
  assert.match(app.log[0].text, /out of credits.*Used a Windows voice/);
  await until(() => !app.current);

  windows.broken = true;
  app.handleChat(cheer('ann', 'silent'));
  await until(() => page.spoken().length === 2);
  assert.deepEqual([page.spoken()[1].audioUrl, page.spoken()[1].text], ['', 'silent']);
  assert.match(app.log[0].text, /Showed the message without reading it/);
});

test('reports a rejected ElevenLabs key', async () => {
  const { app } = await setup({ elevenlabs: { apiKey: 'wrong' } });
  await until(() => app.status.elevenlabs.state === 'error');
  assert.match(app.status.elevenlabs.error, /didn't accept the API key/);
});

test('Speaker.bot: uses its documented format, stops on skip and falls back when closed', async () => {
  const { app, windows } = await setup();
  const bot = await fakeWebSocket();
  cleanups.push(bot.close);
  const page = openPage(app);
  await app.actions.updateSettings({ patch: { speakerbot: { url: bot.url, aliases: ['Goblin', ' King ', 'Goblin'] } } });
  await until(() => app.status.speakerbot.state === 'connected');
  const [voice] = app.config.values.voices;
  assert.deepEqual([voice.name, voice.voice], ['Goblin', { provider: 'speakerbot', id: 'Goblin' }]);
  app.handleChat(cheer('ann', 'hello'));
  await until(() => bot.received.length === 1);
  const { id, ...request } = JSON.parse(bot.received[0]);
  assert.ok(id);
  assert.deepEqual(request, { request: 'Speak', voice: 'Goblin', message: 'hello', badWordFilter: true });
  assert.deepEqual([page.spoken()[0].audioUrl, page.spoken()[0].talking], ['', true]);
  app.actions.skip();
  await until(() => bot.received.length === 2);
  assert.equal(JSON.parse(bot.received[1]).request, 'Stop');

  app.actions.setMuted({ muted: true });
  app.handleChat(cheer('ann', 'quiet'));
  await until(() => page.spoken().length === 2);
  assert.equal(bot.received.length, 2, 'muted cheers are shown, not spoken');
  app.actions.skip();
  bot.close();
  await until(() => app.status.speakerbot.state !== 'connected');
  app.handleChat(cheer('ann', 'still here'));
  await until(() => windows.spoken.length === 1);
  assert.equal(windows.spoken[0].text, 'still here');
});

test('Speaker.bot and other voices can share a cheer', async () => {
  const { app, windows } = await setup();
  const bot = await fakeWebSocket();
  cleanups.push(bot.close);
  await app.actions.updateSettings({ patch: { speakerbot: { url: bot.url, aliases: ['Goblin'] } } });
  await until(() => app.status.speakerbot.state === 'connected');
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 2, patch: { voice: { provider: 'windows', id: 'modern:Zira' }, name: 'Zira' } });
  const page = openPage(app);
  app.handleChat(cheer('ann', 'hi [zira] hello'));
  await until(() => bot.received.length === 1);
  assert.equal(JSON.parse(bot.received[0]).message, 'hi');
  assert.ok(!page.events.some((e) => e.event === 'part'), 'waits for Speaker.bot to finish');
  await until(() => page.events.some((e) => e.event === 'part'), 'the second voice');
  await until(() => !app.current);
  assert.deepEqual(windows.spoken.map((s) => s.text), ['hello']);
});

test('connects to OBS and adds itself, without showing the password to pages', async () => {
  const { app } = await setup();
  const obs = await fakeObs();
  cleanups.push(obs.close);
  app.actions.connectObs({ url: obs.url, password: 'obs-test' });
  await until(() => app.status.obs.scenes.length === 2, 'scenes');
  await app.actions.addToObs({ scene: 'Game' });
  assert.equal(app.status.obs.added, true);
  assert.ok(!JSON.stringify(app.state()).includes('obs-test'));
  app.actions.disconnectObs();
  await assert.rejects(app.actions.addToObs({ scene: 'Game' }), /isn't connected/);
});

test('settings survive a restart, bad values are refused and a damaged file is kept', async () => {
  const { app, dataDir } = await setup();
  await app.actions.updateSettings({ patch: { cheers: { maxLength: 120 }, look: { x: 12.5, font: 'Impact', image: '../../secret.png' } } });
  app.actions.addVoice();
  app.actions.addVoice();
  app.actions.updateVoice({ voiceId: 2, patch: { name: ' Evil  Goblin ', pitch: 9, image: 'nope.png' } });
  app.actions.removeVoice({ voiceId: 1 });
  assert.throws(() => app.actions.updateVoice({ voiceId: 3, patch: { name: 'evil goblin' } }), /already called/);
  assert.throws(() => app.actions.updateVoice({ voiceId: 3, patch: { name: '  ' } }), /Type a name/);
  assert.throws(() => app.actions.updateSettings({ patch: { audio: { output: 'moon' } } }), /audio.output/);
  assert.throws(() => app.actions.updateSettings({ patch: { look: { titleColor: 'red;}' } } }), /titleColor/);

  const load = () => new App({ dataDir, port: 0, windows: new FakeWindows() }).config.values;
  const again = load();
  assert.deepEqual([again.cheers.maxLength, again.look.x, again.look.font, again.look.image], [120, 12.5, 'Impact', '']);
  assert.deepEqual(again.voices.map((v) => [v.id, v.name, v.pitch, v.image]), [[2, 'Evil Goblin', 2, ''], [3, 'voice3', 1, '']]);

  writeFileSync(join(dataDir, 'config.json'), '{oops');
  assert.equal(load().cheers.maxLength, 300);
  assert.equal(readFileSync(join(dataDir, 'config.json.broken'), 'utf8'), '{oops');
});

test('web server: serves pages, hides the key and refuses other sites', async () => {
  const { app, look } = await setup(withKey);
  assert.ok(!JSON.stringify(app.state()).includes('test-key'));

  const server = createWebServer(app, { publicDir: join(import.meta.dirname, '..', 'public') });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const send = (path, options) => fetch(base + path, options).then((r) => r.status);
  const act = (headers, body = '{"type":"skip"}') => send('/api/action', { method: 'POST', headers, body });

  for (const path of ['/', '/overlay', '/dashboard.js', '/link.js', '/alert.js', '/template.js', '/icon.svg']) assert.equal(await send(path), 200, path);
  for (const path of ['/server.js', '/data/config.json', '/files/..%2fconfig.json', '/audio/nope']) assert.equal(await send(path), 404, path);

  const json = { 'content-type': 'application/json' };
  assert.match(app.state().pageVersion, /^[0-9a-f]{12}$/);
  assert.equal(await act({ ...json, origin: base }), 200);
  assert.equal(await act({ ...json, origin: 'https://evil.example' }), 403);
  assert.equal(await act({ 'content-type': 'text/plain' }), 415);
  assert.equal(await act(json, '{"type":"constructor"}'), 404);
  assert.equal(await act(json, 'nope'), 400);
  const rebound = await new Promise((resolve) => http.get({ port, host: '127.0.0.1', path: '/', headers: { host: 'evil.example' } }, (r) => resolve(r.statusCode)));
  assert.equal(rebound, 403);

  const upload = (query, type, body) => send(`/api/upload?${query}`, { method: 'POST', headers: { 'content-type': type }, body });
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  assert.equal(await upload('to=image', 'image/png', Buffer.from('<svg onload=alert(1)>')), 400);
  assert.equal(await upload('to=image', 'text/plain', png), 415);
  assert.equal(await upload('to=image', 'image/png', png), 200);
  assert.equal(await upload('to=voice&voice=1', 'image/png', png), 200);
  assert.equal(await upload('to=sound&ms=1500', 'audio/mpeg', Buffer.from('ID3 pretend mp3')), 200);
  assert.deepEqual([look().sound, look().soundMs], ['custom', 1500]);
  const files = [look().image, app.config.values.voices[0].image, look().soundFile];
  for (const file of files) assert.equal(await send(`/files/${file}`), 200, file);
  app.actions.resetLook();
  assert.equal(look().image, files[0], 'resetting the look keeps uploads');
  app.actions.removeFile({ from: 'image' });
  app.actions.removeFile({ from: 'voice', voiceId: 1 });
  app.actions.removeFile({ from: 'sound' });
  for (const file of files) assert.ok(!existsSync(join(app.fileDir, file)), file);
});
