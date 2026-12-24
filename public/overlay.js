import { connect } from '/link.js';
import { Puppet } from '/puppet.js';

const GUEST = 'guest';
const LINGER_MS = 3500; // how long the text stays up after the voice stops
const only = new URLSearchParams(location.search).get('player'); // /overlay?player=2 shows one player
const stage = document.getElementById('stage');
const views = new Map();
let showText = true;

function createView(id) {
  const element = document.createElement('section');
  element.className = id === GUEST ? 'player guest' : 'player';
  const speech = Object.assign(document.createElement('div'), { className: 'speech' });
  const character = Object.assign(document.createElement('div'), { className: 'character' });
  const name = Object.assign(document.createElement('div'), { className: 'name' });
  const hint = Object.assign(document.createElement('div'), { className: 'hint' });
  const puppet = new Puppet();
  character.append(puppet.element);
  element.append(speech, character, name, hint);
  stage.append(element);
  const view = { id, element, speech, name, hint, puppet, timer: 0 };
  views.set(id, view);
  return view;
}

function fitText(element) {
  let size = 44;
  element.style.fontSize = `${size}px`;
  while (size > 16 && element.scrollHeight > element.clientHeight + 1) element.style.fontSize = `${(size -= 2)}px`;
}

// Players get narrower when one is added or the OBS source is resized, so fit the text again.
let lastWidth = 0;
new ResizeObserver(() => {
  const width = views.values().next().value?.speech.clientWidth ?? 0;
  if (width === lastWidth) return;
  lastWidth = width;
  for (const view of views.values()) fitText(view.speech);
}).observe(stage);

function setLook(view, look) {
  view.element.style.setProperty('--color', look.color);
  view.puppet.setLook(look);
}

const link = connect('overlay', {
  onState(state) {
    showText = state.settings.overlay.showText;
    const wanted = state.slots.filter((slot) => !only || String(slot.id) === only);
    const ids = new Set(wanted.map((slot) => slot.id));
    if (!only || only === GUEST) ids.add(GUEST);
    const before = views.size;
    for (const [id, view] of views) {
      if (ids.has(id)) continue;
      view.element.remove();
      views.delete(id);
    }
    wanted.forEach((slot) => {
      const view = views.get(slot.id) ?? createView(slot.id);
      view.element.style.order = slot.id;
      setLook(view, { color: slot.color, image: slot.image, index: slot.id - 1 });
      view.hasPlayer = Boolean(slot.player);
      if (slot.player) view.name.textContent = slot.player.name;
      const keyword = document.createElement('b');
      keyword.textContent = slot.keyword;
      view.hint.replaceChildren('Type ', keyword, ' to play');
      view.hint.classList.toggle('show', state.settings.overlay.showJoinHint);
      view.element.classList.toggle('on', view.hasPlayer || Boolean(view.talking));
    });
    if (ids.has(GUEST) && !views.has(GUEST)) {
      const guest = createView(GUEST);
      setLook(guest, { color: '#9aa4d6', image: '', index: 3 });
    }
    if (views.size !== before) for (const view of views.values()) fitText(view.speech);
  },
  onSpeak(event) {
    const view = views.get(event.slotId);
    if (!view) return;
    clearTimeout(view.timer);
    view.talking = event.id;
    view.name.textContent = event.name;
    view.element.classList.add('on');
    view.speech.textContent = event.text;
    fitText(view.speech);
    view.speech.classList.toggle('open', showText);
  },
  onEnd(event) {
    const view = views.get(event.slotId);
    if (!view || view.talking !== event.id) return;
    clearTimeout(view.timer);
    view.timer = setTimeout(() => {
      view.talking = '';
      view.speech.classList.remove('open');
      view.element.classList.toggle('on', Boolean(view.hasPlayer));
    }, LINGER_MS);
  },
});

function frame(now) {
  for (const view of views.values()) {
    view.puppet.setLevel(link.level(view.id));
    view.puppet.frame(now);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
