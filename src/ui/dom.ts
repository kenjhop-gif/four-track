type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], 'style'>> & {
  /** Attributes, for names that are not properties, such as aria-label. */
  attrs?: Record<string, string>;
};

/** Builds an element. Text is always set as text, never as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<K> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const { attrs, ...rest } = props;
  Object.assign(el, rest);
  for (const [k, v] of Object.entries(attrs ?? {})) el.setAttribute(k, v);
  el.append(...children);
  return el;
}

const PATHS = {
  back: 'M15 5l-7 7 7 7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  start: 'M6 5v14M19 5l-9 7 9 7z',
  play: 'M7 4.5l12 7.5-12 7.5z',
  stop: 'M6 6h12v12H6z',
  undo: 'M4 9h10a5 5 0 010 10H9M4 9l4-4M4 9l4 4',
  loop: 'M17 3l3 3-3 3M20 6H8a4 4 0 00-4 4v1M7 21l-3-3 3-3M4 18h12a4 4 0 004-4v-1',
  click: 'M8 4h8l3 16H5zM12 15l5-9',
  help: 'M9 9a3 3 0 115 2.2c-1.200 1-2 1.500-2 3M12 18h.01',
  menu: 'M4 7h16M4 12h16M4 17h16',
  rewind: 'M12 6l-8 6 8 6zM20 6l-8 6 8 6z',
  forward: 'M4 6l8 6-8 6zM12 6l8 6-8 6z',
  plus: 'M12 5v14M5 12h14',
} as const;

export function icon(name: keyof typeof PATHS): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon', `icon-${name}`);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

/** A panel that rises from the bottom. Escape, the phone's back gesture and a tap outside all close it. */
export function sheet(title: string, ...content: (Node | string)[]): { el: HTMLDialogElement; body: HTMLElement; closed: Promise<string> } {
  const id = `sheet-${Math.random().toString(36).slice(2)}`;
  const close = h('button', { type: 'button', className: 'quiet', textContent: 'Done' });
  const body = h('div', { className: 'sheet-body' }, ...content);
  const el = h('dialog', { attrs: { 'aria-labelledby': id } }, h('header', {}, h('h2', { id, textContent: title }), close), body);
  close.onclick = () => el.close();
  el.onclick = (e) => {
    if (e.target === el) el.close();
  };
  const closed = new Promise<string>((resolve) => {
    el.addEventListener('close', () => {
      el.remove();
      resolve(el.returnValue);
    });
  });
  document.body.append(el);
  el.showModal();
  return { el, body, closed };
}

/** Asks a question with named answers. Resolves to the chosen answer's key, or '' if dismissed. */
export async function ask(title: string, text: string, answers: { key: string; label: string; kind?: 'main' | 'danger' }[]): Promise<string> {
  const buttons = answers.map((a) => h('button', { type: 'button', className: a.kind ?? '', textContent: a.label }));
  const s = sheet(title, h('p', { textContent: text }), ...buttons);
  s.el.querySelector('header button')!.textContent = 'Close';
  buttons.forEach((b, i) => (b.onclick = () => s.el.close(answers[i].key)));
  return s.closed;
}

export async function askName(title: string, value: string): Promise<string | null> {
  const input = h('input', { type: 'text', value, maxLength: 60, required: true, attrs: { 'aria-label': 'Name' } });
  const form = h('form', { method: 'dialog' }, input, h('button', { className: 'main', textContent: 'Save' }));
  const s = sheet(title, form);
  form.onsubmit = (e) => {
    e.preventDefault();
    if (input.value.trim()) s.el.close('ok');
  };
  input.select();
  return (await s.closed) === 'ok' ? input.value.trim() : null;
}

export function slider(label: string, min: number, max: number, step: number, value: number, show: (v: number) => string, change: (v: number) => void): HTMLElement {
  const input = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), attrs: { 'aria-label': label } });
  const out = h('span', { className: 'value', textContent: show(value) });
  input.setAttribute('aria-valuetext', show(value));
  input.oninput = () => {
    const v = Number(input.value);
    out.textContent = show(v);
    input.setAttribute('aria-valuetext', show(v));
    change(v);
  };
  return h('div', { className: 'slider' }, h('span', { textContent: label }), out, input);
}

export interface Page {
  name: string;
  title: string;
  build: () => Node[];
}

export interface Panel {
  el: HTMLElement;
  /** Builds the page again, after something it depends on has changed. */
  refresh(): void;
}

/** Pages changed by their tabs or by swiping sideways. */
export function pages(list: Page[], first: number, close: () => void): Panel {
  let at = first;
  const done = h('button', { type: 'button', textContent: 'Done' });
  done.onclick = close;
  const heading = h('h2');
  const tabs = list.map((p, i) => {
    const b = h('button', { type: 'button', textContent: p.name, attrs: /^\d$/.test(p.name) ? { 'aria-label': `Track ${p.name} panel` } : {} });
    b.onclick = () => show(i);
    return b;
  });
  const bar = h('div', { className: 'tabs', attrs: { role: 'group', 'aria-label': 'Panels' } }, ...tabs);
  const content = h('div', { className: 'page' });
  const el = h('section', { className: 'panel' }, h('header', {}, done, heading), bar, content);
  function show(i: number): void {
    at = i;
    heading.textContent = list[i].title;
    tabs.forEach((b, n) => b.setAttribute('aria-pressed', String(n === i)));
    content.replaceChildren(...list[i].build());
  }
  let from: { x: number; y: number } | null = null;
  el.addEventListener('touchstart', (e) => {
    // A drag on a slider or knob belongs to it.
    const usable = e.touches.length === 1 && !(e.target as Element).closest('input, .knob');
    from = usable ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!from) return;
    const x = e.changedTouches[0].clientX - from.x;
    const y = e.changedTouches[0].clientY - from.y;
    from = null;
    if (Math.abs(x) < 60 || Math.abs(x) < Math.abs(y) * 2) return;
    const next = at + (x < 0 ? 1 : -1);
    if (next >= 0 && next < list.length) show(next);
  }, { passive: true });
  show(first);
  return { el, refresh: () => show(at) };
}

