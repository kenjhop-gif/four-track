import type { CalibrationResult } from '../audio/calibration';
import { prefs } from '../prefs';
import { explain } from '../recorder';
import type { Recorder } from '../recorder';
import { beatLength, canMerge, formatTime, MAX_BPM, MIN_BPM, RATE, snap } from '../storage/songs';
import { AUTOMATIC, DEFAULT_BACKGROUND, LINE_PRESETS, makeTheme, parseHex, PRESETS } from '../theme/colour';
import { h, icon, knob, pagedSheet, pages, sheet, slider } from './dom';
import type { Panel } from './dom';

export const panText = (v: number) => (Math.abs(v) < 0.03 ? 'Centre' : `${Math.round(Math.abs(v) * 100)}% ${v < 0 ? 'left' : 'right'}`);

/** Every track's settings, one page each. */
export function trackPanel(rec: Recorder, index: number, close: () => void): Panel {
  return pages(rec.song!.tracks.map((t, i) => ({
    name: String(i + 1),
    title: t.name,
    build: () => trackPage(rec, i, close),
  })), index, close);
}

function trackPage(rec: Recorder, index: number, close: () => void): Node[] {
  const track = rec.song!.tracks[index];
  const name = h('input', { type: 'text', value: track.name, maxLength: 30 });
  name.onchange = () => {
    const value = name.value.trim();
    if (value) rec.editTrack(index, (t) => (t.name = value));
    else name.value = track.name;
  };
  const clear = h('button', { type: 'button', className: 'danger', textContent: 'Clear track', disabled: !track.file || rec.mode !== 'idle' || rec.locked });
  clear.onclick = () => {
    close();
    void rec.clear(index).then(() => rec.onNotice('cleared', `${track.name} is cleared. Tap Undo to bring it back.`));
  };
  const pan = knob({
    label: 'Pan', min: -1, max: 1, step: 0.05, value: track.pan, reset: 0, centred: true, show: panText,
    change: (v) => rec.editTrack(index, (t) => (t.pan = v)),
  });
  const timing = knob({
    label: 'Timing', min: -50, max: 50, step: 1, value: track.nudgeMs, reset: 0, centred: true,
    show: (v) => (v === 0 ? 'As recorded' : `${Math.abs(v)} ms ${v < 0 ? 'earlier' : 'later'}`),
    change: (v) => rec.editTrack(index, (t) => (t.nudgeMs = v)),
  });
  return [
    h('div', { className: 'knobs' }, pan.el, timing.el),
    h('label', { className: 'field' }, h('span', { textContent: 'Name' }), name),
    clear,
  ];
}

const percent = (v: number) => `${Math.round(v * 100)}%`;

/** A row of choices where exactly one is on. */
function choice<T>(label: string, options: { value: T; text: string }[], now: T, pick: (v: T) => void): HTMLElement {
  const buttons = options.map((o) => {
    const b = h('button', { type: 'button', textContent: o.text, attrs: { 'aria-pressed': String(o.value === now) } });
    b.onclick = () => {
      buttons.forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      pick(o.value);
    };
    return b;
  });
  return h('div', { className: 'choice', attrs: { role: 'group', 'aria-label': label } }, h('span', { textContent: label }), h('div', {}, ...buttons));
}

export type MixerPage = 'click' | 'loop' | 'master';

export function mixerPanel(rec: Recorder, page: MixerPage, close: () => void): Panel {
  return pages([
    { name: 'Click', title: 'Metronome', build: () => clickPage(rec) },
    { name: 'Loop', title: 'Loop', build: () => loopPage(rec) },
    { name: 'Merge', title: 'Merge tracks', build: () => masterPage(rec, close) },
  ], ['click', 'loop', 'master'].indexOf(page), close);
}

function clickPage(rec: Recorder): Node[] {
  const { click } = rec.song!;
  const on = h('button', { type: 'button', textContent: 'Metronome on', attrs: { 'aria-pressed': String(click.on) } });
  on.onclick = () => {
    rec.toggleClick();
    on.setAttribute('aria-pressed', String(click.on));
  };
  const tempo = slider('Tempo', MIN_BPM, MAX_BPM, 1, click.bpm, (v) => `${v} BPM`, (v) => rec.edit((s) => (s.click.bpm = v)));
  const range = tempo.querySelector('input')!;
  const by = (step: number, label: string, text: string) => {
    const b = h('button', { type: 'button', textContent: text, attrs: { 'aria-label': label } });
    b.onclick = () => {
      range.value = String(Number(range.value) + step);
      range.dispatchEvent(new Event('input'));
    };
    return b;
  };
  return [
    on, tempo,
    h('div', { className: 'pair' }, by(-1, 'Slower by 1', '−1'), by(1, 'Faster by 1', '+1')),
    choice('Beats in a bar', [2, 3, 4, 5, 6, 7].map((n) => ({ value: n, text: String(n) })), click.beats, (n) => rec.edit((s) => (s.click.beats = n))),
    choice('Count-in', [{ value: 0 as const, text: 'None' }, { value: 1 as const, text: '1 bar' }, { value: 2 as const, text: '2 bars' }], click.countInBars, (n) => rec.edit((s) => (s.click.countInBars = n))),
    slider('Click volume', 0, 1, 0.01, click.level, percent, (v) => rec.edit((s) => (s.click.level = v))),
    h('p', { className: 'hint', textContent: 'The count-in plays before a recording when the metronome is on.' }),
  ];
}

