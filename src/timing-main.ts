import './ui/timing.css';
import { Engine, UserError } from './audio/engine';
import { BLOCK_SECONDS } from './audio/tape-core';
import type { CalibrationResult } from './audio/calibration';
import { checkClicks, findShifts } from './audio/timing-check';
import type { TimingReport } from './audio/timing-check';
import { heardEnough, judge, LONG_SECONDS } from './timing-log';
import { Store } from './store';
import type { SavedDelay } from './store';
import { WaveformView } from './ui/waveform';

const CLICK = { on: true, bpm: 120, beats: 4 };
const SHORT_SECONDS = 15;
const SESSION = Math.random().toString(36).slice(2, 8);

const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as T;
const engine = new Engine();
const store = new Store();
const wave = new WaveformView($<HTMLCanvasElement>('wave'));

type Mode = 'idle' | 'busy' | 'recording' | 'playing';
type Kind = 'short' | 'long' | 'clap';

let mode: Mode = 'idle';
let recording: { kind: Kind; until: number } | null = null;
let device = store.log.at(-1)?.device ?? '';
let lastTake: Float32Array | null = null;
let stretches: Float32Array[] = [];
let beat = 1;
let clipped = false;
let fresh = false;
let inputs: string[] = [];
let wakeLock: WakeLockSentinel | null = null;

const signed = (v: number) => Math.abs(v) < 0.05 ? 'exactly on the click' : `${Math.abs(v).toFixed(1)} ms ${v >= 0 ? 'late' : 'early'}`;
const finite = (v: number) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

// ---- screen ----

function setMode(next: Mode, text: string): void {
  mode = next;
  $('status-text').textContent = text;
  $('status').classList.toggle('recording', next === 'recording');
  $('stop').hidden = next !== 'recording' && next !== 'playing';
  if (next === 'idle') {
    $('clock').textContent = '';
    $('meter').style.width = '0';
  }
  refresh();
}

function refresh(): void {
  const idle = mode === 'idle';
  const ready = idle && store.delay(device) !== null;
  $('calibrate').disabled = !idle;
  $('tone').disabled = !idle;
  for (const id of ['rec-short', 'rec-long', 'rec-clap']) $(id).disabled = !ready;
  for (const id of ['play', 'input', 'keep', 'earlier', 'later', 'clear']) $(id).disabled = !idle;
  $('need-cal').hidden = store.delay(device) !== null;
  $('nudge').textContent = `${store.nudge(device)} ms`;
  $<HTMLInputElement>('keep').checked = store.micStaysOn;

  $('device').textContent = device ? `For: ${device}` : 'Nothing measured yet.';
  $('checks').replaceChildren(
    ...judge([...store.log], device).map((c) => {
      const li = document.createElement('li');
      li.dataset.check = c.id;
      const state = document.createElement('span');
      state.className = `state ${c.state}`;
      state.textContent = { todo: 'To do', pass: 'Passed', fail: 'Failed' }[c.state];
      const title = document.createElement('span');
      title.textContent = c.title;
      const detail = document.createElement('small');
      detail.textContent = c.detail;
      li.append(state, title, detail);
      return li;
    }),
  );
}

function notice(id: string, text: string | null): void {
  const box = $<HTMLDivElement>('notices');
  let p = box.querySelector<HTMLParagraphElement>(`[data-id="${id}"]`);
  if (!text) return void p?.remove();
  if (!p) {
    p = document.createElement('p');
    p.className = 'notice';
    p.dataset.id = id;
    box.append(p);
  }
  p.textContent = text;
}

function fail(e: unknown): void {
  recording = null;
  releaseMic(true);
  notice('error', e instanceof UserError ? e.message : `Something went wrong. Reload the page and try again. (${String(e)})`);
  setMode('idle', 'Ready');
}

// ---- microphone and devices ----

