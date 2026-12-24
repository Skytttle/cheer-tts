import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { buildSpeechRequest, explainError } from '../src/elevenlabs.js';
import { Obs, SOURCE_NAME } from '../src/obs.js';
import { normalizeChannel, parseIrcLine, toChatMessage } from '../src/twitch.js';
import { WindowsVoices } from '../src/windows-voices.js';
import { fakeObs } from './helpers/fakes.js';

test('accepts channel names, @names and links', () => {
  for (const input of ['Some_One', '@some_one', '#some_one', ' https://www.twitch.tv/Some_One?x=1 ', 'twitch.tv/some_one/videos']) {
    assert.equal(normalizeChannel(input), 'some_one', input);
  }
  for (const input of ['', 'a', 'has space', 'emoji😀', undefined]) assert.equal(normalizeChannel(input), '');
});

test('parses a cheer', () => {
  const line = '@badges=bits/100;bits=100;display-name=Test\\sUser;emotes=25:9-13;id=abc;room-id=1 :tester!tester@tester.tmi.twitch.tv PRIVMSG #chan :Cheer100 Kappa hello : world';
  assert.deepEqual(toChatMessage(parseIrcLine(line)), {
    id: 'abc', login: 'tester', name: 'Test User', text: 'Cheer100 Kappa hello : world', emotes: '25:9-13', bits: 100, fromOtherChannel: false,
  });
  assert.equal(toChatMessage(parseIrcLine(':a!a@a PRIVMSG #c :hi')).bits, 0);
});

test('knows when a Shared Chat cheer went to another streamer', () => {
  const from = (tags) => toChatMessage(parseIrcLine(`@bits=1;${tags} :a!a@a PRIVMSG #c :Cheer1 hi`)).fromOtherChannel;
  assert.equal(from('room-id=1;source-room-id=2'), true);
  assert.equal(from('room-id=1;source-room-id=1'), false);
});

test('unwraps /me and replies, keeping emote positions right', () => {
  assert.equal(toChatMessage(parseIrcLine(':a!a@a PRIVMSG #c :\u0001ACTION waves\u0001')).text, 'waves');
  const reply = toChatMessage(parseIrcLine('@reply-parent-msg-id=1;emotes=25:5-9 :a!a@a PRIVMSG #c :@bob Kappa hi'));
  assert.equal(reply.text, 'Kappa hi');
  assert.equal(reply.emotes, '25:0-4');
});

test('sends style tags only to models that act them out', () => {
  const v4 = buildSpeechRequest({ text: 'hi', style: 'whispering', model: 'eleven_v4' });
  assert.equal(v4.text, '[whispering] hi');
  assert.equal(v4.voice_settings.speed, undefined);
  const flash = buildSpeechRequest({ text: '[laughs] hi', style: 'shouting', model: 'eleven_flash_v2_5' });
  assert.equal(flash.text, 'hi');
  assert.equal(flash.voice_settings.stability, 0.15);
});

test('explains ElevenLabs errors in both the new and old formats', () => {
  assert.equal(explainError(402, { detail: { code: 'insufficient_credits' } }).code, 'credits');
  assert.equal(explainError(401, { detail: { status: 'quota_exceeded' } }).code, 'credits');
  assert.equal(explainError(401, { detail: { status: 'missing_permissions', message: 'needs voices_read' } }).code, 'permission');
  assert.equal(explainError(401, null).code, 'key');
  assert.equal(explainError(429, null).code, 'busy');
  assert.match(explainError(422, { detail: [{ msg: 'bad text' }] }).message, /bad text/);
});

test('OBS: adds the overlay once, fills the canvas and leaves the sound audible', async () => {
  const fake = await fakeObs();
  const obs = new Obs();
  try {
    const connected = once(obs, 'connected');
    obs.connect({ url: fake.url, password: 'obs-test' });
    await connected;
    assert.deepEqual(await obs.look(), { scenes: ['Starting soon', 'Game'], currentScene: 'Game', added: false });
    await obs.install({ scene: 'Game', file: 'C:\\bot folder\\obs-overlay.html', url: 'http://127.0.0.1:4747/overlay' });
    const created = fake.calls.find(([type]) => type === 'CreateInput')[1];
    assert.deepEqual([created.inputKind, created.inputSettings.local_file, created.inputSettings.width, created.inputSettings.reroute_audio],
      ['browser_source', 'C:/bot folder/obs-overlay.html', 1920, false]);
    const { sceneItemTransform } = fake.calls.find(([type]) => type === 'SetSceneItemTransform')[1];
    assert.deepEqual([sceneItemTransform.boundsWidth, sceneItemTransform.boundsHeight], [2560, 1440]);

    fake.calls.length = 0;
    await obs.install({ scene: 'Game', url: 'http://127.0.0.1:5000/overlay' });
    assert.deepEqual(fake.calls.map(([type]) => type).filter((type) => !type.startsWith('Get')), ['SetInputSettings'], 'a second time only updates it');
    await obs.install({ scene: 'Starting soon', url: 'http://127.0.0.1:5000/overlay' });
    assert.deepEqual(fake.items, ['Game', 'Starting soon']);
    assert.equal((await obs.look()).added, true);
  } finally {
    obs.disconnect();
    fake.close();
  }
});

test('OBS: sends sound through OBS when it has no desktop audio, and never replaces your own source', async () => {
  const fake = await fakeObs({ desktopAudio: false });
  const taken = await fakeObs({ inputs: [{ inputName: SOURCE_NAME, inputKind: 'image_source' }] });
  const obs = new Obs();
  try {
    let connected = once(obs, 'connected');
    obs.connect({ url: fake.url, password: 'obs-test' });
    await connected;
    await obs.install({ scene: 'Game', url: 'http://x/' });
    assert.equal(fake.calls.find(([type]) => type === 'CreateInput')[1].inputSettings.reroute_audio, true);
    assert.equal(fake.calls.find(([type]) => type === 'SetInputAudioMonitorType')[1].monitorType, 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT');
    connected = once(obs, 'connected');
    obs.connect({ url: taken.url, password: 'obs-test' });
    await connected;
    await assert.rejects(obs.install({ scene: 'Game', url: 'http://x/' }), /already has something else/);
  } finally {
    obs.disconnect();
    fake.close();
    taken.close();
  }
});

test('OBS: explains a wrong password and stops trying it', async () => {
  const fake = await fakeObs();
  const obs = new Obs();
  try {
    const failed = new Promise((resolve) => obs.on('status', (status) => status.state === 'error' && resolve(status)));
    obs.connect({ url: fake.url, password: 'nope' });
    assert.match((await failed).error, /didn't accept that password/);
  } finally {
    obs.disconnect();
    fake.close();
  }
});

test('the real Windows voices make audio, faster when asked', { skip: process.platform !== 'win32' && 'needs Windows' }, async () => {
  const windows = new WindowsVoices();
  try {
    const ready = new Promise((resolve) => windows.on('status', (status) => status.state !== 'starting' && resolve(status)));
    windows.start();
    const status = await ready;
    assert.equal(status.error, '');
    assert.ok(status.voices.length > 0);
    const [normal, fast] = await Promise.all([1, 2].map((rate) => windows.speak({ voiceId: '', text: 'Quotes "and" <tags> $(are) `fine` 😀', rate })));
    assert.equal(normal.toString('latin1', 0, 4), 'RIFF');
    assert.ok(fast.length < normal.length * 0.75);
  } finally {
    windows.stop();
  }
});
