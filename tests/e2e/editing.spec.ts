import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, loopback, newSong, play, putTracks, savedTracks, state } from './loopback';

const RATE = 48000;

async function measure(page: Page): Promise<void> {
  await button(page, 'Measure').click({ timeout: 15_000 });
  await button(page, 'Continue').click({ timeout: 25_000 });
}

/** The largest jump between neighbouring samples in a stretch of audio. */
function jump(audio: number[], from: number, to: number): number {
  let worst = 0;
  for (let i = Math.max(1, from); i < Math.min(audio.length, to); i++) worst = Math.max(worst, Math.abs(audio[i] - audio[i - 1]));
  return worst;
}

test('a two-second punch-in during playback changes only that section, with smooth edges', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 14, freq: 200, level: 0.3 }]);
  await button(page, 'Record on Track 1').click();
  const [before] = await savedTracks(page);

  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing');
  await button(page, 'Record').click();
  await measure(page);
  await expect(page.getByText(/microphone is ready/)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(3000);
  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording');
  // The player's own sharp notes would look like clicks, so they stay away from the edges.
  await page.waitForTimeout(500);
  await play(page, true);
  await page.waitForTimeout(800);
  await page.screenshot({ path: 'test-results/edit-punch.png' });
  await play(page, false);
  await page.waitForTimeout(600);
  await button(page, 'Record').click();
  // Playback carries on, and the new audio takes over from the silence.
  await expect(state(page)).toHaveText('Playing', { timeout: 5000 });
  await button(page, 'Stop').click();
  await expect(button(page, 'Undo: Recorded Track 1')).toBeEnabled();

  const [after] = await savedTracks(page);
  expect(after!.length).toBe(before!.length);
  const changed = after!.map((v, i) => (v !== before![i] ? i : -1)).filter((i) => i >= 0);
  const [first, last] = [changed[0], changed.at(-1)!];
  expect((last - first) / RATE).toBeGreaterThan(1.8);
  expect((last - first) / RATE).toBeLessThan(2.6);
  expect(Math.max(...after!.slice(first + 9600, last - 9600).map(Math.abs))).toBeGreaterThan(0.1);
  const normal = jump(before!, 0, before!.length);
  for (const edge of [first, last]) expect(jump(after!, edge - 200, edge + 200)).toBeLessThan(normal * 1.5);

  await button(page, 'Undo: Recorded Track 1').click();
  await expect(button(page, 'Undo')).toBeDisabled();
  await page.waitForTimeout(500);
  const undone = (await savedTracks(page))[0]!;
  expect(undone.length === before!.length && undone.every((v, i) => v === before![i])).toBe(true);
});

test('counts in, records one pass of the loop on the beat, and keeps playing', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await button(page, /^Metronome settings/).click();
  await button(page, 'Metronome on').click();
  await page.getByRole('slider', { name: 'Tempo' }).fill('119');
  await button(page, 'Faster by 1').click();
  await button(page, '2 bars').click();
  await page.screenshot({ path: 'test-results/edit-click.png' });
  await page.locator('.panel .tabs').getByRole('button', { name: 'Loop' }).click();
  await button(page, 'Loop on').click();
  await button(page, 'Start later').click();
  await button(page, 'Start later').click();
  for (let i = 0; i < 9; i++) await button(page, 'End earlier').click();
  await page.screenshot({ path: 'test-results/edit-loop.png' });
  await button(page, 'Done').click();
  await expect(button(page, /^Loop settings/)).toHaveText('0:01 to 0:03');

  await button(page, 'Record').click();
  await measure(page);
  await expect(state(page)).toContainText('Count-in', { timeout: 10_000 });
  await page.screenshot({ path: 'test-results/edit-countin.png' });
  await expect(state(page)).toContainText('Recording', { timeout: 6000 });
  await expect(state(page)).toHaveText('Playing', { timeout: 6000 });
  await page.waitForTimeout(3000);
  await expect(state(page)).toHaveText('Playing');
  await page.screenshot({ path: 'test-results/edit-looping.png' });
  await button(page, 'Stop').click();

  // At 120 BPM a beat is 24000 samples. The loop runs from beat 2 to beat 7.
  const [one] = await savedTracks(page);
  expect(one!.length).toBe(7 * 24000);
  expect(one!.slice(0, 2 * 24000).every((v) => v === 0)).toBe(true);
  // The microphone hears the click, which should land on the beat.
  for (const beat of [3, 4, 5, 6]) {
    const from = beat * 24000 - 2000;
    const at = one!.slice(from, from + 4000).findIndex((v) => Math.abs(v) > 0.02);
    expect(Math.abs(at - 2000)).toBeLessThan(5);
  }
});

