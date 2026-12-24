// A player's character: a sock puppet drawn in the player's colour, or an uploaded image.
// Call setLevel(0..1) with the loudness of the voice and the mouth (or image) moves with it.

const SVG = 'http://www.w3.org/2000/svg';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function shade(hex, amount) {
  const target = amount < 0 ? 0 : 255;
  const channels = [1, 3, 5].map((i) => {
    const value = parseInt(hex.slice(i, i + 2), 16);
    return Math.round(value + (target - value) * Math.abs(amount));
  });
  return `rgb(${channels.join(' ')})`;
}

function node(name, attributes = {}, ...children) {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

// Something different on each puppet's head so players are easy to tell apart.
const HATS = [
  // Yarn mohawk
  (c) => [-34, -18, 0, 18, 34].map((x, i) =>
    node('path', { d: `M${120 + x} 42 q${x * 0.3 - 6} -26 ${x * 0.5} -${38 - Math.abs(i - 2) * 7}`, stroke: c.accent, 'stroke-width': 11, 'stroke-linecap': 'round', fill: 'none' })),
  // Bobble hat
  (c) => [
    node('path', { d: 'M62 62 Q66 6 120 6 Q174 6 178 62 Z', fill: c.accent }),
    node('rect', { x: 54, y: 50, width: 132, height: 20, rx: 10, fill: c.light }),
    node('circle', { cx: 120, cy: 4, r: 15, fill: c.light }),
  ],
  // Floppy ears
  (c) => [
    node('path', { d: 'M66 52 Q18 6 16 70 Q18 122 46 108 Q50 80 66 52 Z', fill: c.dark }),
    node('path', { d: 'M174 52 Q222 6 224 70 Q222 122 194 108 Q190 80 174 52 Z', fill: c.dark }),
  ],
  // Bow
  (c) => [
    node('path', { d: 'M120 32 L82 8 Q74 32 82 54 Z M120 32 L158 8 Q166 32 158 54 Z', fill: c.accent }),
    node('circle', { cx: 120, cy: 32, r: 11, fill: c.light }),
  ],
  // Antennae
  (c) => [
    node('path', { d: 'M92 40 Q84 8 66 4 M148 40 Q156 8 174 4', stroke: c.dark, 'stroke-width': 8, 'stroke-linecap': 'round', fill: 'none' }),
    node('circle', { cx: 64, cy: 4, r: 12, fill: c.accent }),
    node('circle', { cx: 176, cy: 4, r: 12, fill: c.accent }),
  ],
  // Horns
  (c) => [node('path', { d: 'M74 52 Q46 34 54 2 Q74 14 100 38 Z M166 52 Q194 34 186 2 Q166 14 140 38 Z', fill: c.light })],
];
const ACCENTS = ['#ffe45c', '#ff5d8f', '#8a4fff', '#2fd0ff', '#ff7847', '#fff3d6'];

export class Puppet {
  #level = 0;
  #shown = 0;
  #parts = null;
  #image = null;
  #key = '';
  #nextBlink = 0;

  constructor() {
    this.element = document.createElement('div');
    this.element.className = 'puppet';
  }

  /** index picks the hat; image is a file name or ''. */
  setLook({ color, image, index }) {
    const key = `${color}|${image}|${index}`;
    if (key === this.#key) return;
    this.#key = key;
    this.#parts = this.#image = null;
    if (image) {
      this.#image = document.createElement('img');
      this.#image.src = `/images/${image}`;
      this.#image.alt = '';
      this.element.replaceChildren(this.#image);
    } else {
      this.element.replaceChildren(this.#draw(color, index));
    }
  }

  #draw(color, index) {
    const c = { base: color, dark: shade(color, -0.28), light: shade(color, 0.45), accent: ACCENTS[index % ACCENTS.length] };
    const pupils = [
      node('circle', { cx: 90, cy: 92, r: 12, fill: '#1c1630' }),
      node('circle', { cx: 150, cy: 92, r: 12, fill: '#1c1630' }),
    ];
    const eyes = node('g', {},
      node('circle', { cx: 90, cy: 90, r: 25, fill: '#fff' }), node('circle', { cx: 150, cy: 90, r: 25, fill: '#fff' }), ...pupils);
    const lids = node('g', { opacity: 0 },
      node('circle', { cx: 90, cy: 90, r: 26, fill: c.dark }), node('circle', { cx: 150, cy: 90, r: 26, fill: c.dark }));
    const head = node('g', {},
      ...HATS[index % HATS.length](c),
      node('path', { d: 'M34 154 Q30 34 120 34 Q210 34 206 154 Q206 170 188 170 Q120 158 52 170 Q34 170 34 154 Z', fill: c.base }),
      node('path', { d: 'M50 155 Q120 143 190 155', stroke: c.light, 'stroke-width': 4, 'stroke-dasharray': '9 8', 'stroke-linecap': 'round', fill: 'none' }),
      node('ellipse', { cx: 120, cy: 124, rx: 13, ry: 9, fill: c.dark }),
      eyes, lids);
    const jaw = node('path', { d: 'M46 164 Q120 178 194 164 Q202 216 120 218 Q38 216 46 164 Z', fill: c.dark });
    const mouth = node('path', { fill: '#4a0f2b' });
    const tongue = node('ellipse', { cx: 120, cy: 176, rx: 34, ry: 0, fill: '#ff7d92' });
    const arm = node('g', {},
      node('path', { d: 'M70 176 L64 340 L176 340 L170 176 Z', fill: c.base }),
      node('path', { d: 'M66 262 H174 V280 H65.500 Z M65 296 H175 V314 H64.500 Z', fill: c.light }));
    this.#parts = { head, jaw, mouth, tongue, pupils, lids };
    const svg = node('svg', { viewBox: '0 -24 240 344', 'aria-hidden': 'true' }, arm, jaw, mouth, tongue, head);
    this.#pose(0, 0);
    return svg;
  }

  setLevel(level) {
    this.#level = level;
  }

  /** Call once per animation frame. */
  frame(now) {
    // Open fast, close a little slower: reads as speech instead of flicker.
    const speed = this.#level > this.#shown ? 0.55 : 0.3;
    this.#shown += (this.#level - this.#shown) * speed;
    if (this.#shown < 0.004) this.#shown = 0;
    this.#pose(this.#shown, now);
  }

  #pose(level, now) {
    const calm = reducedMotion.matches;
    if (this.#image) {
      const amount = calm ? level * 0.25 : level;
      this.#image.style.transform = `translateY(${-amount * 9}%) rotate(${Math.sin(now / 130) * amount * 3}deg) scale(${1 + amount * 0.03}, ${1 + amount * 0.09})`;
      return;
    }
    if (!this.#parts) return;
    const { head, jaw, mouth, tongue, pupils, lids } = this.#parts;
    const lift = level * 20;
    const drop = level * 36 - 11; // negative at rest, so the jaw closes against the lip
    const tilt = calm ? 0 : Math.sin(now / 900) * 1.2 + Math.sin(now / 140) * level * 4;
    head.setAttribute('transform', `translate(0 ${-lift}) rotate(${tilt} 120 170)`);
    jaw.setAttribute('transform', `translate(0 ${drop})`);
    mouth.setAttribute('d', `M50 ${160 - lift} Q120 ${150 - lift} 190 ${160 - lift} L190 ${168 + drop} Q120 ${184 + drop} 50 ${168 + drop} Z`);
    tongue.setAttribute('cy', 178 + drop * 0.8);
    tongue.setAttribute('ry', level * 13);
    pupils.forEach((pupil, i) => {
      const wobble = calm ? 0 : level * 6;
      pupil.setAttribute('transform', `translate(${Math.sin(now / 90 + i * 2) * wobble} ${Math.cos(now / 70 + i) * wobble})`);
    });
    if (now > this.#nextBlink + 130) this.#nextBlink = now + 2200 + Math.random() * 3500;
    lids.setAttribute('opacity', now > this.#nextBlink ? 1 : 0);
  }
}
