import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsBlockedWord, prepareMessage, removeEmotes, resolveStyle, stripTags, STYLES } from '../src/text.js';

test('reads a style from the start of a message only', () => {
  assert.deepEqual(prepareMessage('(whisper) hello there'), { style: 'whispering', text: 'hello there' });
  assert.deepEqual(prepareMessage('(ANGRY)no'), { style: 'angry', text: 'no' });
  assert.deepEqual(prepareMessage('hello (angry) there'), { style: null, text: 'hello (angry) there' });
  assert.deepEqual(prepareMessage('(potato) hi'), { style: null, text: '(potato) hi' });
  assert.ok(prepareMessage('(random) hi').style in STYLES);
  assert.equal(resolveStyle('constructor'), null);
});

test('removes links, spam and unapproved sound tags', () => {
  assert.equal(prepareMessage('go to https://evil.example/x?y=1 now').text, 'go to now');
  assert.equal(prepareMessage('visit sketchy.gg/free ok').text, 'visit ok');
  assert.equal(prepareMessage('i ate 3.5 pies. they were good').text, 'i ate 3.5 pies. they were good');
  assert.equal(prepareMessage('AAAAAAAAAAAAAAA').text, 'AAA');
  assert.equal(prepareMessage('[explosion] hi <break time="9s"/>').text, 'hi break time="9s"/');
  assert.equal(prepareMessage('[explosion] hi', { allowTags: true }).text, '[explosion] hi');
  assert.equal(prepareMessage('a ] b [ c', { allowTags: true }).text, 'a b c');
  assert.equal(stripTags('[laughs] hi [sighs]'), 'hi');
});

test('ignores messages with nothing to say', () => {
  for (const text of ['', '   ', '...', 'https://a.com', '(sad)', '[laughs]']) assert.equal(prepareMessage(text), null, text);
  assert.equal(prepareMessage('?').text, '?');
});

test('cuts long messages at a word', () => {
  const { text } = prepareMessage('word '.repeat(100), { maxLength: 52 });
  assert.equal(text, 'word '.repeat(10).trim());
  assert.equal(prepareMessage('ab'.repeat(300), { maxLength: 50 }).text.length, 50);
});

test('removes emotes by position, counting emoji as one character', () => {
  assert.equal(removeEmotes('😀 Kappa hi', '25:2-6'), '😀  hi');
  assert.equal(prepareMessage('Kappa Kappa', { emotes: '25:0-4,6-10' }), null);
  assert.equal(prepareMessage('Kappa hi', { emotes: '25:0-4', stripEmotes: false }).text, 'Kappa hi');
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
