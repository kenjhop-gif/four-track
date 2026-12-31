import { MAX_SECONDS } from '../audio/tape-core';
import type { Status } from '../audio/engine';
import type { Recorder } from '../recorder';
import { beatLength, formatTime, isAudible, PEAK_STEP, RATE, songLength, TRACK_COUNT } from '../storage/songs';
import { h, icon, knob, onHold } from './dom';
import type { Panel } from './dom';
import { mixerPanel, panText, speedText, trackPanel } from './sheets';
import type { MixerPage } from './sheets';

export interface RecorderActions {
  help(): void;
  rename(): void;
  menu(): void;
}

const LIMIT = MAX_SECONDS * RATE;
/** How far the skip buttons move. */
const SKIP = 15 * RATE;

export interface RecorderView {
  el: HTMLElement;
  update(): void;
  tick(): void;
  levels(s: Status): void;
  notice(id: string, text: string | null): void;
  mixer(page: MixerPage): void;
}

/** The main screen: four mixer strips over a strip of tape and the transport. Built once per song. */
export function recorderView(rec: Recorder, act: RecorderActions): RecorderView {
  const help = h('button', { type: 'button', className: 'square quiet', attrs: { 'aria-label': 'Help' } }, icon('help'));
  const name = h('button', { type: 'button', className: 'quiet title' });
  const menu = h('button', { type: 'button', className: 'square quiet', attrs: { 'aria-label': 'Menu' } }, icon('menu'));
  const state = h('span', { className: 'state', attrs: { role: 'status' } });
  help.onclick = () => act.help();
  name.onclick = () => act.rename();
  menu.onclick = () => act.menu();

  // ---- strips ----

  const strips = Array.from({ length: TRACK_COUNT }, (_, i) => {
    const open = h('button', { type: 'button', className: 'track-name' });
    const word = h('span', { className: 'lane-word' });
    const pan = knob({
      label: '', min: -1, max: 1, step: 0.05, value: 0, reset: 0, centred: true, show: panText,
      change: (v) => rec.editTrack(i, (t) => (t.pan = v)),
    });
    const fader = h('input', { type: 'range', className: 'fader', min: '0', max: '1.25', step: '0.01' });
    fader.oninput = () => rec.editTrack(i, (t) => (t.level = Number(fader.value)));
    fader.ondblclick = () => rec.editTrack(i, (t) => (t.level = 1));
    const bars = [0, 1].map(() => {
      const fill = h('div', { className: 'meter-fill' });
      const hold = h('div', { className: 'meter-hold', hidden: true });
      return { fill, hold, el: h('div', { className: 'meter' }, fill, hold), top: 0, since: 0 };
    });
    const arm = h('button', { type: 'button', className: 'arm', textContent: 'R' });
    const mute = h('button', { type: 'button', textContent: 'M' });
    const solo = h('button', { type: 'button', textContent: 'S' });
    open.onclick = () => openPanel(trackPanel(rec, i, closePanel, () => mixer('effects')));
    arm.dataset.key = String(i + 1);
    arm.onclick = () => {
      rec.armed = i;
      update();
    };
    mute.onclick = () => rec.editTrack(i, (t) => (t.mute = !t.mute));
    solo.onclick = () => rec.editTrack(i, (t) => (t.solo = !t.solo));
    const el = h('section', { className: 'track' }, open, word, pan.el,
      h('div', { className: 'fader-row' }, fader, h('div', { className: 'meters', attrs: { 'aria-hidden': 'true' } }, ...bars.map((b) => b.el))),
      arm, h('div', { className: 'mute-solo' }, mute, solo));
    return { el, open, word, pan, fader, bars, arm, mute, solo };
  });
  const board = h('div', { className: 'tracks' }, ...strips.map((s) => s.el));

  // ---- panels ----

  let panel: Panel | null = null;
  const stage = h('div', { className: 'stage' }, board);
  // Takes the place of the strips, or sits beside them when the window is wide enough for both.
  const side = h('aside', { className: 'side', hidden: true });
  function openPanel(p: Panel): void {
    panel = p;
    side.replaceChildren(p.el);
    side.hidden = false;
    side.scrollTop = 0;
    p.el.querySelector<HTMLElement>('header button')?.focus({ preventScroll: true });
  }
  const mixer = (page: MixerPage) => openPanel(mixerPanel(rec, page, closePanel));
  function closePanel(): void {
    panel = null;
    side.hidden = true;
    side.replaceChildren();
    update();
  }

  // ---- tape ----

  const canvas = h('canvas', { attrs: { 'aria-hidden': 'true' } });
  const region = h('div', { className: 'region', hidden: true });
  const bookmark = h('div', { className: 'bookmark', hidden: true });
  const head = h('div', { className: 'playhead' });
  const tape = h('div', { className: 'tape' }, region, canvas, bookmark, head);
  const clock = h('span', { className: 'clock', textContent: '0:00.0' });
  const left = h('span', { className: 'left' });
  const position = h('input', { type: 'range', min: '0', step: '0.1', className: 'position', attrs: { 'aria-label': 'Position in song' } });
  position.oninput = () => rec.seek(Number(position.value) * RATE);
  // The slider covers the tape, so dragging anywhere on the waveforms moves the playhead.
  tape.append(position);
  new ResizeObserver(() => draw()).observe(canvas);

  // ---- tools ----

  const tool = (kind: 'loop' | 'click', label: string, toggle: () => void) => {
    const b = h('button', { type: 'button', className: 'tool' }, icon(kind), h('span', { textContent: label }));
    b.onclick = toggle;
    const info = h('button', { type: 'button', className: 'tool-info' });
    info.onclick = () => mixer(kind);
    return { b, info };
  };
  const loop = tool('loop', 'Loop', () => rec.toggleLoop());
  const click = tool('click', 'Click', () => rec.toggleClick());
  const undo = h('button', { type: 'button', className: 'square' }, icon('undo'));
  undo.dataset.key = 'z';
  loop.b.dataset.key = 'l';
  undo.onclick = () => void rec.undo();
  const tools = h('div', { className: 'tools' }, loop.b, loop.info, click.b, click.info, undo);

  // ---- transport ----

  const button = (label: string, className: string, ...content: Node[]) =>
    h('button', { type: 'button', className, attrs: { 'aria-label': label } }, ...content);
  const start = button('Return to start', 'key', icon('start'));
  onHold(start, () => rec.toStart(), () => rec.toggleLoop());
  const back = button('Back 15 seconds', 'key', icon('rewind'));
  back.onclick = () => rec.seek(rec.position - SKIP);
  const play = button('Play', 'key play');
  onHold(play, () => void (rec.mode === 'idle' ? rec.play() : rec.stop()), () => {
    if (rec.mode === 'recording') return;
    const at = rec.toggleBookmark();
    notice('bookmark', at === null ? 'Bookmark removed.' : `Bookmark set at ${formatTime(at, true)}. The start button now returns here.`);
  });
  const forward = button('Forward 15 seconds', 'key', icon('forward'));
  forward.onclick = () => rec.seek(rec.position + SKIP);
  const record = button('Record', 'key record', h('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }));
  record.dataset.key = 'r';
  play.dataset.key = ' ';
  record.onclick = () => void rec.record();
  const transport = h('footer', { className: 'transport' }, start, back, play, forward, record);

  const notices = h('div', { className: 'notices', attrs: { role: 'alert' } });
  const el = h('div', { className: 'recorder' },
    h('header', { className: 'top' }, help, h('div', { className: 'heading' }, name, state), menu),
    stage, side, notices,
    h('div', { className: 'timeline' }, clock, tape, left),
    tools, transport);

  /** The stretch of tape shown across the screen: the whole song, and at least 30 seconds. */
  function span(): number {
    const end = Math.max(rec.song ? songLength(rec.song) : 0, rec.position, rec.song?.loop.on ? rec.song.loop.end : 0);
    return Math.min(LIMIT, Math.max(1, Math.ceil((end * 1.02) / (30 * RATE))) * 30 * RATE);
  }
  const across = (at: number) => `${Math.min(100, Math.max(0, (at / span()) * 100))}%`;

  /** Four small waveforms, one above the other. */
  function draw(only = -1): void {
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * ratio);
    const high = Math.round(canvas.clientHeight * ratio);
    if (!w || !high || !rec.song) return;
    if (canvas.width !== w || canvas.height !== high) {
      canvas.width = w;
      canvas.height = high;
      only = -1;
    }
    const g = canvas.getContext('2d')!;
    const css = getComputedStyle(canvas);
    const lane = high / TRACK_COUNT;
    const total = span() / PEAK_STEP;
    for (let i = 0; i < TRACK_COUNT; i++) {
      if (only >= 0 && i !== only) continue;
      g.clearRect(0, i * lane, w, lane);
      const saved = rec.peaks[i] ?? new Float32Array(0);
      const live = rec.live && i === rec.armed ? rec.live : null;
      const from = live ? live.from / PEAK_STEP : 0;
      const until = live ? rec.position / PEAK_STEP : 0;
      const shift = (rec.song.tracks[i].nudgeMs / 1000) * 40;
      const quiet = isAudible(rec.song, i) ? 1 : 0.4;
      for (let x = 0; x < w; x++) {
        const a = Math.floor((x / w) * total);
        const b = Math.max(a + 1, Math.floor(((x + 1) / w) * total));
        let peak = 0;
        const isLive = live && a >= from && a <= until;
        for (let p = a; p < b; p++) peak = Math.max(peak, (isLive ? live.peaks[Math.floor(p - from)] : saved[Math.round(p - shift)]) || 0);
        // A curve that lifts quiet parts, so a soft recording is still visible.
        const size = peak > 0 ? Math.max(ratio, Math.min(1, peak) ** 0.6 * lane * 0.9) : ratio;
        g.fillStyle = isLive ? css.getPropertyValue('--text') : css.color;
        g.globalAlpha = peak > 0 ? quiet : 0.4;
        g.fillRect(x, (i + 0.5) * lane - size / 2, 1, size);
      }
    }
    g.globalAlpha = 1;
  }

  function place(): void {
    head.style.left = across(rec.position);
    clock.textContent = formatTime(rec.position, true);
    left.textContent = `-${formatTime(Math.max(0, (rec.song ? songLength(rec.song) : 0) - Math.max(0, rec.position)))}`;
  }

  const press = (b: HTMLElement, on: boolean) => b.setAttribute('aria-pressed', String(on));

  let shown = 0;
  let panelState = '';
  function update(): void {
    const song = rec.song;
    if (!song) return;
    const { mode, locked } = rec;
    const recording = mode === 'recording' && !!rec.live;
    const waiting = mode === 'recording' && !rec.live;
    const length = songLength(song);
    el.classList.toggle('is-recording', recording);
    // With nothing to play there is only one thing to do.
    el.classList.toggle('is-empty', mode === 'idle' && length === 0 && !song.click.on && !song.loop.on);
    name.textContent = song.name;
    name.setAttribute('aria-label', `Rename ${song.name}`);
    state.textContent = rec.status || (song.speed === 1 ? '' : speedText(song.speed));
    strips.forEach((s, i) => {
      const t = song.tracks[i];
      const armed = i === rec.armed;
      s.open.replaceChildren(h('b', { textContent: String(i + 1) }), t.name === `Track ${i + 1}` ? '' : t.name);
      s.open.setAttribute('aria-label', `${t.name} controls`);
      s.pan.set(t.pan);
      s.pan.name(`Pan ${t.name}`);
      if (Number(s.fader.value) !== t.level) s.fader.value = String(t.level);
      s.fader.setAttribute('aria-label', `Level of ${t.name}`);
      s.fader.setAttribute('aria-valuetext', `${Math.round(t.level * 100)}%`);
      s.arm.disabled = locked;
      for (const [b, on, label] of [[s.arm, armed, 'Record on'], [s.mute, t.mute, 'Mute'], [s.solo, t.solo, 'Solo']] as const) {
        press(b, on);
        b.setAttribute('aria-label', `${label} ${t.name}`);
      }
      s.el.classList.toggle('recording', armed && recording);
      s.el.classList.toggle('waiting', armed && waiting);
      s.word.textContent = armed && recording ? 'Recording' : armed && waiting ? 'Get ready' : t.file ? '' : 'Empty';
    });
    menu.disabled = name.disabled = mode === 'busy' || mode === 'recording';
    start.disabled = back.disabled = forward.disabled = locked;
    loop.b.disabled = loop.info.disabled = click.b.disabled = click.info.disabled = locked;
    press(loop.b, song.loop.on);
    press(click.b, song.click.on);
    const range = song.loop.end ? `${formatTime(song.loop.start)} to ${formatTime(song.loop.end)}` : 'Set';
    loop.info.textContent = range;
    loop.info.setAttribute('aria-label', `Loop settings, ${range}`);
    click.info.textContent = `${song.click.bpm} BPM`;
    click.info.setAttribute('aria-label', `Metronome settings, ${song.click.bpm} BPM`);
    play.disabled = mode === 'busy' || (mode === 'idle' && length === 0 && !song.click.on);
    const running = mode === 'playing' || mode === 'recording';
    play.setAttribute('aria-label', running ? 'Stop' : 'Play');
    play.classList.toggle('running', running);
    play.replaceChildren(icon(running ? 'stop' : 'play'));
    record.disabled = mode !== 'recording' && locked;
    press(record, mode === 'recording');
    undo.disabled = mode !== 'idle' || locked || !song.undo;
    undo.setAttribute('aria-label', song.undo ? `Undo: ${song.undo.label}` : 'Undo');
    region.hidden = !song.loop.on;
    region.style.left = across(song.loop.start);
    region.style.width = `${((song.loop.end - song.loop.start) / span()) * 100}%`;
    bookmark.hidden = song.bookmark === null;
    bookmark.style.left = across(song.bookmark ?? 0);
    position.max = String(span() / RATE);
    position.value = String(rec.position / RATE);
    position.disabled = locked || length === 0;
    shown = span();
    draw();
    place();
    // Buttons in an open panel depend on whether the tape is running and what is on it. Beside the
    // mixer, a panel must also follow changes made with the mixer's own controls.
    const now = `${mode} ${locked} ${song.tracks.map((t) => t.file)}`;
    const elsewhere = board.contains(document.activeElement) || tools.contains(document.activeElement);
    if (panel && (now !== panelState || elsewhere)) panel.refresh();
    panelState = now;
  }

  function tick(): void {
    if (span() !== shown) update();
    place();
    position.value = String(rec.position / RATE);
    const recording = rec.mode === 'recording' && !!rec.live;
    if (recording) {
      draw(rec.armed);
      state.textContent = `Recording, ${formatTime(LIMIT - rec.position)} left`;
    } else if (rec.mode === 'recording' && rec.song) {
      const wait = rec.beginsAt - rec.position;
      state.textContent = wait > 0 ? `Count-in: ${Math.ceil(wait / beatLength(rec.song))}` : 'Waiting for the loop to start';
    }
  }

  let still = false;
  function levels(s: Status): void {
    const silent = s.tracks.every((v) => v === 0) && rec.mode !== 'recording';
    const recording = rec.mode === 'recording' && !!rec.live;
    if (silent && still) return;
    still = silent;
    for (const [i, strip] of strips.entries()) {
      for (const [side, bar] of strip.bars.entries()) {
        showLevel(bar, recording && i === rec.armed ? s.peak : s.tracks[i * 2 + side]);
        if (bar.top > 0) still = false;
      }
    }
  }

  /** The bar falls back smoothly, and its line stays at the latest peak for a second. */
  function showLevel(bar: (typeof strips)[0]['bars'][0], level: number): void {
    const now = performance.now();
    const height = level > 0.001 ? Math.min(100, 100 + (20 * Math.log10(level)) / 0.6) : 0;
    if (height >= bar.top || now - bar.since > 1000) {
      bar.top = Math.max(height, height >= bar.top ? 0 : bar.top - 4);
      if (height >= bar.top) bar.since = now;
    }
    bar.fill.style.transform = `scaleY(${height / 100})`;
    bar.hold.style.bottom = `${bar.top}%`;
    bar.hold.hidden = bar.top <= 0;
  }

  function notice(id: string, text: string | null): void {
    notices.querySelector(`[data-id="${id}"]`)?.remove();
    if (!text) return;
    const close = h('button', { type: 'button', className: 'quiet', textContent: 'OK' });
    const p = h('div', { className: 'notice' }, h('p', { textContent: text }), close);
    p.dataset.id = id;
    close.onclick = () => p.remove();
    notices.append(p);
  }

  return { el, update, tick, levels, notice, mixer };
}
