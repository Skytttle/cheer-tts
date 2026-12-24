import { action, connect } from '/link.js';
import { Puppet } from '/puppet.js';

const $ = (id) => document.getElementById(id);
const views = new Map(); // slot id -> its controls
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
  // Inside the settings dialog, or the dialog would cover it.
  ($('settings').open ? $('settings') : document.body).append($('toast'));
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

// ------------------------------------------------------------------ voice menus

const voiceKey = (voice) => `${voice.provider}:${voice.id}`;
function parseVoice(key) {
  const split = key.indexOf(':');
  return { provider: key.slice(0, split), id: key.slice(split + 1) };
}

let freeVoices = [];
function loadFreeVoices() {
  freeVoices = speechSynthesis.getVoices().map((v) => ({ id: v.voiceURI, name: v.name.replace(/^Microsoft /, '') }));
  render();
}
speechSynthesis.addEventListener('voiceschanged', loadFreeVoices);

function fillVoices(select, voice) {
  if (document.activeElement === select) return;
  const eleven = state.status.elevenlabs.voices;
  const groups = [
    ['Your ElevenLabs voices', 'elevenlabs', eleven.filter((v) => v.own)],
    ['ElevenLabs default voices', 'elevenlabs', eleven.filter((v) => !v.own)],
    ['Speaker.bot', 'speakerbot', state.settings.speakerbot.aliases.map((name) => ({ id: name, name }))],
    ['Free voices', 'browser', [{ id: '', name: 'Computer default' }, ...freeVoices]],
  ];
  const current = voiceKey(voice);
  const signature = JSON.stringify([groups, current]);
  if (select.signature === signature) return;
  select.signature = signature;
  select.replaceChildren(
    ...groups.filter(([, , voices]) => voices.length).map(([label, provider, voices]) =>
      h('optgroup', { label }, ...voices.map((v) => h('option', { value: `${provider}:${v.id}`, textContent: v.name })))),
  );
  if (![...select.options].some((o) => o.value === current)) {
    const name = voice.provider === 'elevenlabs' ? `ElevenLabs voice ${voice.id}` : `${voice.id} (not available)`;
    select.prepend(h('option', { value: current, textContent: name }));
  }
  select.value = current;
}

function fillStyles(select, value, voice) {
  if (!select.options.length) {
    select.append(
      h('option', { value: '', textContent: 'Normal' }),
      h('option', { value: 'random', textContent: 'Random every time' }),
      ...state.styles.map((s) => h('option', { value: s.id, textContent: s.label })),
    );
  }
  setValue(select, value);
  select.disabled = voice.provider === 'speakerbot';
  select.title = select.disabled ? "Speaker.bot voices don't have styles" : '';
}

// ------------------------------------------------------------------ players

function createPlayer(id) {
  const update = (patch, done) => run('updateSlot', { slotId: id, patch }, done);
  const puppet = new Puppet();
  const who = h('div', { className: 'who' });
  const last = h('div', { className: 'last' });
  const pick = h('button', { className: 'pick', onclick: () => run('pick', { slotId: id }) });

  const name = h('input', { placeholder: 'Or type a username', autocomplete: 'off', ariaLabel: `Username for player ${id}` });
  name.setAttribute('list', 'recent');
  const choose = h('form', { className: 'row', onsubmit: async (e) => {
    e.preventDefault();
    if (await run('choose', { slotId: id, name: name.value })) name.value = '';
  } }, name, h('button', { textContent: 'Choose' }));

  const voice = h('select', { onchange: () => { update({ voice: parseVoice(voice.value) }); voice.blur(); } });
  const style = h('select', { onchange: () => { update({ style: style.value }); style.blur(); } });
  const ttsOn = h('input', { type: 'checkbox', onchange: () => update({ ttsOn: ttsOn.checked }) });
  const remove = h('button', { textContent: 'Remove player', onclick: () => run('removePlayer', { slotId: id }) });

  const keyword = h('input', { spellcheck: false, onchange: async () => {
    if (!(await update({ keyword: keyword.value }, 'Saved'))) keyword.value = state.slots.find((s) => s.id === id).keyword;
  } });
  const color = h('input', { type: 'color', className: 'color-input', onchange: () => update({ color: color.value }) });
  const upload = h('input', { type: 'file', accept: 'image/png,image/gif,image/webp,image/jpeg', onchange: async () => {
    const file = upload.files[0];
    upload.value = '';
    if (!file) return;
    try {
      const response = await fetch(`/api/image?slot=${id}`, { method: 'POST', headers: { 'content-type': file.type || 'image/unknown' }, body: file });
      if (!response.ok) throw new Error((await response.json()).error);
      toast('Image saved');
    } catch (error) {
      toast(error.message, true);
    }
  } });
  const removeImage = h('button', { textContent: 'Use the puppet', onclick: () => run('removeImage', { slotId: id }) });
  const voiceId = h('input', { placeholder: 'Paste a voice ID', spellcheck: false, onchange: async () => {
    const pasted = voiceId.value.trim();
    if (pasted && (await update({ voice: { provider: 'elevenlabs', id: pasted } }, 'Voice saved'))) voiceId.value = '';
  } });

  const element = h('article', { className: 'player' },
    h('div', { className: 'window' }, puppet.element),
    h('div', { className: 'controls' },
      who, last, pick, choose,
      h('label', { className: 'pair' }, 'Voice', h('span', { className: 'row' }, voice, h('button', { type: 'button', textContent: 'Test', onclick: () => run('testVoice', { slotId: id }) }))),
      h('label', { className: 'pair' }, 'Style', style),
      h('div', { className: 'row spread' }, h('label', { className: 'check' }, ttsOn, 'Read aloud'), remove),
      h('details', {}, h('summary', { textContent: 'Customize' }), h('div', {},
        h('label', { className: 'field' }, 'Keyword to join', keyword),
        h('label', { className: 'field' }, 'ElevenLabs voice ID', voiceId),
        h('div', { className: 'row' }, h('label', { className: 'file' }, 'Upload image', upload), removeImage, h('label', { className: 'row' }, 'Color', color))))));
  $('booth').append(element);
  return { element, puppet, who, last, pick, voice, style, ttsOn, remove, keyword, color, removeImage };
}

