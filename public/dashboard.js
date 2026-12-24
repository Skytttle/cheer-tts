import { action, connect } from '/link.js';
import { stripTags } from '/template.js';

const $ = (id) => document.getElementById(id);
const voiceViews = new Map(); // voice id -> its controls
let state = null;
let online = false;
let soundReady = false;

// ------------------------------------------------------------------ helpers

function h(tag, props = {}, ...children) {
  const { dataset, ...rest } = props;
  const element = Object.assign(document.createElement(tag), rest);
  if (dataset) Object.assign(element.dataset, dataset);
  element.append(...children);
  return element;
}

let toastTimer;
function toast(text, isError = false) {
  $('toast').textContent = text;
  $('toast').className = isError ? 'toast error' : 'toast';
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), isError ? 6000 : 2200);
}

async function run(type, details, done) {
  try {
    await action(type, details);
    if (done) toast(done);
    return true;
  } catch (error) {
    toast(error.message, true);
    return false;
  }
}

/** Updates a field unless the person is using it right now. */
function setValue(element, value) {
  if (document.activeElement !== element && element.value !== String(value)) element.value = value;
}

function fillSelect(select, options, value) {
  const signature = JSON.stringify(options);
  if (select.signature !== signature && document.activeElement !== select) {
    select.signature = signature;
    select.replaceChildren(...options.map(([id, text]) => h('option', { value: id, textContent: text })));
  }
  if (value !== undefined) setValue(select, value);
}

/** An upload button. `extra` can add details to the address, or throw if the file is no good. */
function uploadButton(text, accept, query, extra = async () => '') {
  const input = h('input', { type: 'file', accept, onchange: async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    try {
      const address = `/api/upload?${query}${await extra(file)}`;
      const type = /^(image|audio)\//.test(file.type) ? file.type : `${accept.split('/')[0]}/unknown`;
      const response = await fetch(address, { method: 'POST', headers: { 'content-type': type }, body: file });
      if (!response.ok) throw new Error((await response.json()).error);
      toast('Saved');
    } catch (error) {
      toast(error.message, true);
    }
  } });
  return h('label', { className: 'file' }, text, input);
}
const IMAGES = 'image/png,image/gif,image/webp,image/jpeg';

const pair = (label, ...controls) => h('label', { className: 'pair' }, h('span', { textContent: label }), ...controls);

/** A slider with a number box next to it. onInput runs while dragging. */
function slider({ min, max, step = 1 }, onInput) {
  const range = h('input', { type: 'range', min, max, step });
  const number = h('input', { type: 'number', min, max, step });
  range.oninput = () => { number.value = range.value; onInput(Number(range.value)); };
  number.oninput = () => {
    if (number.value === '' || !number.checkValidity()) return;
    range.value = number.value;
    onInput(Number(number.value));
  };
  return {
    element: h('span', { className: 'slide' }, range, number),
    set(value) {
      if (document.activeElement !== number) setValue(range, value);
      if (document.activeElement !== range) setValue(number, value);
    },
  };
}

// ------------------------------------------------------------------ the alert's look

let pending = {}; // changes the bot hasn't confirmed yet, so sliders and the preview never jump back
let sendTimer = 0;
const currentLook = () => ({ ...state.settings.look, ...pending });

function changeLook(patch) {
  Object.assign(pending, patch);
  preview()?.setLook(currentLook());
  sendTimer ||= setTimeout(async () => {
    sendTimer = 0;
    const sent = { ...pending };
    await run('updateSettings', { patch: { look: sent } });
    // Whatever the bot settled on is the truth, unless it has been changed again since.
    setTimeout(() => {
      for (const key of Object.keys(sent)) if (pending[key] === sent[key]) delete pending[key];
      render();
    }, 300);
  }, 120);
}

const PLAIN = { boxOpacity: 0, borderWidth: 0, boxPadding: 0 };
const PRESETS = {
  Card: { boxColor: '#17132e', boxOpacity: 88, boxRadius: 14, boxPadding: 26, borderWidth: 0, outlineWidth: 0, titleColor: '#ffc53d', messageColor: '#ffffff', font: 'Bahnschrift', weight: 700, uppercase: false, align: 'center' },
  Outlined: { ...PLAIN, outlineWidth: 5, outlineColor: '#000000', titleColor: '#ffe066', messageColor: '#ffffff', font: 'Arial Black', weight: 900, uppercase: false, align: 'center' },
  Caption: { boxColor: '#000000', boxOpacity: 72, boxRadius: 0, boxPadding: 18, borderWidth: 0, outlineWidth: 0, titleColor: '#cfd3da', messageColor: '#ffffff', font: 'Segoe UI', weight: 600, uppercase: false, align: 'left' },
  Comic: { boxColor: '#ffffff', boxOpacity: 100, boxRadius: 34, boxPadding: 26, borderWidth: 7, borderColor: '#111111', outlineWidth: 0, titleColor: '#d6336c', messageColor: '#111111', font: 'Comic Sans MS', weight: 700, uppercase: false, align: 'center' },
  Loud: { ...PLAIN, outlineWidth: 7, outlineColor: '#1a0033', titleColor: '#53f3ff', messageColor: '#ff5fd2', font: 'Impact', weight: 400, uppercase: true, align: 'center' },
};