async function prepare(): Promise<void> {
  notice('error', null);
  notice('clip', null);
  notice('devices', null);
  notice('stale', null);
  notice('dropout', null);
  clipped = false;
  await engine.start();
  engine.setClick(CLICK);
  const mic = await engine.openMic($<HTMLSelectElement>('input').value || null);
  const found = await engine.describeDevices();

  inputs = found.inputs.map((d) => d.label);
  const select = $<HTMLSelectElement>('input');
  const chosen = select.value;
  select.replaceChildren(new Option("Phone's choice", ''), ...found.inputs.filter((d) => d.deviceId && d.deviceId !== 'default').map((d) => new Option(d.label || 'Unnamed input', d.deviceId)));
  select.value = chosen;

  device = found.name;
  notice('processing', mic.processing.length
    ? `The phone kept ${mic.processing.join(' and ')} on, although the app asked for it to be off. This can damage music and upset timing. Try another input in Settings.`
    : null);
  notice('bluetooth', /bluetooth|airpods|buds|hands-free/i.test(device)
    ? 'This looks like a Bluetooth device. Its delay is long and keeps changing, so overdubs will be unreliable. Use wired headphones.'
    : null);
  $('status-text').textContent = 'Letting the sound settle';
  await engine.settle();
  notice('rate', engine.sampleRate !== 48000 ? `The phone is running at ${engine.sampleRate} Hz instead of 48000 Hz.` : null);
}

function releaseMic(force = false): void {
  if (force || !store.micStaysOn) engine.closeMic();
  void wakeLock?.release();
  wakeLock = null;
}

engine.onDevicesChanged = () => {
  if (device) notice('devices', 'Something was plugged in or unplugged. Measure the delay again before recording.');
};
engine.onMicLost = () => {
  if (mode === 'recording') void finish('The microphone stopped, so the recording ended early.');
};
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  if (mode === 'recording') void finish('You left the page, so the recording ended early.');
  else if (mode === 'idle') engine.closeMic();
});

// ---- calibration ----

/** True if the microphone has stayed open, with no dropouts, since this delay was measured. */
function isFresh(saved: SavedDelay): boolean {
  return saved.session === SESSION && saved.opening === engine.opening && (saved.dropouts ?? 0) === (engine.dropouts() ?? 0);
}

async function calibrate(): Promise<void> {
  setMode('busy', 'Getting ready');
  try {
    await prepare();
    setMode('busy', 'Listening. Hold the earpiece still.');
    const r = await engine.calibrate();
    store.add({
      kind: 'calibration', at: new Date().toISOString(), session: SESSION, device,
      ok: r.ok, problem: r.problem, delayMs: finite(r.delayMs), spreadMs: finite(r.spreadMs),
      eachMs: r.eachMs.map((v) => (v === null ? null : finite(v))),
      opening: engine.opening, latency: engine.latencyNow(),
      likeness: r.likeness, peak: Math.round(r.peak * 1000) / 1000,
    });
    if (r.ok) {
      store.setDelay(device, { delayMs: r.delayMs, spreadMs: r.spreadMs, at: new Date().toISOString(), session: SESSION, opening: engine.opening, dropouts: engine.dropouts() });
    }
    // Recording with a rough delay shows how the timing moves, which is what we need to find out.
    // It never replaces a good measurement, and the calibration still counts as failed.
    const before = store.delay(device);
    if (r.problem === 'uneven' && (!before || before.rough)) {
      store.setDelay(device, { delayMs: r.delayMs, spreadMs: r.spreadMs, at: new Date().toISOString(), session: SESSION, rough: true, opening: engine.opening, dropouts: engine.dropouts() });
    }
    const each = $('cal-each');
    each.hidden = !r.eachMs.some((v) => v !== null);
    each.textContent = `Each chirp, in ms: ${r.eachMs.map((v) => (v === null ? 'not heard' : v.toFixed(1))).join(', ')}`;
    const line = $('cal-result');
    line.hidden = false;
    line.textContent = describe(r);
    releaseMic();
    setMode('idle', r.ok ? 'Delay measured' : r.problem === 'uneven' ? 'Measured, but uneven' : 'Try again');
  } catch (e) {
    fail(e);
  }
}

function describe(r: CalibrationResult): string {
  switch (r.problem) {
    case 'silent':
      return 'No sound reached the microphone at all. Check that no other app is using it, then try again.';
    case 'quiet':
      return 'The chirps were too quiet. Turn the volume up or move the earpiece closer to the microphone, then try again.';
    case 'unclear':
      return 'The chirps were not clear enough. Press the earpiece against the microphone in a quiet room, then try again.';
    case 'uneven':
      return `The measurements differed by ${r.spreadMs.toFixed(1)} ms, so the phone's delay is not steady. You can still record, using the middle value of ${r.delayMs.toFixed(1)} ms.`;
    case null:
      return `The delay is ${r.delayMs.toFixed(1)} ms. The chirps agreed within ${r.spreadMs.toFixed(2)} ms.`;
  }
}

// ---- tone ----