function renderPlayer(slot) {
  let view = views.get(slot.id);
  if (!view) views.set(slot.id, (view = createPlayer(slot.id)));
  const { player } = slot;
  view.element.style.setProperty('--color', slot.color);
  view.element.classList.toggle('on', Boolean(player) || state.current?.slotId === slot.id);
  view.puppet.setLook({ color: slot.color, image: slot.image, index: slot.id - 1 });
  view.who.textContent = player?.name ?? `Player ${slot.id} is empty`;
  view.last.textContent = player ? player.lastMessage || "Hasn't said anything yet" : `Viewers type ${slot.keyword} to join`;
  view.pick.textContent = slot.waiting ? `Pick at random from ${slot.waiting}` : 'Nobody waiting yet';
  view.pick.disabled = !slot.waiting;
  view.remove.disabled = !player;
  view.ttsOn.checked = slot.ttsOn;
  view.removeImage.hidden = !slot.image;
  fillVoices(view.voice, slot.voice);
  fillStyles(view.style, slot.style, slot.voice);
  setValue(view.keyword, slot.keyword);
  setValue(view.color, slot.color);
}

// ------------------------------------------------------------------ everything else

function renderStatuses() {
  const { twitch, elevenlabs, speakerbot } = state.status;
  const channel = state.settings.channel;
  const items = [
    [online ? twitch.state : 'error', !online ? 'Bot is not running' : {
      off: 'No Twitch channel yet', connecting: `Connecting to ${channel}`, connected: `Reading ${channel}`, error: `Can't read ${channel}`,
    }[twitch.state]],
  ];
  if (state.settings.elevenlabs.hasKey) {
    const left = elevenlabs.credits && `, ${Math.max(0, elevenlabs.credits.limit - elevenlabs.credits.used).toLocaleString()} credits left`;
    items.push([elevenlabs.state, `ElevenLabs${left || ''}`]);
  }
  if (state.settings.speakerbot.aliases.length) items.push([speakerbot.state, 'Speaker.bot']);
  $('statuses').replaceChildren(...items.map(([className, textContent]) => h('li', { className, textContent })));
}