const CONTROLS = [
  ['Image', [
    ['image'],
    ['imageSize', 'Size', { min: 40, max: 1080, step: 10 }],
    ['motion', 'While talking', [['bob', 'Bobs up and down'], ['squash', 'Stretches'], ['grow', 'Grows'], ['shake', 'Shakes'], ['none', 'Stays still']]],
    ['motionAmount', 'How much', { min: 0, max: 300, step: 5 }],
    ['layout', 'Image goes', [['above', 'Above the text'], ['below', 'Below the text'], ['left', 'Left of the text'], ['right', 'Right of the text']]],
  ]],
  ['Text', [
    ['title', 'Top line', 'text'],
    ['templateHelp'],
    ['showMessage', "Show what's being said", 'check'],
    ['reveal', 'Words appear', [['all', 'All at once'], ['words', "As they're spoken"]]],
    ['font', 'Font', 'font'],
    ['weight', 'Thickness', { min: 100, max: 900, step: 100 }],
    ['uppercase', 'All capitals', 'check'],
    ['titleSize', 'Top line size', { min: 10, max: 200 }],
    ['messageSize', 'Message size', { min: 10, max: 200 }],
    ['titleColor', 'Top line color', 'color'],
    ['messageColor', 'Message color', 'color'],
    ['outlineWidth', 'Outline', { min: 0, max: 30 }],
    ['outlineColor', 'Outline color', 'color'],
    ['align', 'Line up', [['left', 'Left'], ['center', 'Center'], ['right', 'Right']]],
  ]],
  ['Box', [
    ['boxColor', 'Color', 'color'],
    ['boxOpacity', 'Solidness', { min: 0, max: 100 }],
    ['boxRadius', 'Round corners', { min: 0, max: 200 }],
    ['boxPadding', 'Space inside', { min: 0, max: 200 }],
    ['borderWidth', 'Border', { min: 0, max: 40 }],
    ['borderColor', 'Border color', 'color'],
    ['width', 'Widest', { min: 200, max: 1920, step: 10 }],
  ]],
  ['Position', [
    ['x', 'Across', { min: 0, max: 100, step: 0.5 }],
    ['y', 'Down', { min: 0, max: 100, step: 0.5 }],
  ]],
  ['Coming and going', [
    ['enter', 'Appears', [['pop', 'Pops in'], ['fade', 'Fades in'], ['up', 'Slides up'], ['down', 'Slides down'], ['left', 'Slides left'], ['right', 'Slides right'], ['none', 'Instantly']]],
    ['enterMs', 'Takes (ms)', { min: 0, max: 3000, step: 50 }],
    ['staySeconds', 'Stays after (s)', { min: 0, max: 30, step: 0.5 }],
  ]],
  ['Alert sound', [
    ['sound', 'Before the voice', [['none', 'No sound'], ['ding', 'Ding'], ['custom', 'Your own sound']]],
    ['soundFile'],
    ['soundVolume', 'Sound volume', { min: 0, max: 1, step: 0.05 }],
  ]],
];