function loopPage(rec: Recorder): Node[] {
  const { loop } = rec.song!;
  const on = h('button', { type: 'button', textContent: 'Loop on', attrs: { 'aria-pressed': String(loop.on) } });
  const row = (which: 'start' | 'end') => {
    const name = which === 'start' ? 'Start' : 'End';
    const value = h('output', { className: 'loop-value' });
    const set = (label: string, text: string, to: () => number) => {
      const b = h('button', { type: 'button', textContent: text, attrs: { 'aria-label': label } });
      b.onclick = () => {
        rec.setLoopEnd(which, snap(rec.song!, to()));
        show();
      };
      return b;
    };
    const step = () => (rec.song!.click.on ? beatLength(rec.song!) : RATE / 10);
    return {
      show: () => (value.textContent = `${name} ${formatTime(rec.song!.loop[which], true)}`),
      el: h('div', { className: 'loop-row' }, value,
        set(`${name} earlier`, '−', () => rec.song!.loop[which] - step()),
        set(`${name} at the playhead`, 'Here', () => rec.position),
        set(`${name} later`, '+', () => rec.song!.loop[which] + step())),
    };
  };
  const rows = [row('start'), row('end')];
  const show = () => {
    on.setAttribute('aria-pressed', String(rec.song!.loop.on));
    rows.forEach((r) => r.show());
  };
  on.onclick = () => {
    rec.toggleLoop();
    show();
  };
  show();
  return [
    on, ...rows.map((r) => r.el),
    h('p', { className: 'hint', textContent: `"Here" uses the playhead's place. Steps are ${rec.song!.click.on ? 'one beat' : 'a tenth of a second'}${rec.song!.click.on ? '' : ', or one beat when the metronome is on'}.` }),
    h('p', { className: 'hint', textContent: 'Recording with the loop on captures one pass, from start to end, and then keeps playing.' }),
  ];
}

function masterPage(rec: Recorder, close: () => void): Node[] {
  const song = rec.song!;
  const from = new Set<number>();
  let to = -1;
  const go = h('button', { type: 'button', className: 'main', textContent: 'Merge' });
  const sources = song.tracks.map((t, i) => {
    const why = !t.file ? ', empty' : t.mute ? ', muted' : '';
    const b = h('button', { type: 'button', textContent: t.name + why, disabled: !canMerge(t), attrs: { 'aria-pressed': 'false' } });
    b.onclick = () => {
      if (!from.delete(i)) from.add(i);
      show();
    };
    return b;
  });
  const targets = song.tracks.map((t, i) => {
    const b = h('button', { type: 'button', textContent: t.name });
    b.onclick = () => {
      to = i;
      show();
    };
    return b;
  });
  const free = (i: number) => from.has(i) || !song.tracks[i].file;
  function show(): void {
    // The result may only land on a track that is empty or is itself being merged.
    if (to < 0 || !free(to)) to = from.size ? Math.min(...from) : -1;
    sources.forEach((b, i) => b.setAttribute('aria-pressed', String(from.has(i))));
    targets.forEach((b, i) => {
      b.disabled = !from.size || !free(i);
      b.setAttribute('aria-pressed', String(i === to));
    });
    go.disabled = from.size < 2 || rec.mode !== 'idle' || rec.locked;
  }
  go.onclick = () => {
    close();
    void rec.merge([...from].sort(), to);
  };
  show();
  return [
    h('p', { textContent: 'Combine two or more tracks into one to free up the others.' }),
    h('h3', { textContent: 'Merge these' }), h('div', { className: 'pair' }, ...sources),
    h('h3', { textContent: 'Into' }), h('div', { className: 'pair' }, ...targets),
    h('p', { className: 'hint', textContent: 'Levels are kept. Tracks are mono, so left and right positions are lost. Undo separates them again.' }),
    ...(rec.mode === 'idle' ? [] : [h('p', { className: 'hint', textContent: 'Stop playback to merge.' })]),
    go,
  ];
}

type Target = 'background' | 'lines';

/** The colour choices. In a song they can apply to that song alone. */
export function colourSheet(rec: Recorder, changed: () => void): void {
  pagedSheet([
    { name: 'Background', title: 'Background colour', build: () => colourPage(rec, 'background', changed) },
    { name: 'Lines', title: 'Line colour', build: () => colourPage(rec, 'lines', changed) },
  ], 0);
}