function renderNotice() {
  let text = '';
  if (!online) text = "Lost the connection to the bot. Check that the Chat Puppets window is still open.";
  else if (!soundReady && state.settings.audio.output === 'dashboard') text = 'Click anywhere on this page to turn on sound.';
  else if (state.waitingFor === 'dashboard') text = 'Messages are waiting. Click anywhere on this page to turn on sound.';
  else if (state.waitingFor === 'overlay') text = "Messages are waiting for the overlay. Open it in OBS, or change where voices play in Settings.";
  else if (state.paused) text = 'Paused. New messages will wait in the queue.';
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function renderLists() {
  const colors = new Map(state.slots.map((s) => [s.id, s.color]));
  const line = (item, now) => {
    const row = h('li', { className: now ? 'now' : '' }, h('b', { textContent: item.name }), ` ${item.text}`);
    if (colors.has(item.slotId)) row.style.setProperty('--color', colors.get(item.slotId));
    return row;
  };
  const rows = [...(state.current ? [line(state.current, true)] : []), ...state.queue.map((item) => line(item))];
  $('queue').replaceChildren(...(rows.length ? rows : [h('li', { className: 'empty', textContent: 'Messages from your players will line up here.' })]));
  $('log').replaceChildren(...(state.log.length
    ? state.log.map((entry) => h('li', { className: entry.kind },
        h('time', { textContent: new Date(entry.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) }),
        entry.times > 1 ? `${entry.text} (${entry.times} times)` : entry.text))
    : [h('li', { className: 'empty', textContent: 'Picks, skipped messages and problems show up here.' })]));
  $('recent').replaceChildren(...state.recent.map((value) => h('option', { value })));
}

function setState(element, status, text) {
  element.className = `state ${status}`;
  element.textContent = text;
}

function renderSettings() {
  const { settings, status } = state;
  for (const field of document.querySelectorAll('[data-setting]')) {
    if (field.id === 'model' || field.id === 'guestStyle') continue;
    const value = field.dataset.setting.split('.').reduce((object, key) => object[key], settings);
    if (field.type === 'checkbox') field.checked = value;
    else setValue(field, field.dataset.kind === 'lines' ? value.join('\n') : value);
  }
  const channel = $('channelForm').elements.channel;
  if (!channel.dataset.touched) setValue(channel, settings.channel);
  setState($('channelState'), status.twitch.state, status.twitch.error || (status.twitch.state === 'connected' ? `Connected. Reading chat in ${settings.channel}.` : status.twitch.state === 'connecting' ? 'Connecting' : ''));

  const { hasKey, keyHint, model } = settings.elevenlabs;
  $('keyForm').elements.apiKey.placeholder = hasKey ? `Key ending in ${keyHint} is saved` : 'Paste your API key';
  $('removeKey').hidden = $('refreshVoices').hidden = !hasKey;
  const eleven = status.elevenlabs;
  setState($('elevenState'), eleven.error ? 'error' : eleven.state,
    eleven.error || (eleven.state === 'connected' ? `Connected. Found ${eleven.voices.length} voices.` : eleven.state === 'connecting' ? 'Loading your voices' : ''));
  const models = JSON.stringify(eleven.models);
  if ($('model').signature !== models) {
    $('model').signature = models;
    $('model').replaceChildren(...eleven.models.map((m) => h('option', { value: m.id, textContent: m.name })));
  }
  setValue($('model'), model);

  setState($('speakerState'), status.speakerbot.error ? 'error' : status.speakerbot.state,
    status.speakerbot.error || (status.speakerbot.state === 'connected' ? 'Connected to Speaker.bot.' : ''));
  $('overlayUrl').value = state.overlayUrl;
  fillVoices($('guestVoice'), settings.ttsCommand.voice);
  fillStyles($('guestStyle'), settings.ttsCommand.style, settings.ttsCommand.voice);
}

function render() {
  if (!state) return;
  const ids = new Set(state.slots.map((s) => s.id));
  for (const [id, view] of views) {
    if (ids.has(id)) continue;
    view.element.remove();
    views.delete(id);
  }
  state.slots.forEach(renderPlayer);
  renderStatuses();
  renderNotice();
  renderLists();
  renderSettings();
  $('pause').textContent = state.paused ? 'Resume' : 'Pause';
  $('skip').disabled = !state.current;
  $('clear').disabled = !state.current && !state.queue.length;
  $('pickAll').disabled = !state.slots.some((s) => s.waiting);
  $('addSlot').disabled = state.slots.length >= state.maxSlots;
  $('removeSlot').disabled = state.slots.length <= 1;
}

// ------------------------------------------------------------------ buttons and forms

$('pickAll').onclick = () => run('pickAll');
$('pause').onclick = () => run('setPaused', { paused: !state.paused });
$('skip').onclick = () => run('skip');
$('clear').onclick = () => run('clearQueue');
$('addSlot').onclick = () => run('addSlot');
$('removeSlot').onclick = () => run('removeSlot');
$('openSettings').onclick = () => $('settings').showModal();
$('closeSettings').onclick = () => $('settings').close();
$('testGuest').onclick = () => run('testVoice', { slotId: 'guest' });
$('refreshVoices').onclick = () => run('refreshVoices', {}, 'Voices reloaded');
$('removeKey').onclick = () => run('updateSettings', { patch: { elevenlabs: { apiKey: '' } } }, 'Key removed');
$('copyUrl').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('overlayUrl').value);
    toast('Copied');
  } catch {
    $('overlayUrl').select();
    toast('Press Ctrl+C to copy');
  }
};

$('testChat').onsubmit = async (event) => {
  event.preventDefault();
  const { name, text } = event.target.elements;
  if (!(await run('testChat', { name: name.value, text: text.value }))) return;
  if (text.value.trim().startsWith('!')) toast(`${name.value.trim()} sent ${text.value.trim()}`);
  text.value = '';
  text.focus();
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
$('guestVoice').onchange = () => {
  run('updateSettings', { patch: { ttsCommand: { voice: parseVoice($('guestVoice').value) } } }, 'Saved');
  $('guestVoice').blur();
};

// ------------------------------------------------------------------ start

const link = connect('dashboard', {
  onState(next) {
    const first = !state;
    state = next;
    render();
    if (first && !state.settings.channel) {
      $('settingsTitle').textContent = 'Set up Chat Puppets';
      $('settings').showModal();
      $('channelForm').elements.channel.focus();
    }
  },
  onOnline(value) {
    online = value;
    render();
  },
  onReady(value) {
    soundReady = value;
    render();
  },
});
$('settings').addEventListener('close', () => ($('settingsTitle').textContent = 'Settings'));
loadFreeVoices();

function frame(now) {
  for (const [id, view] of views) {
    view.puppet.setLevel(link.level(id));
    view.puppet.frame(now);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