test('stopping during the count-in records nothing', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await button(page, 'Click').click();
  await button(page, 'Record').click();
  await measure(page);
  await expect(state(page)).toContainText('Count-in', { timeout: 10_000 });
  await button(page, 'Stop').click();
  await expect(state(page)).toHaveText('');
  await expect(page.locator('.clock')).toHaveText('0:00.0');
  await expect(page.locator('.notice')).toHaveCount(0);
  expect((await savedTracks(page)).every((t) => !t)).toBe(true);
  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
});

test('merge combines tracks, frees the sources, and can be undone', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 2, freq: 200, level: 0.3 }, { seconds: 3, freq: 330, level: 0.2 }, { seconds: 1, freq: 500, level: 0.1 }]);
  const before = await savedTracks(page);
  await button(page, 'Mute Track 3').click();
  await button(page, 'Menu').click();
  await button(page, 'Merge tracks').click();
  const panel = page.locator('.panel .page');
  await expect(panel.getByRole('button', { name: 'Track 3, muted' })).toBeDisabled();
  await panel.getByRole('button', { name: 'Track 1' }).first().click();
  await expect(panel.locator('.main')).toBeDisabled();
  await panel.getByRole('button', { name: 'Track 2' }).first().click();
  await panel.getByRole('button', { name: 'Track 4' }).last().click();
  await page.screenshot({ path: 'test-results/edit-merge.png' });
  await panel.locator('.main').click();
  await expect(button(page, 'Undo: Merged 2 tracks')).toBeEnabled();
  const after = await savedTracks(page);
  expect(after.map((t) => t?.length ?? 0)).toEqual([0, 0, RATE, 3 * RATE]);
  for (const i of [500, 40000, 120000]) expect(after[3]![i]).toBeCloseTo(0.8 * ((before[0]![i] ?? 0) + before[1]![i]), 5);
  await button(page, 'Undo: Merged 2 tracks').click();
  await expect(button(page, 'Undo')).toBeDisabled();
  await page.waitForTimeout(500);
  expect(JSON.stringify(await savedTracks(page)) === JSON.stringify(before)).toBe(true);
});

test('panels change with a swipe, and holding the start button loops', async ({ browser }) => {
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 360, height: 700 } });
  const page = await context.newPage();
  await newSong(page);
  await putTracks(page, [{ seconds: 4, freq: 200, level: 0.3 }]);
  await button(page, 'Track 1 controls').click();
  const swipe = (dx: number) => page.locator('.panel h2').evaluate((el, dx) => {
    const at = (x: number) => new Touch({ identifier: 1, target: el, clientX: x, clientY: 300 });
    el.dispatchEvent(new TouchEvent('touchstart', { touches: [at(180)], changedTouches: [at(180)], bubbles: true }));
    el.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [at(180 + dx)], bubbles: true }));
  }, dx);
  await swipe(-120);
  await expect(page.locator('.panel h2')).toHaveText('Track 2');
  await swipe(120);
  await expect(page.locator('.panel h2')).toHaveText('Track 1');
  await button(page, 'Done').click();
  await page.getByRole('button', { name: 'Return to start' }).click({ delay: 700 });
  await expect(button(page, 'Loop')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(page, /^Loop settings/)).toHaveText('0:00 to 0:04');
  await page.screenshot({ path: 'test-results/edit-small.png' });
  // Every control is big enough to touch. Mute and solo share a strip, so they are narrower but as tall.
  const small = await page.locator('button:visible').evaluateAll((all) =>
    all.map((b) => [b.getAttribute('aria-label') ?? b.textContent, b.getBoundingClientRect()] as const)
      .filter(([, r]) => r.width < 38 || r.height < 47.5 || r.right > innerWidth).map(([n, r]) => `${n} ${r.width}x${r.height}`));
  expect(small).toEqual([]);
  await context.close();
});

test('line colour changes separately from the background', async ({ page }) => {
  await newSong(page);
  await putTracks(page, [{ seconds: 4, freq: 200, level: 0.3 }]);
  const colour = () => page.evaluate(() => ['--bg', '--wave', '--edge'].map((v) => document.documentElement.style.getPropertyValue(v)));
  await button(page, 'Menu').click();
  await button(page, 'Colours').click();
  await button(page, 'Navy').click();
  await button(page, 'Lines').click();
  await button(page, 'Amber').click();
  await page.screenshot({ path: 'test-results/edit-lines.png' });
  expect(await colour()).toEqual(['#1B2A49', '#FFB000', '#FFB000']);
  await button(page, 'Done').click();
  await page.screenshot({ path: 'test-results/edit-amber.png' });
  await page.reload();
  expect(await colour()).toEqual(['#1B2A49', '#FFB000', '#FFB000']);
});