function colourPage(rec: Recorder, target: Target, changed: () => void): Node[] {
  const song = rec.song;
  const standard = target === 'background' ? DEFAULT_BACKGROUND : AUTOMATIC;
  const options = target === 'background' ? PRESETS : [{ name: 'Automatic', hex: AUTOMATIC }, ...LINE_PRESETS];
  let mine = !!song?.[target];
  const current = () => (mine && song?.[target]) || prefs[target];

  const pick = (hex: string) => {
    if (mine && song) rec.edit((s) => (s[target] = hex));
    else {
      prefs[target] = hex;
      if (song?.[target]) rec.edit((s) => (s[target] = null));
    }
    changed();
    show();
  };

  const scope = h('div', { className: 'pair', attrs: { role: 'group', 'aria-label': 'Use this colour for' } });
  const all = h('button', { type: 'button', textContent: 'All songs' });
  const one = h('button', { type: 'button', textContent: 'This song only' });
  all.onclick = () => {
    mine = false;
    if (song?.[target]) rec.edit((s) => (s[target] = null));
    changed();
    show();
  };
  one.onclick = () => {
    mine = true;
    pick(current());
  };
  scope.append(all, one);

  const swatches = options.map((p) => {
    const dot = h('span', { className: 'swatch', attrs: { 'aria-hidden': 'true' } });
    dot.style.background = p.hex === AUTOMATIC ? 'linear-gradient(135deg, #fff 50%, #000 50%)' : p.hex;
    const b = h('button', { type: 'button', className: 'preset' }, dot, p.name);
    b.onclick = () => pick(p.hex);
    return b;
  });
  const wheel = h('input', { type: 'color', attrs: { 'aria-label': 'Pick any colour' } });
  wheel.oninput = () => pick(wheel.value.toUpperCase());
  const hex = h('input', { type: 'text', maxLength: 7, spellcheck: false, autocapitalize: 'characters', attrs: { 'aria-label': 'Hex code' } });
  const note = h('p', { className: 'hint', attrs: { role: 'status' } });
  hex.oninput = () => {
    const ok = parseHex(hex.value);
    // Three digits are also the start of six, so wait for Enter or leaving the field.
    if (ok && hex.value.replace('#', '').length === 6) pick(ok);
  };
  hex.onchange = () => {
    const ok = parseHex(hex.value);
    if (ok) pick(ok);
    else if (hex.value) note.textContent = 'Use six characters from 0 to 9 and A to F, such as #8C3B2E.';
  };
  const reset = h('button', { type: 'button', textContent: 'Reset to default' });
  reset.onclick = () => {
    if (mine && song) {
      rec.edit((s) => (s[target] = null));
      mine = false;
      changed();
      show();
    } else pick(standard);
  };

  function show(): void {
    const now = current();
    const chosen = parseHex(now);
    const drawn = makeTheme(song?.background ?? prefs.background, target === 'lines' ? now : AUTOMATIC).edge;
    all.setAttribute('aria-pressed', String(!mine));
    one.setAttribute('aria-pressed', String(mine));
    swatches.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i].hex === now)));
    wheel.value = (chosen ?? drawn).toLowerCase();
    if (document.activeElement !== hex) hex.value = chosen ?? '';
    note.textContent = target === 'lines' && chosen && drawn !== chosen
      ? 'That colour is hard to see on this background, so the lines are drawn a little stronger.'
      : '';
  }
  show();
  return [...(song ? [scope] : []), h('div', { className: 'presets' }, ...swatches),
    h('div', { className: 'field custom' }, h('span', { textContent: 'Custom' }), wheel, hex), note, reset];
}

function describe(r: CalibrationResult): string {
  switch (r.problem) {
    case null:
      return 'Done. New recordings will line up with what you hear.';
    case 'silent':
      return 'No sound reached the microphone. Check that no other app is using it, then try again.';
    case 'quiet':
      return 'The chirps were too quiet. Turn the volume up or move the earpiece closer, then try again.';
    case 'unclear':
      return 'The chirps were not clear enough. Press the earpiece against the microphone in a quiet room, then try again.';
    case 'uneven':
      return 'The chirps did not agree with each other. Hold the earpiece still, then try again.';
  }
}