const lookSetters = [];
function lookControl([key, label, kind]) {
  if (key === 'image') {
    const thumb = h('img', { className: 'thumb', alt: 'Your image' });
    const remove = h('button', { textContent: 'Remove', onclick: () => run('removeFile', { from: 'image' }) });
    const help = h('p', { className: 'help', textContent: 'Add a picture or GIF that moves while the voice talks. PNGs with a see-through background look best.' });
    lookSetters.push(({ image }) => {
      thumb.hidden = remove.hidden = !image;
      help.hidden = Boolean(image);
      if (image && thumb.dataset.file !== image) thumb.src = `/files/${(thumb.dataset.file = image)}`;
    });
    return h('div', { className: 'field' }, help, h('div', { className: 'row' }, thumb, uploadButton('Upload an image', IMAGES, 'to=image'), remove));
  }
  if (key === 'soundFile') {
    const remove = h('button', { textContent: 'Remove', onclick: () => run('removeFile', { from: 'sound' }) });
    const upload = uploadButton('Upload a sound', 'audio/*', 'to=sound', async (file) => {
      const ms = await link.measure(file).catch(() => { throw new Error('Use an MP3, WAV or OGG sound.'); });
      if (ms > 10_000) toast('Only the first 10 seconds will play.');
      return `&ms=${Math.round(Math.min(ms, 10_000))}`;
    });
    const row = h('div', { className: 'row' }, upload, remove);
    lookSetters.push(({ sound, soundFile }) => {
      row.hidden = sound !== 'custom';
      remove.hidden = !soundFile;
    });
    return row;
  }
  if (key === 'templateHelp') return h('p', { className: 'help' }, 'Use ', h('code', { textContent: '{name}' }), ', ', h('code', { textContent: '{bits}' }), ' or your own words. Leave it empty to hide it.');
  const change = (value) => changeLook({ [key]: value });
  if (kind === 'check') {
    const box = h('input', { type: 'checkbox', onchange: () => change(box.checked) });
    lookSetters.push((look) => (box.checked = look[key]));
    return h('label', { className: 'check' }, box, label);
  }
  if (Array.isArray(kind)) {
    const select = h('select', { onchange: () => { change(select.value); select.blur(); } });
    fillSelect(select, kind);
    lookSetters.push((look) => setValue(select, look[key]));
    return pair(label, select);
  }
  if (typeof kind === 'object') {
    const control = slider(kind, change);
    lookSetters.push((look) => control.set(look[key]));
    return pair(label, control.element);
  }
  const input = h('input', kind === 'color' ? { type: 'color' } : { spellcheck: false });
  if (kind === 'font') input.setAttribute('list', 'fonts');
  input.oninput = () => change(input.value);
  lookSetters.push((look) => setValue(input, look[key]));
  return pair(label, input);
}

function buildLook() {
  const css = h('textarea', { className: 'code', rows: 5, spellcheck: false, placeholder: '.message { text-shadow: 4px 4px #000; }', oninput: () => changeLook({ css: css.value }) });
  lookSetters.push((look) => setValue(css, look.css));
  let sure = 0;
  const reset = h('button', { textContent: 'Reset the look', onclick: async () => {
    if (Date.now() - sure > 4000) {
      sure = Date.now();
      reset.textContent = 'Click again to reset';
      setTimeout(() => (reset.textContent = 'Reset the look'), 4000);
      return;
    }
    sure = 0;
    pending = {};
    if (await run('resetLook', {}, 'Look reset')) reset.textContent = 'Reset the look';
  } });
  $('look').append(
    h('section', {}, h('h3', { textContent: 'Start from' }), h('div', { className: 'presets' },
      ...Object.entries(PRESETS).map(([name, patch]) => h('button', { textContent: name, onclick: () => { changeLook(patch); render(); } })))),
    ...CONTROLS.map(([title, controls]) => h('section', {}, h('h3', { textContent: title }), ...controls.map(lookControl))),
    h('section', {}, h('h3', { textContent: 'Custom CSS' }),
      h('p', { className: 'help' }, 'For anything else. The parts are ', ...['.alert', '.image', '.box', '.title', '.message'].flatMap((c, i) => [i ? ', ' : '', h('code', { textContent: c })]), '.'),
      css, h('div', {}, reset)),
  );
}

// ------------------------------------------------------------------ preview

const preview = () => $('preview').contentWindow?.alertView ?? null;
const sampleCheer = () => {
  const { name, bits, text } = $('testCheer').elements;
  return { name: name.value || 'test_viewer', bits: Number(bits.value) || 300, text: stripTags(text.value), title: null, image: state.voices.find((v) => v.id === state.settings.cheers.voiceId)?.image ?? '' };
};
let performing = false;
/** Between cheers the preview shows a sample, so there's always something to adjust. */
function showSample() {
  performing = false;
  const signature = JSON.stringify(sampleCheer());
  if (showSample.last === signature) return;
  showSample.last = signature;
  preview()?.show(sampleCheer());
}
function startPreview() {
  if (!state || !preview()) return;
  preview().setLook(currentLook());
  showSample.last = '';
  showSample();
}
$('preview').addEventListener('load', () => {
  if (preview()) startPreview();
  else $('preview').contentWindow.addEventListener('alertready', startPreview);
});
$('testCheer').addEventListener('input', () => performing || showSample());

$('behind').value = localStorage.getItem('behind') ?? 'game';
$('behind').onchange = () => {
  $('monitor').dataset.behind = $('behind').value;
  localStorage.setItem('behind', $('behind').value);
};
$('behind').onchange();

