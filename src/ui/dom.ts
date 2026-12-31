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

/** A panel with several pages, changed by its tabs or by swiping sideways. */
export function pagedSheet(pages: Page[], first: number): HTMLDialogElement {
  let at = first;
  const s = sheet('', '');
  const heading = s.el.querySelector('h2')!;
  const tabs = pages.map((p, i) => {
    const b = h('button', { type: 'button', textContent: p.name });
    b.onclick = () => show(i);
    return b;
  });
  const bar = h('div', { className: 'tabs', attrs: { role: 'group', 'aria-label': 'Panels' } }, ...tabs);
  const content = h('div', { className: 'page' });
  s.body.replaceChildren(bar, content);
  function show(i: number): void {
    at = i;
    heading.textContent = pages[i].title;
    tabs.forEach((b, n) => b.setAttribute('aria-pressed', String(n === i)));
    content.replaceChildren(...pages[i].build());
  }
  let from: { x: number; y: number } | null = null;
  s.el.addEventListener('touchstart', (e) => {
    // A drag on a slider belongs to the slider.
    const usable = e.touches.length === 1 && !(e.target as Element).closest('input');
    from = usable ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  s.el.addEventListener('touchend', (e) => {
    if (!from) return;
    const x = e.changedTouches[0].clientX - from.x;
    const y = e.changedTouches[0].clientY - from.y;
    from = null;
    if (Math.abs(x) < 60 || Math.abs(x) < Math.abs(y) * 2) return;
    const next = at + (x < 0 ? 1 : -1);
    if (next >= 0 && next < pages.length) show(next);
  }, { passive: true });
  show(first);
  return s.el;
}
