import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { loopback } from './loopback';

const state = (page: Page) => page.locator('.state');
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

async function newSong(page: Page): Promise<void> {
  await page.goto('./');
  await button(page, 'New song').click();
  await expect(page.locator('.track')).toHaveCount(4);
}

async function recordFor(page: Page, seconds: number): Promise<void> {
  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(seconds * 1000);
  await button(page, 'Stop').click();
  await expect(state(page)).toHaveText('', { timeout: 10_000 });
}

/** Reads a song straight from storage, as audio. */
async function savedTracks(page: Page): Promise<(number[] | null)[]> {
  return page.evaluate(async () => {
    const songs = await (await navigator.storage.getDirectory()).getDirectoryHandle('songs');
    for await (const dir of songs.values()) {
      const d = dir as FileSystemDirectoryHandle;
      const song = JSON.parse(await (await (await d.getFileHandle('song.json')).getFile()).text());
      return Promise.all(song.tracks.map(async (t: { file: string | null }) =>
        t.file ? Array.from(new Float32Array(await (await (await d.getFileHandle(t.file)).getFile()).arrayBuffer())) : null));
    }
    return [];
  });
}

const play = (page: Page, on: boolean) => page.evaluate((v) => (window as unknown as { __play: (on: boolean) => void }).__play(v), on);

test('a second part lines up with the first, and the song survives closing the app', async ({ page, context }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await loopback(page, 0.15);
  await newSong(page);

  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await play(page, true);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/app-recording.png' });
  await page.waitForTimeout(2500);
  await button(page, 'Stop').click();
  await expect(button(page, 'Undo: Recorded Track 1')).toBeEnabled({ timeout: 10_000 });
  await play(page, false);

  // The second track hears only the first one played back, so it should be the same recording.
  await button(page, 'Record on Track 2').click();
  await button(page, 'Return to start').click();
  await button(page, 'Record').click();
  await button(page, 'Measure').click();
  await page.getByRole('button', { name: 'Start recording' }).click({ timeout: 25_000 });
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(3500);
  await button(page, 'Stop').click();
  await expect(button(page, 'Undo: Recorded Track 2')).toBeEnabled({ timeout: 10_000 });
  await page.screenshot({ path: 'test-results/app-two-tracks.png' });

  const [one, two] = await savedTracks(page);
  let best = { shift: 0, score: -1 };
  for (let shift = -600; shift <= 600; shift++) {
    let score = 0;
    for (let i = 48000; i < 48000 + 72000; i++) score += one![i] * two![i + shift];
    if (score > best.score) best = { shift, score };
  }
  expect(best.score).toBeGreaterThan(0);
  expect(Math.abs(best.shift)).toBeLessThanOrEqual(1);

  await page.close();
  const again = await context.newPage();
  await again.goto('./');
  await again.getByRole('button', { name: /Song 1/ }).first().click();
  await expect(again.locator('.lane-word').nth(0)).toHaveText('');
  await expect(again.locator('.lane-word').nth(2)).toContainText('Empty');
  expect((await savedTracks(again)).map((t) => t?.length ?? 0)).toEqual([one!.length, two!.length, 0, 0]);
  expect(errors).toEqual([]);
});

test('closing the app during a recording loses under 5 seconds', async ({ page, context }) => {
  await loopback(page, 0.05);
  await newSong(page);
  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await play(page, true);
  await page.waitForTimeout(9000);
  const at = await page.locator('.clock').textContent();
  await page.close({ runBeforeUnload: false });

  const again = await context.newPage();
  await again.goto('./');
  await expect(again.getByText('Recording recovered')).toBeVisible();
  await again.screenshot({ path: 'test-results/app-recover.png' });
  // Putting the question off must not let a new recording replace the rescued one.
  await button(again, 'Close').click();
  await again.locator('.song').click();
  await button(again, 'Record').click();
  await expect(again.getByText(/earlier recording has not been put/)).toBeVisible();
  await again.goBack();
  await button(again, 'Keep it').click();
  await expect(again.getByText(/The recording is in Song 1/)).toBeVisible();
  const [one] = await savedTracks(again);
  const recorded = Number(at!.split(':')[1]);
  expect(recorded).toBeGreaterThan(8);
  expect(recorded - one!.length / 48000).toBeLessThan(5);
  await again.reload();
  await expect(again.getByRole('heading', { name: 'Songs' })).toBeVisible();
  await expect(again.getByText('Recording recovered')).toHaveCount(0);
});

test('opens and records with no network', async ({ page, context }) => {
  await loopback(page, 0.05);
  await page.goto('./');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(500);
  await context.setOffline(true);
  await page.reload();
  await button(page, 'New song').click();
  await recordFor(page, 2);
  await expect(button(page, 'Undo: Recorded Track 1')).toBeEnabled();
  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing');
  // Playback stops by itself at the end and returns to the start.
  await expect(state(page)).toHaveText('', { timeout: 6000 });
  await expect(page.locator('.clock')).toHaveText('0:00.0');
  await page.goto('./timing.html');
  await expect(page.locator('#calibrate')).toBeEnabled();
});

