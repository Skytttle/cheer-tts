import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSpeechRequest, explainError } from '../src/elevenlabs.js';
import { Pools } from '../src/pools.js';
import { normalizeChannel, parseIrcLine, toChatMessage } from '../src/twitch.js';

test('accepts channel names, @names and links', () => {
  for (const input of ['Some_One', '@some_one', '#some_one', ' https://www.twitch.tv/Some_One?x=1 ', 'twitch.tv/some_one/videos']) {
    assert.equal(normalizeChannel(input), 'some_one', input);
  }
  for (const input of ['', 'a', 'has space', 'emoji😀', undefined]) assert.equal(normalizeChannel(input), '');
});

test('parses a Twitch chat line', () => {
  const line = '@badges=moderator/1;display-name=Test\\sUser;emotes=25:0-4;id=abc;mod=1;subscriber=0 :tester!tester@tester.tmi.twitch.tv PRIVMSG #chan :Kappa hello : world';
  const message = toChatMessage(parseIrcLine(line));
  assert.deepEqual(message, { id: 'abc', login: 'tester', name: 'Test User', text: 'Kappa hello : world', emotes: '25:0-4', mod: true, vip: true, sub: false });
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

test('pools forget idle viewers and never pick someone who is already playing', () => {
  let now = 0;
  const pools = new Pools({ now: () => now });
  pools.join(1, 'old', 'Old');
  now = 100;
  pools.join(1, 'new', 'New');
  pools.join(1, 'busy', 'Busy');
  pools.prune(50);
  const busy = new Set(['busy']);
  assert.equal(pools.size(1, busy), 1);
  assert.deepEqual(pools.pick(1, busy), { login: 'new', name: 'New' });
  assert.equal(pools.pick(1, busy), null);
});