/** How strongly one pitch is present. A steady tone gives its own height. */
function tone(audio: number[], freq: number): number {
  let [re, im] = [0, 0];
  audio.forEach((v, i) => {
    re += v * Math.cos((2 * Math.PI * freq * i) / RATE);
    im += v * Math.sin((2 * Math.PI * freq * i) / RATE);
  });
  return (2 * Math.hypot(re, im)) / audio.length;
}

test('every recorded track plays while another is recorded', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 9, freq: 200, level: 0.2 }, { seconds: 9, freq: 330, level: 0.2 }, { seconds: 9, freq: 500, level: 0.2 }]);
  await expect(button(page, 'Record on Track 4')).toHaveAttribute('aria-pressed', 'true');
  await button(page, 'Record').click();
  await measure(page);
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'test-results/edit-overdub.png' });
  await button(page, 'Stop').click();
  await expect(button(page, 'Undo: Recorded Track 4')).toBeEnabled({ timeout: 10_000 });
  // The simulated microphone hears whatever the app plays.
  const heard = (await savedTracks(page))[3]!.slice(RATE, 2 * RATE);
  for (const freq of [200, 330, 500]) expect(tone(heard, freq)).toBeGreaterThan(0.08);
  expect(tone(heard, 270)).toBeLessThan(0.01);
});

test('skips, bookmarks, knobs and faders', async ({ page }) => {
  await newSong(page);
  await page.screenshot({ path: 'test-results/edit-empty.png' });
  await expect(button(page, 'Play')).toBeHidden();
  await putTracks(page, [{ seconds: 40, freq: 200, level: 0.3 }]);
  const clock = page.locator('.clock');
  await button(page, 'Forward 15 seconds').click();
  await expect(clock).toHaveText('0:15.0');
  await button(page, 'Play').click({ delay: 700 });
  await expect(page.getByText(/Bookmark set at 0:15/)).toBeVisible();
  await button(page, 'Forward 15 seconds').click();
  await button(page, 'Return to start').click();
  await expect(clock).toHaveText('0:15.0');
  await button(page, 'Return to start').click();
  await expect(clock).toHaveText('0:00.0');
  const pan = page.getByRole('slider', { name: 'Pan Track 1' });
  const box = (await pan.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 20, box.y - 20);
  await page.mouse.up();
  await expect(pan).toHaveAttribute('aria-valuetext', '50% right');
  await pan.dblclick();
  await expect(pan).toHaveAttribute('aria-valuetext', 'Centre');
  await pan.press('ArrowLeft');
  await expect(pan).toHaveAttribute('aria-valuetext', '5% left');
  const fader = page.getByRole('slider', { name: 'Level of Track 1' });
  const track = (await fader.boundingBox())!;
  await page.mouse.click(track.x + track.width / 2, track.y + track.height - 8);
  expect(Number(await fader.inputValue())).toBeLessThan(0.2);
  await button(page, 'Help').click();
  await page.screenshot({ path: 'test-results/edit-help.png' });
  await button(page, 'Done').click();
  await page.screenshot({ path: 'test-results/edit-mixer.png' });
  await button(page, 'Track 1 controls').click();
  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing');
  await page.screenshot({ path: 'test-results/edit-track.png' });
});

test('the whole mixer fits any laptop window without scrolling', async ({ page }) => {
  await newSong(page);
  await putTracks(page, [{ seconds: 20, freq: 200, level: 0.3 }]);
  // The longest labels the tool row has to hold.
  await button(page, 'Loop').click();
  await button(page, 'Click').click();
  for (const [width, height] of [[1366, 625], [1280, 577], [1280, 500], [1536, 730], [1920, 950], [1024, 560], [760, 600], [900, 420], [412, 860], [360, 700]]) {
    await page.setViewportSize({ width, height });
    const m = await page.evaluate(() => {
      const stage = document.querySelector('.stage')!;
      const all = [...document.querySelectorAll('.recorder button, .fader, .knob, .tape')].map((b) => b.getBoundingClientRect());
      return {
        hidden: stage.scrollHeight - stage.clientHeight + document.documentElement.scrollHeight - innerHeight,
        outside: all.filter((r) => r.bottom > innerHeight + 0.5 || r.right > innerWidth + 0.5 || r.top < 0).length,
        clipped: [...document.querySelectorAll('.tools button')].filter((b) => b.scrollWidth > b.clientWidth + 1).map((b) => `${b.textContent} ${b.scrollWidth} ${b.clientWidth}`),
        wide: document.querySelector('.recorder')!.getBoundingClientRect().width > 720,
        fader: document.querySelector('.fader')!.getBoundingClientRect().height,
      };
    });
    expect(m, `${width} by ${height}`).toMatchObject({ hidden: 0, outside: 0, clipped: [], wide: false });
    if (width === 1366) await page.screenshot({ path: 'test-results/edit-laptop.png' });
    expect(m.fader, `${width} by ${height}`).toBeGreaterThan(100);
  }
});
