import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { button, loopback, newSong, putTracks, savedTracks, state } from './loopback';

const RATE = 48000;

async function exportFrom(page: Page, choice: RegExp): Promise<void> {
  await button(page, 'Menu').click();
  await button(page, 'Export and back up').click();
  await button(page, choice).click();
  await expect(button(page, /^Save /).first()).toBeVisible({ timeout: 30_000 });
}
async function saved(page: Page, n = 0): Promise<{ name: string; path: string; data: Buffer }> {
  const coming = page.waitForEvent('download');
  await button(page, /^Save /).nth(n).click();
  const d = await coming;
  const path = await d.path();
  return { name: d.suggestedFilename(), path, data: await readFile(path) };
}
function wav(b: Buffer): { channels: number; rate: number; bits: number; samples: number[] } {
  expect(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 16)).toBe('RIFFWAVEfmt ');
  expect(b.readUInt32LE(4)).toBe(b.length - 8);
  const samples: number[] = [];
  for (let i = 44; i + 3 <= 44 + b.readUInt32LE(40); i += 3) samples.push(b.readIntLE(i, 3) / 8388607);
  return { channels: b.readUInt16LE(22), rate: b.readUInt32LE(24), bits: b.readUInt16LE(34), samples };
}
const loudest = (a: number[]) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

test('a song moves to another device with its sound and settings', async ({ page, browser }) => {
  await newSong(page);
  await putTracks(page, [{ seconds: 3, freq: 300, level: 0.4 }, { seconds: 12, freq: 500, level: 0.2 }]);
  await page.getByRole('slider', { name: 'Level of Track 1' }).fill('0.33');
  await button(page, 'Mute Track 2').click();
  await button(page, 'Loop').click();
  const before = await savedTracks(page);
  await exportFrom(page, /^Whole song/);
  await page.screenshot({ path: 'test-results/export-song.png' });
  const file = await saved(page);
  expect(file.name).toBe('Song 1 song file.zip');
  // Another program agrees that it is a sound zip file.
  expect(execFileSync('unzip', ['-t', file.path]).toString()).toContain('No errors detected');
  await button(page, 'Done').click();
  await page.goBack();
  await expect(page.locator('.song-backup')).toHaveCount(0);

  const other = await browser.newContext({ viewport: { width: 1366, height: 625 } });
  const laptop = await other.newPage();
  await laptop.goto(page.url());
  const bring = (path: string) => laptop.locator('input[type=file]').setInputFiles(path);
  await bring(file.path);
  await expect(laptop.getByText('Song 1 is added to your songs.')).toBeVisible();
  expect(await savedTracks(laptop)).toEqual(before);
  await laptop.locator('.song').click();
  await expect(laptop.getByRole('slider', { name: 'Level of Track 1' })).toHaveValue('0.33');
  await expect(button(laptop, 'Mute Track 2')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(laptop, 'Loop')).toHaveAttribute('aria-pressed', 'true');
  await expect(button(laptop, 'Undo')).toBeDisabled();
  await laptop.goBack();

  // A second import sits beside the first.
  await bring(file.path);
  await expect(laptop.getByText('Song 1 (2) is added to your songs.')).toBeVisible();
  await expect(laptop.locator('.song')).toHaveCount(2);
  // Damaged sound is noticed, and leaves nothing behind.
  const bad = Buffer.from(file.data);
  bad[bad.length >> 1] ^= 1;
  await laptop.locator('input[type=file]').setInputFiles({ name: 'bad.zip', mimeType: 'application/zip', buffer: bad });
  await expect(laptop.getByText(/song file is damaged/)).toBeVisible();
  await laptop.locator('input[type=file]').setInputFiles({ name: 'other.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') });
  await expect(laptop.getByText(/not a song file/)).toBeVisible();
  await expect(laptop.locator('.song')).toHaveCount(2);
  const folders = await laptop.evaluate(async () => {
    let n = 0;
    for await (const _ of (await (await navigator.storage.getDirectory()).getDirectoryHandle('songs')).keys()) n++;
    return n;
  });
  expect(folders).toBe(2);
  // Delay measurements belong to one device and never travel.
  expect(await laptop.evaluate(() => localStorage.getItem('four-track-timing-v1'))).toBeNull();
  await other.close();
});