test('clear, undo, track settings, and managing songs', async ({ page }) => {
  await loopback(page, 0.05);
  await newSong(page);
  await recordFor(page, 2);
  await button(page, 'Track 1 controls').click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Guitar');
  await page.getByRole('textbox', { name: 'Name' }).press('Tab');
  await page.getByRole('slider', { name: 'Level' }).fill('0.5');
  await button(page, 'Solo').click();
  await page.screenshot({ path: 'test-results/app-track.png' });
  await button(page, 'Clear track').click();
  await expect(page.locator('.lane-word').first()).toContainText('Empty');
  await button(page, 'Undo: Cleared Guitar').click();
  await expect(page.locator('.lane-word').first()).toHaveText('');
  await expect(button(page, 'Undo')).toBeDisabled();
  await button(page, 'Mute Guitar').click();
  await expect(button(page, 'Mute Guitar')).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();

  await button(page, 'More for Song 1').click();
  await button(page, 'Rename').click();
  await page.getByRole('textbox', { name: 'Name' }).fill('Tune');
  await button(page, 'Save').click();
  await button(page, 'More for Tune').click();
  await button(page, 'Duplicate').click();
  await expect(page.locator('.song')).toHaveCount(2);
  await button(page, 'More for Tune').click();
  await button(page, 'Delete').click();
  await button(page, 'Delete song').click();
  await expect(page.locator('.song')).toHaveCount(1);
  await page.locator('.song').click();
  await expect(button(page, 'Mute Guitar')).toHaveAttribute('aria-pressed', 'true');
  expect((await savedTracks(page))[0]!.length).toBeGreaterThan(48000);
});

test('background colours apply to all songs or to one, and are remembered', async ({ page }) => {
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await loopback(page, 0.05);
  await newSong(page);
  await recordFor(page, 2);
  const colours = async () => {
    await button(page, 'Colour and settings').click();
    await button(page, 'Background colour').click();
  };
  await colours();
  await page.screenshot({ path: 'test-results/app-colour.png' });
  for (const name of ['Paper', 'Navy', 'Forest', 'Brick', 'Mustard', 'Sage', 'Plum', 'Charcoal']) {
    await button(page, name).click();
    await button(page, 'Done').click();
    await page.screenshot({ path: `test-results/colour-${name}.png` });
    await colours();
  }
  await button(page, 'Paper').click();
  await button(page, 'This song only').click();
  for (const [name, hex] of [['black', '#000000'], ['white', '#FFFFFF'], ['grey', '#808080'], ['red', '#FF0000']]) {
    await page.getByRole('textbox', { name: 'Hex code' }).fill(hex);
    await button(page, 'Done').click();
    await page.screenshot({ path: `test-results/colour-${name}.png` });
    await colours();
  }
  await button(page, 'Done').click();
  expect(await bg()).toBe('rgb(255, 0, 0)');
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute('content', '#FF0000');
  await page.waitForTimeout(500);
  await page.reload();
  await expect.poll(bg).toBe('rgb(244, 241, 234)');
  await page.screenshot({ path: 'test-results/app-songs.png' });
  await page.locator('.song').click();
  await expect.poll(bg).toBe('rgb(255, 0, 0)');
  await colours();
  await button(page, 'Reset to default').click();
  expect(await bg()).toBe('rgb(244, 241, 234)');
});

test('four full six-minute tracks load and play', async ({ page }) => {
  await loopback(page, 0.05);
  await newSong(page);
  await page.goBack();
  await page.evaluate(async () => {
    const songs = await (await navigator.storage.getDirectory()).getDirectoryHandle('songs');
    for await (const dir of songs.values()) {
      const d = dir as FileSystemDirectoryHandle;
      const file = await d.getFileHandle('song.json');
      const song = JSON.parse(await (await file.getFile()).text());
      const audio = new Float32Array(48000 * 360).map((_, i) => 0.2 * Math.sin(i * 0.02));
      for (let t = 0; t < 4; t++) {
        const out = await (await d.getFileHandle(`full${t}.f32`, { create: true })).createWritable();
        await out.write(audio);
        await out.close();
        Object.assign(song.tracks[t], { file: `full${t}.f32`, length: audio.length });
      }
      const out = await file.createWritable();
      await out.write(JSON.stringify(song));
      await out.close();
    }
  });
  await page.reload();
  await page.locator('.song').click();
  const from = Date.now();
  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing', { timeout: 20_000 });
  console.log('loaded four full tracks in', Date.now() - from, 'ms');
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-results/app-full.png' });
  await expect(button(page, 'Record')).toBeDisabled();
  await button(page, 'Stop').click();
  await page.getByRole('slider', { name: 'Position in song' }).fill('359.9');
  await button(page, 'Record').click();
  await expect(page.getByText(/6 minute limit/)).toBeVisible();
});

test('leaving a song while recording is getting ready records nothing anywhere', async ({ page }) => {
  await loopback(page, 0.05);
  await newSong(page);
  await page.goBack();
  await button(page, 'New song').click();
  await button(page, 'Record').click();
  await expect(state(page)).toHaveText('Getting the microphone ready');
  await page.goBack();
  await page.locator('.song').nth(1).click();
  await page.waitForTimeout(5000);
  await expect(state(page)).toHaveText('');
  await expect(button(page, 'Record')).toBeEnabled();
  expect((await savedTracks(page)).every((t) => !t)).toBe(true);
  // Leaving while recording saves it.
  await button(page, 'Record').click();
  await expect(state(page)).toContainText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(1500);
  await page.goBack();
  await expect(page.locator('.song').first()).toContainText('0:01');
  await expect(page.locator('.song').nth(1)).toContainText('0:00');
  await expect(page.locator('dialog')).toHaveCount(0);
});
