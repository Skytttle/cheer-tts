// The alert viewers see. The OBS overlay and the dashboard's preview both draw it with this.

import { fillTemplate } from '/template.js';

const SIZE = { width: 1920, height: 1080 }; // what the sizes in Look are measured against
const MIN_TEXT = 16;

const div = (className, ...children) => {
  const element = document.createElement('div');
  element.className = className;
  element.append(...children);
  return element;
};

const MOTIONS = {
  none: () => '',
  bob: (level, amount) => `translateY(${-14 * level * amount}%)`,
  grow: (level, amount) => `scale(${1 + 0.16 * level * amount})`,
  shake: (level, amount, now) => `translate(${3 * level * amount * Math.sin(now / 21)}%, ${3 * level * amount * Math.cos(now / 17)}%) rotate(${5 * level * amount * Math.sin(now / 29)}deg)`,
  squash: (level, amount) => `scale(${1 - 0.07 * level * amount}, ${1 + 0.2 * level * amount})`,
};

export class Alert {
  #look = null;
  #level = 0;
  #words = [];
  #timer = 0;
  #shown = null;

  constructor(parent) {
    this.image = Object.assign(document.createElement('img'), { className: 'image', alt: '' });
    this.title = div('title');
    this.message = div('message');
    this.box = div('box', this.title, this.message);
    this.element = div('alert away', this.image, this.box);
    this.screen = div('screen', this.element);
    this.style = document.createElement('style');
    parent.append(this.style, this.screen);
    this.image.addEventListener('load', () => this.#fit());
    addEventListener('resize', () => this.#resize());
    document.fonts.addEventListener('loadingdone', () => this.#fit());
    this.#resize();
  }

  /** Whatever size the page is, the alert keeps the same proportions as on a 1920 x 1080 one. */
  #resize() {
    const scale = Math.min(innerWidth / SIZE.width, innerHeight / SIZE.height) || 1;
    Object.assign(this.screen.style, { width: `${innerWidth / scale}px`, height: `${innerHeight / scale}px`, transform: `scale(${scale})` });
    this.#fit();
  }

  setLook(look) {
    const signature = JSON.stringify(look);
    if (this.signature === signature) return;
    this.signature = signature;
    this.#look = look;
    const { style } = this.element;
    const px = (value) => `${value}px`;
    const alpha = Math.round(look.boxOpacity * 2.55).toString(16).padStart(2, '0');
    const values = {
      width: px(look.width), 'image-size': px(look.imageSize), font: `"${look.font.replace(/["\\]/g, '')}"`, weight: look.weight,
      'title-size': px(look.titleSize), 'title-color': look.titleColor, 'message-color': look.messageColor,
      outline: px(look.outlineWidth * 2), 'outline-color': look.outlineColor,
      'box-color': look.boxColor + alpha, radius: px(look.boxRadius), padding: px(look.boxPadding),
      border: px(look.borderWidth), 'border-color': look.borderColor, enter: `${look.enterMs}ms`, align: look.align,
    };
    for (const [name, value] of Object.entries(values)) style.setProperty(`--${name}`, value);
    // The same percentage of the screen and of the alert, so it can touch every edge but never leaves.
    Object.assign(style, { left: `${look.x}%`, top: `${look.y}%` });
    style.setProperty('--at', `translate(${-look.x}%, ${-look.y}%)`);
    this.element.dataset.layout = look.layout;
    this.element.dataset.enter = look.enter;
    this.element.classList.toggle('caps', look.uppercase);
    this.style.textContent = look.css;
    if (this.#shown) this.#fill(this.#shown);
  }

  #showImage() {
    const image = this.#shown.image || this.#look.image;
    this.image.hidden = !image;
    const source = image ? `/files/${image}` : '';
    if (this.image.getAttribute('src') !== source) image ? this.image.setAttribute('src', source) : this.image.removeAttribute('src');
  }

  /** Another voice takes over partway through, with its own picture if it has one. */
  changeVoice({ image }) {
    if (!this.#shown) return;
    this.#shown = { ...this.#shown, image };
    this.#showImage();
    this.#fit();
  }

  #fill(cheer) {
    const look = this.#look;
    this.#shown = cheer;
    this.#showImage();
    this.title.textContent = cheer.title ?? fillTemplate(look.title, { name: cheer.name, bits: cheer.bits, message: cheer.text });
    const text = look.showMessage ? cheer.text : '';
    this.message.replaceChildren();
    this.#words = [];
    if (look.reveal === 'words') {
      let length = 0;
      for (const word of text.split(' ')) {
        const span = Object.assign(document.createElement('span'), { textContent: word });
        this.#words.push({ span, from: length });
        this.message.append(span, ' ');
        length += word.length + 1;
      }
      for (const word of this.#words) word.from /= length;
    } else {
      this.message.textContent = text;
    }
    this.title.hidden = !this.title.textContent;
    this.message.hidden = !text;
    this.box.hidden = this.title.hidden && this.message.hidden;
    this.#fit();
  }

  /** Long messages get smaller text rather than running off the screen. */
  #fit() {
    if (!this.#look) return;
    let size = this.#look.messageSize;
    const set = () => this.element.style.setProperty('--message-size', `${size}px`);
    set();
    const room = this.screen.clientHeight * 0.96;
    while (size > MIN_TEXT && this.element.offsetHeight > room) {
      size -= 2;
      set();
    }
  }

  show(cheer) {
    clearTimeout(this.#timer);
    this.element.classList.add('away', 'instant');
    this.#fill(cheer);
    this.element.offsetWidth; // start from the "away" position before moving in
    this.element.classList.remove('away', 'instant');
  }

  hide() {
    clearTimeout(this.#timer);
    this.element.classList.add('away');
  }

  hideAfter(seconds, then = () => this.hide()) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(then, seconds * 1000);
  }

  /** Call every frame with what the voice is doing. */
  frame({ level, progress }, now) {
    if (!this.#look) return;
    // Quick up, slower down looks like talking rather than flickering.
    this.#level += (level - this.#level) * (level > this.#level ? 0.55 : 0.22);
    const moved = MOTIONS[this.#look.motion](this.#level < 0.01 ? 0 : this.#level, this.#look.motionAmount / 100, now);
    if (this.moved !== moved) this.image.style.transform = this.moved = moved;
    for (const { span, from } of this.#words) span.classList.toggle('unsaid', progress < 1 && progress <= from);
  }
}