test('separate tracks and the mix are 24-bit files that line up', async ({ page }) => {
  await newSong(page);
  await putTracks(page, [{ seconds: 2, freq: 300, level: 0.4 }, { seconds: 3, freq: 500, level: 0.2 }]);
  await expect(button(page, 'Mute Track 2')).toBeVisible();
  await button(page, 'Track 2 controls').click();
  await page.locator('.panel').getByRole('slider', { name: 'Timing' }).press('PageUp');
  await page.locator('.panel').getByRole('textbox', { name: 'Name' }).fill('Bass / low');
  await page.locator('.panel').getByRole('textbox', { name: 'Name' }).press('Enter');
  await button(page, 'Done').click();
  await exportFrom(page, /^Separate tracks/);
  await page.screenshot({ path: 'test-results/export-tracks.png' });
  const [a, b] = [await saved(page, 0), await saved(page, 1)];
  expect([a.name, b.name]).toEqual(['Song 1 - Track 1.wav', 'Song 1 - 2 Bass low.wav']);
  const [one, two] = [wav(a.data), wav(b.data)];
  expect(one).toMatchObject({ channels: 1, rate: RATE, bits: 24 });
  expect(one.samples.length).toBe(2 * RATE);
  // Moved 5 ms later, exactly as it is heard.
  expect(two.samples.length).toBe(3 * RATE + 240);
  expect(loudest(two.samples.slice(0, 240))).toBe(0);
  expect(two.samples[240 + 24]).toBeCloseTo(0.2, 3);
  expect(one.samples[40]).toBeCloseTo(0.4, 3);

  await button(page, 'Back to export choices').click();
  await page.screenshot({ path: 'test-results/export-choices.png' });
  await button(page, /^Mix/).click();
  await expect(button(page, 'Save Song 1 mix.wav')).toBeVisible({ timeout: 30_000 });
  const mix = wav((await saved(page)).data);
  expect(mix).toMatchObject({ channels: 2, rate: RATE, bits: 24 });
  expect(mix.samples.length / 2 / RATE).toBeGreaterThan(3);
  expect(loudest(mix.samples)).toBeGreaterThan(0.2);
  await button(page, 'Done').click();
  // A mix is not a backup.
  await page.goBack();
  await expect(page.locator('.song-backup')).toHaveText('Not backed up yet');
});

test('closing the export stops it, and the song still works', async ({ page }) => {
  await newSong(page);
  await putTracks(page, [{ seconds: 350, freq: 300, level: 0.4 }]);
  await button(page, 'Menu').click();
  await button(page, 'Export and back up').click();
  await button(page, /^Mix/).click();
  await expect.poll(() => page.locator('progress').evaluate((p: HTMLProgressElement) => p.value)).toBeGreaterThan(0);
  await button(page, 'Done').click();
  await button(page, 'Play').click();
  await expect(state(page)).toHaveText('Playing', { timeout: 5000 });
});