let drag = null;
const clamp = (value) => Math.min(100, Math.max(0, value));
/** Where the alert goes when moved by some preview pixels. It only has the room its own size leaves. */
function moved({ look, alert }, dx, dy) {
  const box = $('grab').getBoundingClientRect();
  const along = (start, delta, total, own) => (total - own > 4 ? clamp(start + (delta / (total - own)) * 100) : start);
  const snap = (value) => (Math.abs(value - 50) < 1.2 ? 50 : Math.round(value * 10) / 10);
  return { x: snap(along(look.x, dx, box.width, alert.width)), y: snap(along(look.y, dy, box.height, alert.height)) };
}
const grabbed = () => ({ look: currentLook(), alert: preview().element.getBoundingClientRect() });
$('grab').onpointerdown = (event) => {
  if (!state || !preview()) return;
  $('grab').setPointerCapture(event.pointerId);
  $('grab').classList.add('moving');
  drag = { ...grabbed(), x: event.clientX, y: event.clientY };
};
$('grab').onpointermove = (event) => {
  if (!drag) return;
  changeLook(moved(drag, event.clientX - drag.x, event.clientY - drag.y));
  render();
};
$('grab').onpointerup = $('grab').onpointercancel = () => {
  drag = null;
  $('grab').classList.remove('moving');
};
$('grab').onkeydown = (event) => {
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
  if (!step || !state) return;
  event.preventDefault();
  const { x, y } = currentLook();
  const size = event.shiftKey ? 5 : 1;
  changeLook({ x: clamp(x + step[0] * size), y: clamp(y + step[1] * size) });
  render();
};

// ------------------------------------------------------------------ voices

const voiceKey = (voice) => `${voice.provider}:${voice.id}`;
function parseVoice(key) {
  const split = key.indexOf(':');
  return { provider: key.slice(0, split), id: key.slice(split + 1) };
}

function voiceGroups() {
  const { elevenlabs, windows } = state.status;
  return [
    ['Your ElevenLabs voices', 'elevenlabs', elevenlabs.voices.filter((v) => v.own)],
    ['ElevenLabs default voices', 'elevenlabs', elevenlabs.voices.filter((v) => !v.own)],
    ['Speaker.bot', 'speakerbot', state.settings.speakerbot.aliases.map((name) => ({ id: name, name }))],
    ['Windows', 'windows', [{ id: '', name: 'Windows default' }, ...windows.voices.map((v) => ({ id: v.id, name: v.name }))]],
  ].filter(([, , voices]) => voices.length);
}

function describeVoice(voice) {
  for (const [, provider, voices] of voiceGroups()) {
    const found = provider === voice.provider && voices.find((v) => v.id === voice.id);
    if (found) return found.name;
  }
  return voice.provider === 'elevenlabs' ? `ElevenLabs voice ${voice.id}` : `${voice.id.replace(/^\w+:/, '')} (not available)`;
}

function fillVoices(select, voice) {
  if (document.activeElement === select) return;
  const groups = voiceGroups();
  const current = voiceKey(voice);
  const signature = JSON.stringify([groups, current]);
  if (select.signature === signature) return;
  select.signature = signature;
  select.replaceChildren(...groups.map(([label, provider, voices]) =>
    h('optgroup', { label }, ...voices.map((v) => h('option', { value: `${provider}:${v.id}`, textContent: v.name })))));
  if (![...select.options].some((o) => o.value === current)) select.prepend(h('option', { value: current, textContent: describeVoice(voice) }));
  select.value = current;
}

const EFFECTS = [['none', 'None'], ['echo', 'Echo'], ['cave', 'Cave'], ['radio', 'Radio'], ['robot', 'Robot']];