async function tone(): Promise<void> {
  setMode('busy', 'Getting ready');
  try {
    await prepare();
    setMode('busy', 'Playing the tone. Hold the earpiece still.');
    const r = await engine.checkTone();
    store.add({
      kind: 'tone', at: new Date().toISOString(), session: SESSION, device,
      heard: r.heard, level: finite(r.level) ?? 0, skips: r.skips.slice(0, 40), wanderMs: finite(r.wanderMs),
    });
    const line = $('tone-result');
    line.hidden = false;
    line.textContent = !r.heard
      ? 'The tone was not clear enough. Press the earpiece against the microphone, turn the volume up, then try again.'
      : r.skips.length
        ? `Sound was dropped or repeated ${r.skips.length} time${r.skips.length > 1 ? 's' : ''} in ten seconds.`
        : `No skips. The timing drifted smoothly by ${r.wanderMs.toFixed(1)} ms.`;
    releaseMic();
    setMode('idle', r.heard ? 'Tone checked' : 'Try again');
  } catch (e) {
    fail(e);
  }
}

// ---- recording ----

async function record(kind: Kind): Promise<void> {
  setMode('busy', 'Getting ready');
  try {
    await prepare();
    const saved = store.delay(device);
    if (!saved) {
      releaseMic();
      notice('error', `The delay has not been measured for ${device}. Measure it first.`);
      return setMode('idle', 'Ready');
    }
    notice('stale', isFresh(saved) ? null
      : 'The delay may have changed since you last measured, because the microphone was closed or the phone missed some sound. For accurate timing, stop and measure the delay again.');
    wakeLock = (await navigator.wakeLock?.request('screen').catch(() => null)) ?? null;
    const rate = engine.sampleRate;
    const seconds = kind === 'long' ? LONG_SECONDS : SHORT_SECONDS;
    fresh = isFresh(saved);
    recording = { kind, until: seconds * rate };
    const bar = CLICK.beats * ((rate * 60) / CLICK.bpm);
    const delay = ((saved.delayMs - store.nudge(device)) / 1000) * rate;
    stretches = [];
    for (let t = 0; t < 4; t++) engine.setTrack(t, []);
    engine.startRecording(-bar, delay, 0, (i, data) => (stretches[i] = data));
    setMode('recording', 'Recording');
  } catch (e) {
    fail(e);
  }
}

async function finish(why: string | null = null): Promise<void> {
  if (mode !== 'recording' || !recording) return;
  const { kind } = recording;
  recording = null;
  setMode('busy', 'Measuring');
  try {
    const take = await engine.finishRecording();
    const latency = engine.latencyNow();
    releaseMic(why !== null);
    if (why) notice('error', why);
    const rate = engine.sampleRate;
    const audio = new Float32Array(take.end);
    stretches.forEach((d, i) => audio.set(d.subarray(0, Math.max(0, take.end - i * d.length)), Math.min(take.end, i * d.length)));
    if (audio.length < engine.sampleRate * 2) {
      if (!why) notice('error', 'That was too short to measure. Record at least two seconds.');
      return setMode('idle', 'Ready');
    }
    lastTake = audio;
    const report = checkClicks(audio, CLICK, rate);
    $('take').hidden = false;
    $('take-result').textContent = kind === 'clap' ? 'Compare your claps with the click below.' : describeTake(report, findShifts(report.offsets, rate).length - 1);
    const seconds = audio.length / rate;
    // An early stop is worth looking at, but it is not a fair run of the check.
    const wanted = kind === 'long' ? LONG_SECONDS : SHORT_SECONDS;
    if (kind !== 'clap' && seconds > wanted - 1) {
      store.add({
        kind: 'recording', at: new Date().toISOString(), session: SESSION, device,
        seconds: Math.round(seconds), expected: report.expected, found: report.found,
        medianMs: finite(report.medianMs), worstMs: finite(report.worstMs),
        startMs: finite(report.startMs), endMs: finite(report.endMs),
        delayMs: finite(store.delay(device)!.delayMs)!, nudgeMs: store.nudge(device),
        micKeptOpen: store.micStaysOn, dropouts: take.dropouts, missingSound: engine.missingSound(),
        freshDelay: fresh, opening: engine.opening, latency,
        shifts: findShifts(report.offsets, rate).slice(0, 60), roughDelay: store.delay(device)!.rough ?? false,
      });
    }
    if (take.dropouts) notice('dropout', 'The phone missed some sound during that recording, which can shift the timing. Measure the delay again before the next one.');
    if (take.lostSamples) notice('error', `${take.lostSamples} samples were lost because the phone was too busy. Close other apps and try again.`);
    beat = 1;
    wave.show(audio, CLICK, rate);
    labelWave();
    setMode('idle', 'Recording finished');
  } catch (e) {
    fail(e);
  }
}

