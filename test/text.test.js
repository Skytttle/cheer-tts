import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsBlockedWord, prepareMessage, removeCheermotes, removeEmotes, resolveStyle, stripTags, STYLES } from '../src/text.js';
import { fillTemplate } from '../public/template.js';

const voiceNames = ['goblin', 'red', 'mr_king'];
const read = (raw, options) => prepareMessage(raw, { voiceNames, ...options });
const textOf = (raw, options) => read(raw, options).text;

test('takes the cheer itself out of the message, wherever it is', () => {
  const clean = (text, bits) => removeCheermotes(text, bits).replace(/\s+/g, ' ').trim();
  assert.equal(clean('Cheer100 hello', 100), 'hello');
  assert.equal(clean('hello Cheer50 there cheer50', 100), 'hello there');
  assert.equal(clean('4Head1 PJSalt10 hi', 11), 'hi');
  assert.equal(clean('Cheer100', 100), '');
  // Channels' own cheermotes, without mistaking other words with numbers for them.
  assert.equal(clean('dougCheer500 my ps5 plays mp3 files', 500), 'my ps5 plays mp3 files');
  assert.equal(clean('my ps5 broke dougCheer500', 500), 'my ps5 broke');
  assert.equal(clean('Cheer100 i love ps5', 100), 'i love ps5');
  assert.equal(clean('i got a ps5', 0), 'i got a ps5');
});

test('lets viewers choose a voice, a style or both', () => {
  assert.deepEqual(read('Cheer100 (goblin) hello', { bits: 100 }), { voice: 'goblin', style: null, text: 'hello' });
  assert.deepEqual(read('(goblin) hello Cheer100', { bits: 100 }), { voice: 'goblin', style: null, text: 'hello' });
  assert.deepEqual(read('(GOBLIN)(whisper) hi'), { voice: 'goblin', style: 'whispering', text: 'hi' });
  assert.deepEqual(read('(angry, mr_king) hi'), { voice: 'mr_king', style: 'angry', text: 'hi' });
  assert.deepEqual(read('Goblin: hi'), { voice: 'goblin', style: null, text: 'hi' });
  assert.deepEqual(read('(shout) hi'), { voice: null, style: 'shouting', text: 'hi' });
  assert.ok(read('(random) hi').style in STYLES);
});

test('leaves other brackets and colons alone', () => {
  for (const raw of ['(potato) hi', '(goblin potato) hi', 'hello (angry) there', 'note: hi', '(goblin is cool) hi']) {
    assert.deepEqual(read(raw), { voice: null, style: null, text: raw });
  }
  assert.equal(resolveStyle('constructor'), null);
});

test('reads brackets out loud when viewers may not choose', () => {
  assert.deepEqual(read('(goblin) hi', { directions: false }), { voice: null, style: null, text: '(goblin) hi' });
});

test('real cheers seen on Twitch', () => {
  assert.equal(textOf('cheer1 do more content videos too', { bits: 1 }), 'do more content videos too');
  assert.equal(textOf('Cheer1 '.repeat(20), { bits: 20 }), '');
});

test('fills in templates, with one bit in the singular', () => {
  assert.equal(fillTemplate('{name} cheered {bits} bits', { name: 'Ann', bits: 1500 }), 'Ann cheered 1,500 bits');
  assert.equal(fillTemplate('{name} cheered {bits} bits. {message}', { name: 'Ann', bits: 1, message: 'I have 1 bits {name}' }), 'Ann cheered 1 bit. I have 1 bits {name}');
});

test('removes links, spam and unapproved sound tags', () => {
  assert.equal(textOf('go to https://evil.example/x?y=1 now'), 'go to now');
  assert.equal(textOf('visit sketchy.gg/free ok'), 'visit ok');
  assert.equal(textOf('i ate 3.5 pies. they were good'), 'i ate 3.5 pies. they were good');
  assert.equal(textOf('AAAAAAAAAAAAAAA'), 'AAA');
  assert.equal(textOf('[explosion] hi <break time="9s"/>'), 'hi break time="9s"/');
  assert.equal(textOf('[explosion] hi', { allowTags: true }), '[explosion] hi');
  assert.equal(textOf('a ] b [ c', { allowTags: true }), 'a b c');
  assert.equal(stripTags('[laughs] hi [sighs]'), 'hi');
});

test('has no text when there is nothing to say', () => {
  for (const raw of ['', '   ', '...', 'https://a.com', '(sad)', '(goblin)', '[laughs]']) assert.equal(textOf(raw), '', raw);
  assert.equal(textOf('Cheer100', { bits: 100 }), '');
  assert.equal(textOf('?'), '?');
});

test('cuts long messages at a word', () => {
  assert.equal(textOf('word '.repeat(100), { maxLength: 52 }), 'word '.repeat(10).trim());
  assert.equal(textOf('ab'.repeat(300), { maxLength: 50 }).length, 50);
});

test('removes emotes by position, counting emoji as one character', () => {
  assert.equal(removeEmotes('😀 Kappa hi', '25:2-6'), '😀  hi');
  assert.equal(textOf('Kappa Kappa', { emotes: '25:0-4,6-10' }), '');
  assert.equal(textOf('Cheer100 Kappa hi', { emotes: '25:9-13', bits: 100 }), 'hi');
  assert.equal(textOf('Kappa hi', { emotes: '25:0-4', stripEmotes: false }), 'Kappa hi');
});

test('blocks whole words, including accents, leetspeak and stretching', () => {
  const words = ['badword', 'two words'];
  for (const text of ['a badword here', 'BÀDWORD', 'b4dw0rd', 'baaadword!', 'say two words']) assert.ok(containsBlockedWord(text, words), text);
  for (const text of ['badwording', 'fine', 'two other words']) assert.ok(!containsBlockedWord(text, words), text);
  assert.ok(!containsBlockedWord('hello', ['', '  ']));
  const started = performance.now();
  containsBlockedWord('a'.repeat(500), ['aaaaaaaaaaaab']);
  assert.ok(performance.now() - started < 200, 'spam must not make matching slow');
  // Short words must not swallow innocent ones.
  for (const text of ['as you wish', 'i have 455 points', 'class']) assert.ok(!containsBlockedWord(text, ['ass']), text);
  for (const text of ['ass', 'asssss', '@ss', 'a$$']) assert.ok(containsBlockedWord(text, ['ass']), text);
});