function createVoice(id) {
  const update = (patch, done) => run('updateVoice', { voiceId: id, patch }, done);
  const saved = () => state.voices.find((v) => v.id === id);
  const timers = {};
  const soon = (key) => (value) => {
    clearTimeout(timers[key]);
    timers[key] = setTimeout(() => update({ [key]: value }), 250);
  };
  const choose = (key, read = (v) => v) => {
    const select = h('select', { onchange: () => { update({ [key]: read(select.value) }); select.blur(); } });
    return select;
  };
  const view = {
    who: h('span', { className: 'who' }),
    keys: h('span', { className: 'keys' }),
    which: h('span', { className: 'which' }),
    voice: choose('voice', parseVoice),
    style: choose('style'),
    effect: choose('effect'),
    speed: slider({ min: 0.5, max: 2, step: 0.05 }, soon('speed')),
    pitch: slider({ min: 0.5, max: 2, step: 0.05 }, soon('pitch')),
    volume: slider({ min: 0, max: 2, step: 0.05 }, soon('volume')),
    phrases: h('input', { spellcheck: false, autocomplete: 'off', placeholder: 'goblin, evil goblin', onchange: async () => {
      const phrases = view.phrases.value.split(/[,\]]/); // "[one] [two]" works as well as "one, two"
      if (!(await update({ phrases }, 'Key words saved'))) view.phrases.value = saved().phrases.join(', ');
    } }),
    name: h('input', { spellcheck: false, maxLength: 40, onchange: async () => {
      if (!(await update({ name: view.name.value }, 'Saved'))) view.name.value = saved().name;
    } }),
    minBits: h('input', { type: 'number', min: 1, max: 1_000_000, onchange: () => update({ minBits: Number(view.minBits.value) }, 'Saved') }),
    pasted: h('input', { placeholder: 'Paste a voice ID', spellcheck: false, onchange: async () => {
      const value = view.pasted.value.trim();
      if (value && (await update({ voice: { provider: 'elevenlabs', id: value } }, 'Voice saved'))) view.pasted.value = '';
    } }),
    thumb: h('img', { className: 'thumb', alt: "This voice's image" }),
    removeImage: h('button', { textContent: 'Remove image', onclick: () => run('removeFile', { from: 'voice', voiceId: id }) }),
    remove: h('button', { textContent: 'Remove this voice', onclick: () => run('removeVoice', { voiceId: id }) }),
  };
  view.keyWordRows = [
    pair('Key words', view.phrases),
    h('p', { className: 'help', textContent: 'What viewers type in square brackets to switch to this voice. Separate them with commas.' }),
    pair('Bits needed', view.minBits),
  ];
  view.pastedRow = pair('ElevenLabs ID', view.pasted);
  view.onlyOurs = h('p', { className: 'help', textContent: 'Speaker.bot plays its own sound, so change its speed, pitch and effects there.' });
  view.sound = [pair('Style', view.style), pair('Effect', view.effect), pair('Speed', view.speed.element), pair('Pitch', view.pitch.element), pair('Volume', view.volume.element)];
  view.element = h('details', { className: 'voice' },
    h('summary', {}, h('span', { className: 'about' }, view.who, view.keys, view.which), h('button', { type: 'button', textContent: 'Test', onclick: (event) => { event.preventDefault(); run('testVoice', { voiceId: id }); } })),
    h('div', {},
      pair('Name', view.name), ...view.keyWordRows, pair('Voice', view.voice), view.pastedRow, view.onlyOurs, ...view.sound,
      h('div', { className: 'row' }, view.thumb, uploadButton('Its own image', IMAGES, `to=voice&voice=${id}`), view.removeImage),
      h('div', {}, view.remove)));
  fillSelect(view.effect, EFFECTS);
  $('voiceList').append(view.element);
  return view;
}

function renderVoices() {
  const ids = new Set(state.voices.map((v) => v.id));
  for (const [id, view] of voiceViews) {
    if (ids.has(id)) continue;
    view.element.remove();
    voiceViews.delete(id);
  }
  const { keyWords, voiceId, minBits } = state.settings.cheers;
  for (const voice of state.voices) {
    let view = voiceViews.get(voice.id);
    if (!view) {
      voiceViews.set(voice.id, (view = createVoice(voice.id)));
      view.element.open = state.voices.length === 1 || voiceViews.size > 1 && renderVoices.done;
    }
    const isSpeakerBot = voice.voice.provider === 'speakerbot';
    view.who.textContent = voice.name;
    view.keys.textContent = keyWords ? voice.phrases.map((phrase) => `[${phrase}]`).join(' ') : '';
    view.which.textContent = describeVoice(voice.voice) + (voice.id === voiceId ? ', used for cheers' : '');
    view.removeImage.hidden = view.thumb.hidden = !voice.image;
    if (voice.image && view.thumb.dataset.file !== voice.image) view.thumb.src = `/files/${(view.thumb.dataset.file = voice.image)}`;
    view.remove.disabled = state.voices.length <= 1;
    for (const row of view.keyWordRows) row.hidden = !keyWords;
    view.pastedRow.hidden = !state.settings.elevenlabs.hasKey;
    view.onlyOurs.hidden = !isSpeakerBot;
    for (const row of view.sound) row.hidden = isSpeakerBot;
    fillVoices(view.voice, voice.voice);
    fillSelect(view.style, [['', 'Normal'], ['random', 'Random every time'], ...state.styles.map((s) => [s.id, s.label])], voice.style);
    setValue(view.effect, voice.effect);
    for (const key of ['speed', 'pitch', 'volume']) view[key].set(voice[key]);
    setValue(view.name, voice.name);
    setValue(view.phrases, voice.phrases.join(', '));
    setValue(view.minBits, voice.minBits);
  }
  renderVoices.done = true;
  fillSelect($('cheerVoice'), [...state.voices.map((v) => [String(v.id), v.name]), ['0', 'A random one each time']], String(voiceId));
  const examples = state.voices.filter((v) => v.phrases.length).slice(0, 2).map((v, index) => `[${v.phrases[0]}] ${['hello', 'goodbye'][index]}`);
  $('keyWordHelp').replaceChildren(...(keyWords
    ? ['Everything after a key word is read in that voice, until the next one. Text before the first one uses your voice for cheers.',
      ...(examples.length ? [' For example: ', h('code', { textContent: `Cheer${minBits} ${examples.join(' ')}` })] : [])]
    : ['Every cheer is read in your voice for cheers, which you pick under the preview.']));
  $('addVoice').disabled = state.voices.length >= state.maxVoices;
}

