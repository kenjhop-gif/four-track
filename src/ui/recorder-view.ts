import { MAX_SECONDS } from '../audio/tape-core';
import type { Status } from '../audio/engine';
import type { Recorder } from '../recorder';
import { beatLength, formatTime, isAudible, PEAK_STEP, RATE, songLength, TRACK_COUNT } from '../storage/songs';
import { h, icon } from './dom';

export interface RecorderActions {
  back(): void;
  rename(): void;
  track(index: number): void;
  menu(): void;
  mixer(page: 'click' | 'loop' | 'master'): void;
}

const LIMIT = MAX_SECONDS * RATE;

/** The main screen. Built once per song, then updated in place. */
export function recorderView(rec: Recorder, act: RecorderActions): { el: HTMLElement; update(): void; tick(s: Status): void; notice(id: string, text: string | null): void } {
  const back = h('button', { type: 'button', className: 'square quiet', attrs: { 'aria-label': 'All songs' } }, icon('back'));
  const name = h('button', { type: 'button', className: 'quiet title' });
  const menu = h('button', { type: 'button', className: 'square quiet', attrs: { 'aria-label': 'Colour and settings' } }, icon('more'));
  const clock = h('span', { className: 'clock', textContent: '0:00.0' });
  const state = h('span', { className: 'state', attrs: { role: 'status' } });
  back.onclick = () => act.back();
  name.onclick = () => act.rename();
  menu.onclick = () => act.menu();

  const rows = Array.from({ length: TRACK_COUNT }, (_, i) => {
    const open = h('button', { type: 'button', className: 'quiet track-name' });
    const arm = h('button', { type: 'button', className: 'arm' });
    const mute = h('button', { type: 'button', textContent: 'Mute' });
    const canvas = h('canvas', { attrs: { 'aria-hidden': 'true' } });
    const head = h('div', { className: 'playhead' });
    const word = h('span', { className: 'lane-word' });
    const meter = h('div', { className: 'meter-fill' });
    const region = h('div', { className: 'region', hidden: true });
    const lane = h('div', { className: 'lane' }, region, canvas, head, word);
    open.onclick = () => act.track(i);
    arm.onclick = () => {
      rec.armed = i;
      update();
    };
    mute.onclick = () => rec.editTrack(i, (t) => (t.mute = !t.mute));
    lane.onpointerdown = (e) => {
      const box = lane.getBoundingClientRect();
      rec.seek(((e.clientX - box.left) / box.width) * span());
    };
    new ResizeObserver(() => draw(i)).observe(canvas);
    const el = h('section', { className: 'track' }, open, arm, mute, lane, h('div', { className: 'meter', attrs: { 'aria-hidden': 'true' } }, meter));
    return { el, open, arm, mute, canvas, region, head, word, meter };
  });

  const position = h('input', { type: 'range', min: '0', step: '0.1', className: 'position', attrs: { 'aria-label': 'Position in song' } });
  position.oninput = () => rec.seek(Number(position.value) * RATE);

  const button = (label: string, className: string, run: () => void) => {
    const text = h('span', { className: 'label', textContent: label });
    const b = h('button', { type: 'button', className });
    b.onclick = run;
    return { b, text };
  };
  const start = button('Start', 'round', () => rec.seek(0));
  start.b.append(icon('start'), start.text);
  start.b.setAttribute('aria-label', 'Return to start');
  const play = button('Play', 'round big', () => void (rec.mode === 'idle' ? rec.play() : rec.stop()));
  const record = button('Record', 'round big record', () => void rec.record());
  record.b.append(h('span', { className: 'dot', attrs: { 'aria-hidden': 'true' } }), record.text);
  const undo = button('Undo', 'round', () => void rec.undo());
  undo.b.append(icon('undo'), undo.text);

  // Holding the button is a shortcut. The loop button does the same and is easier to find.
  let hold = 0;
  let held = false;
  start.b.onpointerdown = () => {
    held = false;
    hold = window.setTimeout(() => {
      held = true;
      navigator.vibrate?.(20);
      rec.toggleLoop();
    }, 500);
  };
  start.b.onpointerup = start.b.onpointerleave = start.b.onpointercancel = () => clearTimeout(hold);
  start.b.oncontextmenu = (e) => e.preventDefault();
  start.b.onclick = () => {
    if (!held) rec.seek(rec.song?.loop.on ? rec.song.loop.start : 0);
    held = false;
  };

  const tool = (name: 'loop' | 'click', label: string, toggle: () => void) => {
    const text = h('span', { textContent: label });
    const b = h('button', { type: 'button', className: 'tool' }, icon(name), text);
    b.onclick = toggle;
    const info = h('button', { type: 'button', className: 'tool-info' });
    info.onclick = () => act.mixer(name);
    return { b, info };
  };
  const loop = tool('loop', 'Loop', () => rec.toggleLoop());
  const click = tool('click', 'Click', () => rec.toggleClick());
  const master = h('button', { type: 'button', className: 'tool-info', textContent: 'Merge' });
  master.onclick = () => act.mixer('master');
  const tools = h('div', { className: 'tools' }, loop.b, loop.info, click.b, click.info, master);

  const notices = h('div', { className: 'notices', attrs: { role: 'alert' } });
  const el = h('div', { className: 'recorder' },
    h('header', { className: 'top' }, back, name, h('div', { className: 'time' }, clock, state), menu),
    h('div', { className: 'tracks' }, ...rows.map((r) => r.el), h('div', { className: 'position-row' }, position)),
    notices, tools,
    h('footer', { className: 'transport' }, start.b, play.b, record.b, undo.b));

  /** The stretch of tape shown across the screen: the whole song, and at least 30 seconds. */
  function span(): number {
    const end = Math.max(rec.song ? songLength(rec.song) : 0, rec.position, rec.song?.loop.on ? rec.song.loop.end : 0);
    return Math.min(LIMIT, Math.max(1, Math.ceil((end * 1.02) / (30 * RATE))) * 30 * RATE);
  }

  function draw(i: number): void {
    const { canvas } = rows[i];
    const ratio = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * ratio);
    const high = Math.round(canvas.clientHeight * ratio);
    if (!w || !high || !rec.song) return;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== high) canvas.height = high;
    const g = canvas.getContext('2d')!;
    g.clearRect(0, 0, w, high);
    const css = getComputedStyle(canvas);
    const total = span() / PEAK_STEP;
    const saved = rec.peaks[i] ?? new Float32Array(0);
    const live = rec.mode !== 'idle' && rec.live && i === rec.armed ? rec.live : null;
    const from = live ? live.from / PEAK_STEP : 0;
    const until = live ? rec.position / PEAK_STEP : 0;
    const shift = (rec.song.tracks[i].nudgeMs / 1000) * 40;
    for (let x = 0; x < w; x++) {
      const a = Math.floor((x / w) * total);
      const b = Math.max(a + 1, Math.floor(((x + 1) / w) * total));
      let peak = 0;
      const isLive = live && a >= from && a <= until;
      for (let p = a; p < b; p++) peak = Math.max(peak, (isLive ? live.peaks[Math.floor(p - from)] : saved[Math.round(p - shift)]) || 0);
      // A curve that lifts quiet parts, so a soft recording is still visible.
      const size = peak > 0 ? Math.max(ratio, Math.min(1, peak) ** 0.6 * high * 0.94) : ratio;
      g.fillStyle = isLive ? '#FFFFFF' : css.color;
      g.globalAlpha = peak > 0 ? 1 : 0.5;
      g.fillRect(x, (high - size) / 2, 1, size);
    }
    g.globalAlpha = 1;
  }

  function place(): void {
    const at = `${Math.min(100, Math.max(0, (rec.position / span()) * 100))}%`;
    for (const r of rows) r.head.style.left = at;
    clock.textContent = formatTime(rec.position, true);
  }

  let shown = 0;
  function update(): void {
    const song = rec.song;
    if (!song) return;
    const { mode } = rec;
    const { locked } = rec;
    const idle = mode === 'idle' && !locked;
    const recording = mode === 'recording' && !!rec.live;
    const waiting = mode === 'recording' && !rec.live;
    const length = songLength(song);
    el.classList.toggle('is-recording', recording);
    name.textContent = song.name;
    name.setAttribute('aria-label', `Rename ${song.name}`);
    state.textContent = rec.status;
    rows.forEach((r, i) => {
      const t = song.tracks[i];
      const armed = i === rec.armed;
      r.open.textContent = t.name;
      r.open.setAttribute('aria-label', `${t.name} controls`);
      r.arm.textContent = armed ? 'Armed' : 'Arm';
      r.arm.setAttribute('aria-pressed', String(armed));
      r.arm.setAttribute('aria-label', `Record on ${t.name}`);
      r.arm.disabled = locked;
      r.mute.setAttribute('aria-pressed', String(t.mute));
      r.mute.setAttribute('aria-label', `Mute ${t.name}`);
      r.el.classList.toggle('armed', armed);
      r.el.classList.toggle('recording', armed && recording);
      r.el.classList.toggle('silent', !isAudible(song, i));
      r.el.classList.toggle('waiting', armed && waiting);
      r.word.textContent = armed && recording ? 'Recording' : armed && waiting ? 'Get ready' : t.file || recording ? '' : armed ? 'Empty, ready to record' : 'Empty';
      r.region.hidden = !song.loop.on;
      r.region.style.left = `${(song.loop.start / span()) * 100}%`;
      r.region.style.width = `${((song.loop.end - song.loop.start) / span()) * 100}%`;
      if (!recording && mode !== 'playing') r.meter.style.width = '0';
      draw(i);
    });
    back.disabled = menu.disabled = name.disabled = mode === 'busy' || mode === 'recording';
    start.b.disabled = locked;
    loop.b.disabled = loop.info.disabled = click.b.disabled = click.info.disabled = master.disabled = locked;
    loop.b.setAttribute('aria-pressed', String(song.loop.on));
    click.b.setAttribute('aria-pressed', String(song.click.on));
    const range = song.loop.end ? `${formatTime(song.loop.start)} to ${formatTime(song.loop.end)}` : 'Set';
    loop.info.textContent = range;
    loop.info.setAttribute('aria-label', `Loop settings, ${range}`);
    click.info.textContent = `${song.click.bpm} BPM`;
    click.info.setAttribute('aria-label', `Metronome settings, ${song.click.bpm} BPM`);
    play.b.disabled = mode === 'busy' || (mode === 'idle' && length === 0 && !song.click.on);
    const stop = mode === 'playing' || mode === 'recording';
    play.text.textContent = stop ? 'Stop' : 'Play';
    play.b.replaceChildren(icon(stop ? 'stop' : 'play'), play.text);
    record.b.disabled = mode !== 'recording' && locked;
    record.b.setAttribute('aria-pressed', String(mode === 'recording'));
    undo.b.disabled = !idle || !song.undo;
    undo.b.setAttribute('aria-label', song.undo ? `Undo: ${song.undo.label}` : 'Undo');
    position.max = String(span() / RATE);
    position.value = String(rec.position / RATE);
    position.disabled = locked || length === 0;
    shown = span();
    place();
  }

  function tick(s: Status): void {
    if (span() !== shown) update();
    place();
    position.value = String(rec.position / RATE);
    const recording = rec.mode === 'recording' && !!rec.live;
    rows.forEach((r, i) => {
      const level = recording && i === rec.armed ? s.peak : s.tracks[i];
      r.meter.style.width = `${level > 0 ? Math.max(0, Math.min(100, 100 + (20 * Math.log10(level)) / 0.6)) : 0}%`;
    });
    if (recording) {
      draw(rec.armed);
      state.textContent = `Recording, ${formatTime(LIMIT - rec.position)} left`;
    } else if (rec.mode === 'recording' && rec.song) {
      const left = rec.beginsAt - rec.position;
      state.textContent = left > 0 ? `Count-in: ${Math.ceil(left / beatLength(rec.song))}` : 'Waiting for the loop to start';
    }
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

  return { el, update, tick, notice };
}