function describeTake(r: TimingReport, moves: number): string {
  if (!heardEnough(r)) {
    return `Only ${r.found} of ${r.expected} clicks could be heard. Press the earpiece against the microphone, turn the volume up, and record again.`;
  }
  return `Typical result: ${signed(r.medianMs)}. The furthest of ${r.found} clicks was ${signed(r.worstMs)}.${moves > 0 ? ` The timing moved ${moves} time${moves > 1 ? 's' : ''} during the recording.` : ''}`;
}

function labelWave(): void {
  $('wave-label').textContent = `Beat ${beat} of ${wave.beats}. The white line is the click, and the shaded band is 10 ms either side.`;
}

function moveBeat(by: number): void {
  beat = Math.min(wave.beats, Math.max(0, beat + by));
  wave.lookAtBeat(beat);
  labelWave();
}

async function play(): Promise<void> {
  if (!lastTake) return;
  setMode('busy', 'Getting ready');
  try {
    await engine.start();
    const size = engine.sampleRate * BLOCK_SECONDS;
    engine.setTrack(0, Array.from({ length: Math.ceil(lastTake.length / size) }, (_, i) => {
      const block = new Float32Array(size);
      block.set(lastTake!.subarray(i * size, (i + 1) * size));
      return block;
    }));
    engine.play(0);
    setMode('playing', 'Playing');
  } catch (e) {
    fail(e);
  }
}

engine.onStatus = (s) => {
  if (mode === 'idle') return;
  const rate = engine.sampleRate;
  const db = s.peak > 0 ? 20 * Math.log10(s.peak) : -60;
  $('meter').style.width = `${Math.min(100, Math.max(0, (db + 60) / 0.6))}%`;
  $('meter').classList.toggle('clipping', s.peak >= 0.99);
  if (s.peak >= 0.99 && !clipped && mode !== 'playing') {
    clipped = true;
    notice('clip', 'The microphone signal is too loud and is distorting. Turn the volume down or move the earpiece slightly away.');
  }
  if (mode === 'recording' && recording) {
    if (s.position < 0) $('clock').textContent = 'Count-in';
    else $('clock').textContent = `${Math.max(0, Math.ceil((recording.until - s.position) / rate))} s left`;
    if (s.position >= recording.until) void finish();
  }
  if (mode === 'playing') {
    $('clock').textContent = `${Math.floor(s.position / rate)} s`;
    if (lastTake && s.position >= lastTake.length) stopPlaying();
  }
};

function stopPlaying(): void {
  engine.stop();
  setMode('idle', 'Ready');
}

// ---- results ----

async function copyResults(): Promise<void> {
  const text = JSON.stringify({
    version: 6,
    inputs,
    checks: judge([...store.log], device).map((c) => `${c.state}: ${c.title}. ${c.detail}`),
    device,
    session: SESSION,
    rate: engine.sampleRate,
    reportedLatencyMs: engine.reportedLatencyMs,
    browser: navigator.userAgent,
    log: store.log,
  }, null, 1);
  try {
    await navigator.clipboard.writeText(text);
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy results'), 2000);
  } catch {
    notice('error', 'Chrome would not copy the results. Take a screenshot of the checks instead.');
  }
}

$('calibrate').onclick = () => void calibrate();
$('tone').onclick = () => void tone();
$('rec-short').onclick = () => void record('short');
$('rec-long').onclick = () => void record('long');
$('rec-clap').onclick = () => void record('clap');
$('stop').onclick = () => (mode === 'playing' ? stopPlaying() : void finish());
$('play').onclick = () => void play();
$('beat-back').onclick = () => moveBeat(-1);
$('beat-next').onclick = () => moveBeat(1);
$('view-all').onclick = () => {
  wave.lookAtAll();
  $('wave-label').textContent = 'The whole recording. Tap Back or Next to look closely at one beat.';
};
$('copy').onclick = () => void copyResults();
$('earlier').onclick = () => { store.setNudge(device, store.nudge(device) - 1); refresh(); };
$('later').onclick = () => { store.setNudge(device, store.nudge(device) + 1); refresh(); };
$<HTMLInputElement>('keep').onchange = (e) => {
  store.micStaysOn = (e.target as HTMLInputElement).checked;
  if (!store.micStaysOn) releaseMic();
};
$('clear').onclick = () => { store.clearLog(); refresh(); };

refresh();