// ------------------------------------------------------------------ everything else

function renderStatuses() {
  const { twitch, elevenlabs, speakerbot } = state.status;
  const { channel } = state.settings;
  const items = [
    [online ? twitch.state : 'error', !online ? 'Bot is not running' : {
      off: 'No Twitch channel yet', connecting: `Connecting to ${channel}`, connected: `Reading ${channel}`, error: `Can't read ${channel}`,
    }[twitch.state]],
    [online && state.overlayOpen ? 'connected' : 'off', state.overlayOpen ? 'OBS overlay is open' : 'OBS overlay is closed'],
  ];
  if (state.settings.elevenlabs.hasKey) {
    const left = elevenlabs.credits && `, ${Math.max(0, elevenlabs.credits.limit - elevenlabs.credits.used).toLocaleString()} credits left`;
    items.push([elevenlabs.state, `ElevenLabs${left || ''}`]);
  }
  if (state.settings.speakerbot.aliases.length) items.push([speakerbot.state, 'Speaker.bot']);
  $('statuses').replaceChildren(...items.map(([className, textContent]) => h('li', { className, textContent })));
}

function renderNotice() {
  const { output } = state.settings.audio;
  let text = '';
  if (!online) text = 'Lost the connection to the bot. Check that the Cheer TTS window is still open.';
  else if (state.waiting && output === 'overlay') text = 'Cheers are waiting for OBS. Open it, or change where sound plays in Setup.';
  else if (!soundReady && output !== 'overlay' && (state.waiting || output === 'dashboard' || !state.overlayOpen)) text = 'Click anywhere on this page to turn on sound.';
  else if (state.paused) text = 'Paused. New cheers wait in the queue until you resume.';
  else if (state.muted) text = 'Muted. Cheers are shown without sound.';
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

/** Rebuilds a list only when it changed, so scrolling and clicking in it aren't interrupted. */
function fillList(list, items, build, empty) {
  const signature = JSON.stringify(items);
  if (list.signature === signature || list.contains(document.querySelector('.editing'))) return;
  list.signature = signature;
  list.replaceChildren(...(items.length ? items.map(build) : [h('li', { className: 'empty', textContent: empty })]));
}

const gemColor = (bits) => (bits >= 10_000 ? '#ff4b3e' : bits >= 5000 ? '#2ea8ff' : bits >= 1000 ? '#1fd1b4' : bits >= 100 ? '#c07bff' : '#b9bcc9');
function cheerText(cheer) {
  const amount = h('span', { className: 'amount', textContent: cheer.bits.toLocaleString() });
  amount.style.setProperty('--gem', gemColor(cheer.bits));
  return h('div', {}, h('b', { textContent: cheer.name }), ...(cheer.bits ? [amount] : []), ` ${cheer.text}`, ...(cheer.note ? [h('small', { textContent: cheer.note })] : []));
}

function editRow(row, item) {
  const input = h('input', { value: item.text, maxLength: 500 });
  const close = () => {
    row.classList.remove('editing');
    $('queue').signature = '';
    render();
  };
  const save = async () => {
    if (await run('editCheer', { id: item.id, text: input.value }, 'Changed')) close();
  };
  input.onkeydown = (event) => (event.key === 'Enter' ? save() : event.key === 'Escape' && close());
  row.classList.add('editing');
  row.replaceChildren(input, h('span', { className: 'buttons' }, h('button', { className: 'primary', textContent: 'Save', onclick: save }), h('button', { textContent: 'Cancel', onclick: close })));
  input.focus();
}

function renderLists() {
  const upNext = [...(state.current ? [{ ...state.current, now: true }] : []), ...state.queue];
  fillList($('queue'), upNext, (item) => {
    const row = h('li', { className: item.now ? 'now' : '' }, cheerText(item));
    if (!item.now) {
      row.append(h('span', { className: 'buttons' },
        h('button', { textContent: 'Edit', onclick: () => editRow(row, item) }),
        h('button', { textContent: 'Remove', onclick: () => run('removeCheer', { id: item.id }) })));
    }
    return row;
  }, 'Cheers waiting to be read line up here. You can edit or remove them first.');
  fillList($('recent'), state.recent, (cheer) => h('li', {}, cheerText(cheer),
    h('button', { textContent: cheer.note ? 'Play anyway' : 'Play again', onclick: () => run('replay', { id: cheer.id }) })),
  'Cheers show up here so you can play them again.');
  fillList($('log'), state.log, (entry) => h('li', { className: entry.kind },
    h('time', { textContent: new Date(entry.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }),
    entry.times > 1 ? `${entry.text} (${entry.times} times)` : entry.text), 'Problems show up here.');
}

function setState(element, status, text) {
  element.className = `state ${status}`;
  element.textContent = text;
}

function renderSetup() {
  const { settings, status } = state;
  for (const field of document.querySelectorAll('[data-setting]')) {
    if (field.id === 'model') continue;
    const value = field.dataset.setting.split('.').reduce((object, key) => object[key], settings);
    if (field.type === 'checkbox') field.checked = value;
    else setValue(field, field.dataset.kind === 'lines' ? value.join('\n') : value);
  }
  const { channel } = $('channelForm').elements;
  if (!channel.dataset.touched) setValue(channel, settings.channel);
  setState($('channelState'), status.twitch.state, status.twitch.error || (status.twitch.state === 'connected' ? `Connected. Reading chat in ${settings.channel}.` : status.twitch.state === 'connecting' ? 'Connecting' : ''));

  setState($('overlayState'), state.overlayOpen ? 'connected' : '', state.overlayOpen ? 'The overlay is open in OBS and ready.' : "The overlay isn't open in OBS yet.");
  $('showFile').hidden = !state.overlayFile;
  const { obs } = status;
  const scenes = obs.state === 'connected' ? obs.scenes : [];
  $('obsForm').elements.password.placeholder = settings.obs.hasPassword ? 'Password saved' : 'Server password';
  $('obsOff').hidden = !settings.obs.enabled;
  setState($('obsState'), obs.error ? 'error' : obs.state, obs.error || (obs.state === 'connected' ? (obs.added ? 'Connected. The overlay is in OBS.' : 'Connected. Choose a scene to add the overlay to.') : ''));
  $('obsAdd').hidden = !scenes.length;
  if (scenes.length) {
    const kept = $('obsScene').value;
    fillSelect($('obsScene'), scenes.map((name) => [name, name]), scenes.includes(kept) ? kept : obs.currentScene);
  }

  const { hasKey, keyHint, model } = settings.elevenlabs;
  $('keyForm').elements.apiKey.placeholder = hasKey ? `Key ending in ${keyHint} is saved` : 'Paste your API key';
  $('keyExtras').hidden = !hasKey;
  const eleven = status.elevenlabs;
  setState($('elevenState'), eleven.error ? 'error' : eleven.state,
    eleven.error || (eleven.state === 'connected' ? `Connected. Found ${eleven.voices.length} voices.` : eleven.state === 'connecting' ? 'Loading your voices' : ''));
  fillSelect($('model'), eleven.models.map((m) => [m.id, m.name]), model);
  setState($('speakerState'), status.speakerbot.error ? 'error' : status.speakerbot.state,
    status.speakerbot.error || (status.speakerbot.state === 'connected' ? 'Connected to Speaker.bot.' : ''));

  if ($('fonts').childElementCount !== state.fonts.length) $('fonts').replaceChildren(...state.fonts.map((value) => h('option', { value })));
}

function render() {
  if (!state) return;
  const look = currentLook();
  lookSetters.forEach((set) => set(look));
  preview()?.setLook(look);
  if (!performing) showSample();
  renderStatuses();
  renderNotice();
  renderLists();
  renderVoices();
  renderSetup();
  const { on } = state.settings.cheers;
  $('onOff').setAttribute('aria-checked', on);
  $('onOff').textContent = on ? 'TTS is on' : 'TTS is off';
  $('pause').textContent = state.paused ? 'Resume' : 'Pause';
  $('pause').setAttribute('aria-pressed', state.paused);
  $('mute').textContent = state.muted ? 'Unmute' : 'Mute';
  $('mute').setAttribute('aria-pressed', state.muted);
  $('skip').disabled = !state.current;
  $('clear').disabled = !state.current && !state.queue.length;
}

// ------------------------------------------------------------------ buttons and forms

const tabs = [...document.querySelectorAll('[role=tab]')];
function openTab(tab) {
  for (const other of tabs) {
    const selected = other === tab;
    other.setAttribute('aria-selected', selected);
    other.tabIndex = selected ? 0 : -1;
    $(other.getAttribute('aria-controls')).hidden = !selected;
  }
}
for (const [index, tab] of tabs.entries()) {
  tab.onclick = () => openTab(tab);
  tab.onkeydown = (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    openTab(next);
    next.focus();
  };
}

$('onOff').onclick = () => run('updateSettings', { patch: { cheers: { on: !state.settings.cheers.on } } });
$('pause').onclick = () => run('setPaused', { paused: !state.paused });
$('mute').onclick = () => run('setMuted', { muted: !state.muted });
$('skip').onclick = () => run('skip');
$('clear').onclick = () => run('clearQueue');
$('addVoice').onclick = () => run('addVoice');
$('cheerVoice').onchange = () => { run('updateSettings', { patch: { cheers: { voiceId: Number($('cheerVoice').value) } } }); $('cheerVoice').blur(); };
$('refreshVoices').onclick = () => run('refreshVoices', {}, 'Voices reloaded');
$('removeKey').onclick = () => run('updateSettings', { patch: { elevenlabs: { apiKey: '' } } }, 'Key removed');
$('showFile').onclick = () => run('showOverlayFile');
$('copyUrl').onclick = async () => {
  try {
    await navigator.clipboard.writeText(state.overlayUrl);
    toast('Copied. Paste it into a new Browser source in OBS.');
  } catch {
    toast(state.overlayUrl);
  }
};
$('obsOff').onclick = () => run('disconnectObs');
$('obsInstall').onclick = () => run('addToObs', { scene: $('obsScene').value }, `Added to ${$('obsScene').value}`);

$('testCheer').onsubmit = (event) => {
  event.preventDefault();
  const { name, bits, text } = event.target.elements;
  run('testCheer', { name: name.value, bits: bits.value, text: text.value });
};
$('channelForm').elements.channel.oninput = (event) => (event.target.dataset.touched = '1');
$('channelForm').onsubmit = async (event) => {
  event.preventDefault();
  const { channel } = event.target.elements;
  if (await run('updateSettings', { patch: { channel: channel.value } })) {
    delete channel.dataset.touched;
    channel.blur();
    render();
  }
};
$('keyForm').onsubmit = async (event) => {
  event.preventDefault();
  const { apiKey } = event.target.elements;
  if (!apiKey.value.trim()) return toast('Paste your API key first.', true);
  if (await run('updateSettings', { patch: { elevenlabs: { apiKey: apiKey.value } } }, 'Key saved')) apiKey.value = '';
};
$('obsForm').onsubmit = async (event) => {
  event.preventDefault();
  const { password } = event.target.elements;
  if (await run('connectObs', { password: password.value })) password.value = '';
};

for (const field of document.querySelectorAll('[data-setting]')) {
  field.addEventListener('change', async () => {
    const value = field.type === 'checkbox' ? field.checked
      : field.dataset.kind === 'number' ? Number(field.value)
      : field.dataset.kind === 'lines' ? field.value.split('\n') : field.value;
    const patch = field.dataset.setting.split('.').reduceRight((inner, key) => ({ [key]: inner }), value);
    if (field.tagName === 'SELECT') field.blur();
    await run('updateSettings', { patch }, 'Saved');
    if (document.activeElement !== field) render();
  });
}

// ------------------------------------------------------------------ start

buildLook();
openTab($('tab-look'));

const link = connect('dashboard', {
  onState(next) {
    const first = !state;
    state = next;
    if (first) {
      if (!state.settings.channel) openTab($('tab-setup'));
      startPreview();
    }
    render();
  },
  onOnline(value) {
    online = value;
    render();
  },
  onReady(value) {
    soundReady = value;
    render();
  },
  onSpeak(event) {
    performing = true;
    showSample.last = '';
    preview()?.show(event);
  },
  onPart: (event) => preview()?.changeVoice(event),
  onEnd({ cut }) {
    preview()?.hideAfter(cut ? 0 : state.settings.look.staySeconds, showSample);
  },
});

function frame(now) {
  preview()?.frame(performing ? link.now() : { level: 0, progress: 1 }, now);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