/** The same pages in a panel that rises from the bottom. */
export function pagedSheet(list: Page[], first: number): void {
  const s = sheet('', '');
  s.el.replaceChildren(pages(list, first, () => s.el.close()).el);
  s.el.setAttribute('aria-label', list[first].title);
  s.el.removeAttribute('aria-labelledby');
}

/** A tap does one thing and holding does another. The keyboard always taps. */
export function onHold(b: HTMLButtonElement, tap: () => void, hold: () => void): void {
  let timer = 0;
  let held = false;
  b.addEventListener('pointerdown', () => {
    held = false;
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (b.disabled) return;
      held = true;
      navigator.vibrate?.(20);
      hold();
    }, 500);
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel'] as const) b.addEventListener(type, () => clearTimeout(timer));
  b.addEventListener('contextmenu', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    if (!held) tap();
    held = false;
  });
}

export interface KnobOptions {
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  /** Where a double tap returns it. */
  reset: number;
  /** Draws its arc from the middle, for settings that go both ways. */
  centred?: boolean;
  show: (v: number) => string;
  change: (v: number) => void;
  /** While dragging, anything this close to `reset` settles on it. */
  catches?: number;
  disabled?: boolean;
}

const SWEEP = 270;

/** A round control. Drag up or right to raise it, down or left to lower it. */
export function knob(o: KnobOptions): { el: HTMLElement; set(v: number): void; name(label: string): void } {
  let value = o.value;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('aria-hidden', 'true');
  const [track, arc, hand] = ['knob-track', 'knob-arc', 'knob-hand'].map((c) => {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('class', c);
    svg.append(p);
    return p;
  });
  const point = (angle: number, r: number) => {
    const a = ((angle - 90) * Math.PI) / 180;
    return `${(24 + r * Math.cos(a)).toFixed(2)} ${(24 + r * Math.sin(a)).toFixed(2)}`;
  };
  const curve = (a: number, b: number) => `M${point(a, 20)}A20 20 0 ${Math.abs(b - a) > 180 ? 1 : 0} ${b > a ? 1 : 0} ${point(b, 20)}`;
  track.setAttribute('d', curve(-SWEEP / 2, SWEEP / 2));
  const dial = h('div', { className: 'knob', tabIndex: 0, attrs: { role: 'slider', 'aria-valuemin': String(o.min), 'aria-valuemax': String(o.max), 'aria-label': o.label } });
  dial.append(svg);
  if (o.disabled) dial.setAttribute('aria-disabled', 'true');
  const text = h('span', { className: 'knob-value' });
  const el = o.label ? h('div', { className: 'knob-box' }, h('span', { textContent: o.label }), dial, text) : dial;

  function set(v: number): void {
    value = Math.min(o.max, Math.max(o.min, Math.round(v / o.step) * o.step));
    const angle = ((value - o.min) / (o.max - o.min) - 0.5) * SWEEP;
    const from = o.centred ? 0 : -SWEEP / 2;
    arc.setAttribute('d', Math.abs(angle - from) < 1 ? '' : curve(from, angle));
    hand.setAttribute('d', `M${point(angle, 6)}L${point(angle, 14)}`);
    text.textContent = o.show(value);
    dial.setAttribute('aria-valuenow', String(Math.round(value * 100) / 100));
    dial.setAttribute('aria-valuetext', o.show(value));
  }
  const turn = (v: number) => {
    const before = value;
    set(v);
    if (value !== before) o.change(value);
  };

  let drag: { x: number; y: number; from: number } | null = null;
  let lastTap = 0;
  dial.onpointerdown = (e) => {
    if (o.disabled) return;
    dial.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, from: value };
  };
  dial.onpointermove = (e) => {
    // The whole range takes about 160 pixels, whatever the size of the knob.
    if (!drag) return;
    const v = drag.from + ((e.clientX - drag.x + drag.y - e.clientY) / 160) * (o.max - o.min);
    turn(o.catches && Math.abs(v - o.reset) < o.catches ? o.reset : v);
  };
  dial.onpointerup = (e) => {
    const still = drag && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6;
    drag = null;
    if (still && e.timeStamp - lastTap < 350) turn(o.reset);
    lastTap = still ? e.timeStamp : 0;
  };
  dial.onpointercancel = () => (drag = null);
  dial.onkeydown = (e) => {
    const to = {
      ArrowUp: value + o.step, ArrowRight: value + o.step, ArrowDown: value - o.step, ArrowLeft: value - o.step,
      PageUp: value + o.step * 5, PageDown: value - o.step * 5, Home: o.min, End: o.max,
    }[e.key];
    if (to === undefined || o.disabled) return;
    e.preventDefault();
    turn(to);
  };
  set(value);
  return { el, set, name: (label) => dial.setAttribute('aria-label', label) };
}
