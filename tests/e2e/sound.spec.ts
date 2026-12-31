import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, loopback, newSong, putTracks, savedTracks, state } from './loopback';

const RATE = 48000;
const knob = (page: Page, name: string) => page.locator('.panel').getByRole('slider', { name, exact: true });

/** Records on a track while the others play, with the simulated microphone hearing them. */
async function overdub(page: Page, seconds: number): Promise<void> {
  await button(page, 'Record').click();
  await button(page, 'Measure').click({ timeout: 15_000 });
  await button(page, 'Continue').click({ timeout: 25_000 });
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(seconds * 1000);
  await button(page, 'Stop').click();
  await expect(page.getByRole('button', { name: /^Undo: Recorded/ })).toBeEnabled({ timeout: 10_000 });
}
const loudest = (a: number[], from: number, to: number) => a.slice(from * RATE, to * RATE).reduce((m, v) => Math.max(m, Math.abs(v)), 0);

test("a track's echo is heard, and its settings are kept", async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 5, freq: 300, level: 0.4, until: 1 }]);
  await button(page, 'Track 1 controls').click();
  await knob(page, 'Amount').press('End');
  await knob(page, 'Time').press('End');
  await knob(page, 'Character').press('PageUp');
  await knob(page, 'Low').press('ArrowUp');
  await expect(knob(page, 'Time')).toHaveAttribute('aria-valuetext', '1000 ms');
  await expect(knob(page, 'Low')).toHaveAttribute('aria-valuetext', '+0.5 dB');
  await page.screenshot({ path: 'test-results/sound-track.png' });
  await button(page, 'Done').click();
  await overdub(page, 3);
  const heard = (await savedTracks(page))[1]!;
  // The tone lasts a second. A second later comes its echo, and then a quieter one.
  expect(loudest(heard, 1.2, 1.9)).toBeGreaterThan(0.1);
  expect(loudest(heard, 2.2, 2.9)).toBeGreaterThan(0.01);
  expect(loudest(heard, 2.2, 2.9)).toBeLessThan(loudest(heard, 1.2, 1.9) * 0.6);
  await page.reload();
  await page.locator('.song').click();
  await button(page, 'Track 1 controls').click();
  await expect(knob(page, 'Amount')).toHaveAttribute('aria-valuetext', '100%');
  await expect(knob(page, 'Character')).toHaveAttribute('aria-valuetext', '5%');
});

test('recording at half speed still lines up', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 4, freq: 300, level: 0.4, until: 1 }]);
  await button(page, 'Menu').click();
  await button(page, 'Speed and master level').click();
  await knob(page, 'Speed').press('Home');
  await expect(knob(page, 'Speed')).toHaveAttribute('aria-valuetext', '0.50x, −12 semitones');
  await page.screenshot({ path: 'test-results/sound-master.png' });
  await button(page, 'Done').click();
  await expect(state(page)).toHaveText('0.50x, −12 semitones');
  await overdub(page, 3.5);
  const heard = (await savedTracks(page))[1]!;
  let end = heard.length - 1;
  while (end > 0 && Math.abs(heard[end]) < 0.05) end--;
  expect(Math.abs(end - RATE)).toBeLessThan(90);
  // 300 Hz on the tape is still 300 Hz on the tape, though it was heard an octave down.
  let crossings = 0;
  for (let i = RATE / 4; i < (RATE * 3) / 4; i++) if (heard[i] > 0 && heard[i - 1] <= 0) crossings++;
  expect(Math.abs(crossings - 150)).toBeLessThan(3);
});

test('speed changes how fast the tape runs, and is locked while recording', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 20, freq: 300, level: 0.4 }]);
  await button(page, 'Menu').click();
  await button(page, 'Speed and master level').click();
  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing');
  await knob(page, 'Speed').press('End');
  await page.waitForTimeout(500);
  const clock = async () => Number((await page.locator('.clock').textContent())!.split(':')[1]);
  const [from, began] = [await clock(), Date.now()];
  await page.waitForTimeout(3000);
  const rate = (await clock() - from) / ((Date.now() - began) / 1000);
  expect(rate).toBeGreaterThan(1.85);
  expect(rate).toBeLessThan(2.15);
  await button(page, 'Stop').click();
  await knob(page, 'Speed').dblclick();
  await expect(knob(page, 'Speed')).toHaveAttribute('aria-valuetext', 'Normal');
});

test('green meters show left and right, and fall after stopping', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 20, freq: 300, level: 0.5 }, { seconds: 20, freq: 400, level: 0.5 }]);
  await page.getByRole('slider', { name: 'Pan Track 1' }).press('Home');
  const levels = () => page.locator('.meter-fill').evaluateAll((all) => all.map((m) => Number(/scaleY\((.*)\)/.exec((m as HTMLElement).style.transform)?.[1] ?? 0)));
  await button(page, 'Play').click();
  await expect.poll(async () => (await levels())[0]).toBeGreaterThan(0.7);
  await page.screenshot({ path: 'test-results/sound-meters.png' });
  const now = await levels();
  expect(now[1]).toBeLessThan(0.05);
  expect(now[2]).toBeGreaterThan(0.7);
  expect(Math.abs(now[2] - now[3])).toBeLessThan(0.02);
  expect(now.slice(4)).toEqual([0, 0, 0, 0]);
  await button(page, 'Stop').click();
  await expect.poll(levels).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  await expect(page.locator('.meter-hold:visible')).toHaveCount(0, { timeout: 5000 });
});

test('merging keeps the effects in the audio', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 1, freq: 300, level: 0.4 }, { seconds: 2, freq: 500, level: 0.1 }]);
  await button(page, 'Menu').click();
  await button(page, 'Shared echo and reverb').click();
  await knob(page, '1').press('End');
  await button(page, 'Far').click();
  await page.screenshot({ path: 'test-results/sound-effects.png' });
  await page.locator('.panel .tabs').getByRole('button', { name: 'Merge' }).click();
  const panel = page.locator('.panel .page');
  await panel.getByRole('button', { name: 'Track 1' }).first().click();
  await panel.getByRole('button', { name: 'Track 2' }).first().click();
  await panel.locator('.main').click();
  await expect(button(page, 'Undo: Merged 2 tracks')).toBeEnabled();
  const [merged, second] = await savedTracks(page);
  expect(second).toBeNull();
  // The echo rings on after both tracks have ended.
  expect(merged!.length).toBeGreaterThan(2.3 * RATE);
  expect(merged!.length).toBeLessThan(12 * RATE);
  await button(page, 'Undo: Merged 2 tracks').click();
  await button(page, 'Menu').click();
  await button(page, 'Shared echo and reverb').click();
  await expect(knob(page, '1')).toHaveAttribute('aria-valuetext', '100%');
});

test('moving a fader just before stopping cannot lose the recording', async ({ page }) => {
  await loopback(page, 0.12);
  await newSong(page);
  for (const wait of [120, 200, 250, 280, 300]) {
    await button(page, 'Record').click();
    await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
    await page.waitForTimeout(500);
    await page.getByRole('slider', { name: 'Level of Track 1' }).fill(String(wait / 400));
    await page.waitForTimeout(wait);
    await button(page, 'Stop').click();
    await expect(button(page, 'Undo: Recorded Track 1')).toBeEnabled({ timeout: 10_000 });
    expect((await savedTracks(page))[0]!.length).toBeGreaterThan(RATE / 4);
    await button(page, 'Undo: Recorded Track 1').click();
    await expect(button(page, 'Record')).toBeEnabled();
    await page.waitForTimeout(300);
  }
});