test('the keyboard runs the recorder', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 625 });
  await loopback(page, 0.12);
  await newSong(page);
  await putTracks(page, [{ seconds: 20, freq: 300, level: 0.4 }]);
  const armed = (n: number) => expect(button(page, `Record on Track ${n}`)).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('3');
  await armed(3);
  await button(page, 'Mute Track 1').click();
  await page.keyboard.press('Space');
  await expect(state(page)).toHaveText('Playing');
  // Space played, and did not press the button that was clicked last.
  await expect(button(page, 'Mute Track 1')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Space');
  await expect(state(page)).toHaveText('');
  await page.keyboard.press('l');
  await expect(button(page, 'Loop')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('l');
  await button(page, 'Track 1 controls').click();
  await page.locator('.panel').getByRole('textbox', { name: 'Name' }).fill('');
  await page.keyboard.type('1 rl z 4');
  await armed(3);
  await button(page, 'Clear track').click();
  await expect(button(page, 'Undo: Cleared 1 rl z 4')).toBeEnabled();
  await page.keyboard.press('Control+z');
  await expect(button(page, 'Undo')).toBeDisabled();
  await expect(page.locator('.lane-word').first()).toHaveText('');
  // Tabbing to a button makes Space press that button again.
  await button(page, 'Mute Track 2').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(button(page, 'Solo Track 2')).toHaveAttribute('aria-pressed', 'true');
  await expect(state(page)).toHaveText('');
  await page.keyboard.press('r');
  await expect(button(page, 'Measure')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('2');
  await armed(3);
});

test('on a wide window a panel opens beside the mixer, and follows it', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 625 });
  await newSong(page);
  await putTracks(page, [{ seconds: 20, freq: 300, level: 0.4 }]);
  await button(page, 'Track 1 controls').click();
  await expect(page.locator('.tracks')).toBeVisible();
  const pan = page.locator('.panel').getByRole('slider', { name: 'Pan' });
  await page.getByRole('slider', { name: 'Pan Track 1' }).press('Home');
  await expect(pan).toHaveAttribute('aria-valuetext', '100% left');
  await page.screenshot({ path: 'test-results/export-beside.png' });
  for (const [width, height] of [[1366, 625], [1060, 560], [1920, 950]]) {
    await page.setViewportSize({ width, height });
    const m = await page.evaluate(() => {
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      return { over: box('.side').left < box('.tracks').right || box('.side').left < box('.transport').right, past: box('.side').right > innerWidth, scrolls: document.documentElement.scrollHeight > innerHeight,
        clipped: [...document.querySelectorAll('.tools button, .track button')].filter((b) => b.scrollWidth > b.clientWidth + 1).length, sideways: document.querySelector('.side')!.scrollWidth > document.querySelector('.side')!.clientWidth };
    });
    expect(m, `${width}`).toEqual({ over: false, past: false, scrolls: false, clipped: 0, sideways: false });
  }
  await page.setViewportSize({ width: 412, height: 860 });
  await expect(page.locator('.tracks')).toBeHidden();
  await button(page, 'Done').click();
  await expect(page.locator('.tracks')).toBeVisible();
});

test('sound can go to the share sheet, and a song file is only saved', async ({ page }) => {
  // Computers running the tests have no share sheet, so this stands in for the phone's.
  await page.addInitScript(() => {
    const shared: string[] = [];
    Object.assign(window, { shared });
    navigator.canShare = () => true;
    navigator.share = async (d) => {
      if (shared.length) throw new DOMException('Permission denied', 'NotAllowedError');
      shared.push(...d!.files!.map((f) => `${f.name} ${f.type}`));
    };
  });
  await newSong(page);
  await putTracks(page, [{ seconds: 1, freq: 300, level: 0.4 }, { seconds: 1, freq: 500, level: 0.2 }]);
  await exportFrom(page, /^Separate tracks/);
  await button(page, 'Share all of them').click();
  await expect(page.getByText('Shared.')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { shared: string[] }).shared)).toEqual(['Song 1 - Track 1.wav audio/wav', 'Song 1 - Track 2.wav audio/wav']);
  await button(page, 'Share Song 1 - Track 1.wav').click();
  await expect(page.getByText(/Sharing did not work here/)).toBeVisible();
  await button(page, 'Back to export choices').click();
  await button(page, /^Whole song/).click();
  await expect(button(page, /^Save /)).toBeVisible();
  await expect(button(page, /^Share/)).toHaveCount(0);
  await button(page, 'Done').click();
  await page.goBack();
  await expect(page.locator('.song-backup')).toBeVisible();
  await page.screenshot({ path: 'test-results/export-list.png' });
});