/** Resolves true once recording can go ahead, either measured or by choice. */
export async function measureSheet(rec: Recorder, why: 'never' | 'changed' | 'asked'): Promise<boolean> {
  const intro = {
    never: 'Sound takes a moment to leave the phone and come back, so the app needs to measure that before you record along to another track.',
    changed: 'The delay can change each time the microphone is switched on, so measure it again before recording along to another track.',
    asked: 'This lines up new recordings with what you hear.',
  }[why];
  const go = h('button', { type: 'button', className: 'main', textContent: 'Measure' });
  const skip = h('button', { type: 'button', textContent: 'Record without measuring' });
  const result = h('p', { className: 'result', attrs: { role: 'status' } });
  const s = sheet('Line up your recordings',
    h('p', { textContent: intro }),
    h('p', { textContent: 'Plug in the headphones you will use, set the volume to about half, and hold one earpiece against the phone\'s microphone. It takes about 15 seconds.' }),
    result, go, ...(why === 'changed' ? [skip] : []));
  go.onclick = async () => {
    go.disabled = skip.disabled = true;
    try {
      const r = await rec.measure((text) => (result.textContent = text));
      result.textContent = describe(r);
      if (r.ok) {
        go.textContent = why === 'asked' ? 'Close' : 'Continue';
        go.onclick = () => s.el.close('ok');
        skip.remove();
      }
    } catch (e) {
      result.textContent = explain(e);
    }
    go.disabled = skip.disabled = false;
  };
  skip.onclick = () => s.el.close('ok');
  return (await s.closed) === 'ok';
}

export async function settingsSheet(rec: Recorder, changed: () => void): Promise<void> {
  const colour = h('button', { type: 'button', textContent: 'Colours' });
  colour.onclick = () => colourSheet(rec, changed);

  const input = h('select', {}, new Option("Phone's choice", ''));
  const devices = rec.inputs.length ? rec.inputs : (await rec.engine.devices()).inputs;
  for (const d of devices) if (d.deviceId && d.deviceId !== 'default') input.add(new Option(d.label || 'Unnamed input', d.deviceId));
  input.value = prefs.input;
  if (input.selectedIndex < 0) input.value = '';
  input.onchange = () => void rec.setInput(input.value);

  const measure = h('button', { type: 'button', textContent: 'Measure the delay' });
  measure.onclick = () => void measureSheet(rec, 'asked');

  const space = h('p', { className: 'hint', textContent: 'Checking storage' });
  const kept = await navigator.storage.persisted().catch(() => false);
  const { usage = 0, quota = 0 } = await navigator.storage.estimate().catch(() => ({ usage: 0, quota: 0 }));
  const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);
  space.textContent = `Using ${size(usage)} of the ${size(quota)} Chrome allows. ${kept
    ? 'Chrome has agreed not to clear it to save space.'
    : 'Chrome may clear it if the phone runs very low on space. Installing the app to the home screen makes that less likely.'}`;

  sheet('Settings', colour,
    h('label', { className: 'field' }, h('span', { textContent: 'Input' }), input),
    h('p', { className: 'hint', textContent: 'Other inputs appear after you first allow the microphone.' }),
    measure,
    h('h3', { textContent: 'Storage' }), space,
    h('p', { className: 'hint', textContent: "Clearing Chrome's site data deletes your songs. Exporting copies arrives in a later version." }),
    h('p', { className: 'hint' }, h('a', { href: './timing.html', textContent: 'Open the timing test' })));
}

/** What each control does. */
export function helpSheet(): void {
  const row = (sign: Node | string, text: string) => h('li', {}, h('span', { className: 'sign' }, sign), h('span', { textContent: text }));
  const list = (...rows: HTMLElement[]) => h('ul', { className: 'help' }, ...rows);
  const dot = h('span', { className: 'dot red' });
  sheet('Help',
    h('h3', { textContent: 'Tracks' }), list(
      row('1', "Opens that track's panel. Swipe sideways to reach the next track."),
      row('Knob', 'Moves the track left or right. Drag up or down. Double-tap to centre it.'),
      row('Fader', 'Sets the level. Double-tap for 100%.'),
      row('R', 'Chooses the track to record on. The other tracks play while you record.'),
      row('M', 'Mutes the track.'),
      row('S', 'Plays only the tracks that have this on.')),
    h('h3', { textContent: 'Tape' }), list(
      row(icon('start'), 'Goes back to the bookmark, or to the start. Hold it to turn the loop on or off.'),
      row(icon('rewind'), 'Goes back 15 seconds.'),
      row(icon('play'), 'Plays and stops. Hold it to set a bookmark, or to remove one you are on.'),
      row(icon('forward'), 'Goes forward 15 seconds.'),
      row(dot, 'Records. Press it during playback to replace just that part, and again to finish.')),
    h('h3', { textContent: 'Tools' }), list(
      row(icon('loop'), 'Repeats a section. Recording then captures one pass of it.'),
      row(icon('click'), 'Plays a metronome, with a count-in before recording. Tap the tempo to change it.'),
      row(icon('undo'), 'Reverses the last recording, clear or merge.')),
    h('p', { className: 'hint', textContent: 'Use wired headphones when you record along to other tracks. Bluetooth delays the sound too much.' }));
}
