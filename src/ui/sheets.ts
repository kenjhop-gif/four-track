import type { CalibrationResult } from '../audio/calibration';
import { prefs } from '../prefs';
import { explain } from '../recorder';
import type { Recorder } from '../recorder';
import { DEFAULT_BACKGROUND, parseHex, PRESETS } from '../theme/colour';
import { h, sheet, slider } from './dom';

export function trackSheet(rec: Recorder, index: number): void {
  const track = rec.song!.tracks[index];
  const name = h('input', { type: 'text', value: track.name, maxLength: 30 });
  name.onchange = () => {
    const value = name.value.trim();
    if (value) rec.editTrack(index, (t) => (t.name = value));
    else name.value = track.name;
  };
  const solo = h('button', { type: 'button', textContent: 'Solo', attrs: { 'aria-pressed': String(track.solo) } });
  solo.onclick = () => {
    rec.editTrack(index, (t) => (t.solo = !t.solo));
    solo.setAttribute('aria-pressed', String(track.solo));
  };
  const clear = h('button', { type: 'button', className: 'danger', textContent: 'Clear track', disabled: !track.file || rec.mode !== 'idle' });
  const s = sheet(track.name,
    h('label', { className: 'field' }, h('span', { textContent: 'Name' }), name),
    slider('Level', 0, 1.25, 0.01, track.level, (v) => `${Math.round(v * 100)}%`, (v) => rec.editTrack(index, (t) => (t.level = v))),
    slider('Pan', -1, 1, 0.05, track.pan, (v) => (Math.abs(v) < 0.03 ? 'Centre' : `${Math.round(Math.abs(v) * 100)}% ${v < 0 ? 'left' : 'right'}`), (v) => rec.editTrack(index, (t) => (t.pan = v))),
    slider('Timing', -50, 50, 1, track.nudgeMs, (v) => (v === 0 ? 'As recorded' : `${Math.abs(v)} ms ${v < 0 ? 'earlier' : 'later'}`), (v) => rec.editTrack(index, (t) => (t.nudgeMs = v))),
    solo, clear);
  clear.onclick = () => {
    s.el.close();
    void rec.clear(index).then(() => rec.onNotice('cleared', `${track.name} is cleared. Tap Undo to bring it back.`));
  };
}

/** The colour choice. In a song it can apply to that song alone. */
export function colourSheet(rec: Recorder, changed: () => void): void {
  const song = rec.song;
  let mine = !!song?.background;
  const current = () => (mine && song?.background) || prefs.background;

  const pick = (hex: string) => {
    if (mine && song) rec.edit((s) => (s.background = hex));
    else {
      prefs.background = hex;
      if (song?.background) rec.edit((s) => (s.background = null));
    }
    changed();
    show();
  };

  const scope = h('div', { className: 'pair', attrs: { role: 'group', 'aria-label': 'Use this colour for' } });
  const all = h('button', { type: 'button', textContent: 'All songs' });
  const one = h('button', { type: 'button', textContent: 'This song only' });
  all.onclick = () => {
    mine = false;
    if (song?.background) rec.edit((s) => (s.background = null));
    changed();
    show();
  };
  one.onclick = () => {
    mine = true;
    pick(current());
  };
  scope.append(all, one);

  const swatches = PRESETS.map((p) => {
    const dot = h('span', { className: 'swatch', attrs: { 'aria-hidden': 'true' } });
    dot.style.background = p.hex;
    const b = h('button', { type: 'button', className: 'preset' }, dot, p.name);
    b.onclick = () => pick(p.hex);
    return b;
  });
  const wheel = h('input', { type: 'color', attrs: { 'aria-label': 'Pick any colour' } });
  wheel.oninput = () => pick(wheel.value.toUpperCase());
  const hex = h('input', { type: 'text', maxLength: 7, spellcheck: false, autocapitalize: 'characters', attrs: { 'aria-label': 'Hex code' } });
  const wrong = h('p', { className: 'hint', attrs: { role: 'alert' } });
  hex.oninput = () => {
    const ok = parseHex(hex.value);
    // Three digits are also the start of six, so wait for Enter or leaving the field.
    if (ok && hex.value.replace('#', '').length === 6) pick(ok);
  };
  hex.onchange = () => {
    const ok = parseHex(hex.value);
    wrong.textContent = ok ? '' : 'Use six characters from 0 to 9 and A to F, such as #8C3B2E.';
    if (ok) pick(ok);
  };
  const reset = h('button', { type: 'button', textContent: 'Reset to default' });
  reset.onclick = () => {
    if (mine && song) {
      rec.edit((s) => (s.background = null));
      mine = false;
      changed();
      show();
    } else pick(DEFAULT_BACKGROUND);
  };

  function show(): void {
    const now = current();
    all.setAttribute('aria-pressed', String(!mine));
    one.setAttribute('aria-pressed', String(mine));
    swatches.forEach((b, i) => b.setAttribute('aria-pressed', String(PRESETS[i].hex === now)));
    wheel.value = now.toLowerCase();
    if (document.activeElement !== hex) hex.value = now;
  }
  show();
  sheet('Background colour', ...(song ? [scope] : []), h('div', { className: 'presets' }, ...swatches),
    h('div', { className: 'field custom' }, h('span', { textContent: 'Custom' }), wheel, hex), wrong, reset);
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
        go.textContent = why === 'asked' ? 'Close' : 'Start recording';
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
  const colour = h('button', { type: 'button', textContent: 'Background colour' });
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
