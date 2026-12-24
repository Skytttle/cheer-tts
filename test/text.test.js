import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanPhrase, containsBlockedWord, prepareMessage, removeCheermotes, removeEmotes, resolveStyle, splitAtKeyWords, stripTags, STYLES } from '../src/text.js';
import { fillTemplate } from '../public/template.js';

const voices = [{ name: 'Goblin', phrases: ['goblin', 'little guy'] }, { name: 'King', phrases: ['mr king'] }, { name: 'Robot', phrases: ['robot2', '<3'] }];
const textOf = (raw, options) => prepareMessage(raw, { voices, ...options });
/** What each voice says, like "Goblin whispering: hi". */
const partsOf = (raw, options) => splitAtKeyWords(textOf(raw, options), voices).map(({ voice, style, text }) => `${[voice?.name, style].filter(Boolean).join(' ')}: ${text}`);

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

test('a key word in square brackets changes the voice for the text after it', () => {
  assert.deepEqual(partsOf('Cheer100 hi [goblin] gold [mr king] never', { bits: 100 }), [': hi', 'Goblin: gold', 'King: never']);
  assert.deepEqual(partsOf('[goblin] gold Cheer100', { bits: 100 }), ['Goblin: gold']);
  assert.deepEqual(partsOf('one[GOBLIN]two[ Little   Guy ]three'), [': one', 'Goblin: two', 'Goblin: three']);
  assert.deepEqual(partsOf('Cheer5 [robot2] beep [<3] boop', { bits: 5 }), ['Robot: beep', 'Robot: boop']);
  assert.equal(textOf('[goblin] a [mr king] b'), '[goblin] a [mr king] b', 'they stay in the text, so they can be edited');
  assert.equal(cleanPhrase(' [Evil,  KING] '), 'evil king');
});

test('styles work in square brackets too, with or without a voice', () => {
  assert.deepEqual(partsOf('[whisper] hi'), ['whispering: hi']);
  assert.deepEqual(partsOf('[goblin][whisper] hi'), ['Goblin whispering: hi']);
  assert.deepEqual(partsOf('[whisper] [goblin] hi [angry] no [mr king] stop'), ['Goblin whispering: hi', 'Goblin angry: no', 'King: stop']);
  assert.ok(splitAtKeyWords('[random] hi', voices)[0].style in STYLES);
  assert.equal(splitAtKeyWords('[whisper] boo', [{ name: 'Ghost', phrases: ['whisper'] }])[0].voice.name, 'Ghost', "the streamer's own key words win");
  assert.equal(resolveStyle('constructor'), null);
});

test('unknown key words are left out, and other brackets are read as they are', () => {
  assert.deepEqual(partsOf('[goblin] hi [potato] there'), ['Goblin: hi there']);
  assert.deepEqual(partsOf('(goblin) hi, goblin: hi'), [': (goblin) hi, goblin: hi']);
  assert.deepEqual(partsOf('[goblin hi'), [': goblin hi']);
  assert.equal(textOf('[goblin] hi [whisper] there', { voices: null }), 'hi there', 'when viewers may not use key words');
});

test('one cheer cannot ask for hundreds of voices', () => {
  const parts = splitAtKeyWords('[goblin] a [mr king] b '.repeat(40), voices);
  assert.equal(parts.length, 12);
  assert.equal(stripTags(parts.map((p) => p.text).join(' ')), 'a b '.repeat(40).trim(), 'nothing is lost');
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
  for (const raw of ['', '   ', '...', 'https://a.com', '[sad]', '[goblin]', '[goblin] ... [mr king]', '[laughs]']) assert.equal(textOf(raw), '', raw);
  assert.equal(textOf('Cheer100', { bits: 100 }), '');
  assert.equal(textOf('?'), '?');
});

test('cuts long messages at a word', () => {
  assert.equal(textOf('word '.repeat(100), { maxLength: 52 }), 'word '.repeat(10).trim());
  assert.equal(textOf('ab'.repeat(300), { maxLength: 50 }).length, 50);
  assert.equal(textOf('hello there [goblin] my good friend', { maxLength: 21 }), 'hello there [goblin] my good', 'key words are free and stay whole');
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
