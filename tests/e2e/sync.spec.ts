import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { FakeDrive } from './fake-drive';
import { button, newSong, putTracks, savedTracks } from './loopback';

async function device(browser: Browser, drive: FakeDrive): Promise<Page> {
  // The service worker would hide requests from the simulated Drive.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await drive.connect(context);
  return context.newPage();
}
const status = (page: Page) => page.locator('.sync p');
const synced = (page: Page) => expect(status(page)).toContainText('Everything is synced', { timeout: 15_000 });
async function setUp(page: Page): Promise<void> {
  if (page.url() === 'about:blank') await page.goto('./');
  await button(page, 'Set up sync').click();
  await button(page, 'Continue with Google').click();
  await synced(page);
}
async function sync(page: Page): Promise<void> {
  await expect(button(page, 'Sync')).toBeEnabled({ timeout: 15_000 });
  await button(page, 'Sync').click();
  await expect(button(page, 'Sync')).toBeEnabled({ timeout: 15_000 });
}
const names = (page: Page) => page.locator('.song-name').allTextContents();
const level = (page: Page, n = 1) => page.getByRole('slider', { name: `Level of Track ${n}` });
async function setLevel(page: Page, song: string, value: string): Promise<void> {
  await page.locator('.song', { hasText: song }).first().click();
  await level(page).fill(value);
  await page.goBack();
  await expect(page.locator('.songs')).toBeVisible();
}
async function songOn(page: Page): Promise<void> {
  await newSong(page);
  await putTracks(page, [{ seconds: 1, freq: 300, level: 0.4 }, { seconds: 2, freq: 500, level: 0.2 }]);
  await page.goBack();
  await expect(page.locator('.song')).toHaveCount(1);
}

test('songs, changes and deletions reach the other device', async ({ browser }) => {
  const drive = new FakeDrive();
  const [phone, laptop] = [await device(browser, drive), await device(browser, drive)];
  await songOn(phone);
  await expect(phone.locator('.song-backup')).toHaveText('Not backed up yet');
  await setUp(phone);
  await expect(phone.locator('.song-backup')).toHaveText('Synced');
  await phone.screenshot({ path: 'test-results/sync-list.png' });
  expect(drive.live('audio').map((f) => f.data.toString('latin1', 0, 4))).toEqual(['RIFF', 'RIFF']);

  await setUp(laptop);
  expect(await names(laptop)).toEqual(['Song 1']);
  expect(await savedTracks(laptop)).toEqual(await savedTracks(phone));

  // A fader moves without sending any sound again.
  drive.log = [];
  await setLevel(laptop, 'Song 1', '0.31');
  await sync(laptop);
  expect(drive.log.filter((l) => /session|resumable/.test(l))).toEqual([]);
  drive.log = [];
  await sync(phone);
  expect(drive.log.filter((l) => l === 'GET media').length).toBe(1);
  await phone.locator('.song').click();
  await expect(level(phone)).toHaveValue('0.31');
  // Clearing a track sends its sound to Drive's trash.
  await button(phone, 'Track 2 controls').click();
  await button(phone, 'Clear track').click();
  await expect(button(phone, 'Undo: Cleared Track 2')).toBeEnabled();
  await phone.goBack();
  await sync(phone);
  expect(drive.live('audio').length).toBe(1);

  await sync(laptop);
  expect((await savedTracks(laptop))[1]).toBeNull();
  await button(laptop, 'More for Song 1').click();
  await button(laptop, 'Delete').click();
  await expect(laptop.getByText(/from Google Drive/)).toBeVisible();
  await button(laptop, 'Delete song').click();
  await expect(laptop.locator('.song')).toHaveCount(0);
  await sync(laptop);
  await sync(phone);
  await expect(phone.locator('.song')).toHaveCount(0);
  expect(drive.live('settings')).toEqual([]);
  // Taken out of Drive's trash, it comes back.
  drive.files.forEach((f) => (f.trashed = false));
  await sync(phone);
  await expect(phone.locator('.song')).toHaveCount(1);
});

test('a song changed on both devices is kept twice', async ({ browser }) => {
  const drive = new FakeDrive();
  const [phone, laptop] = [await device(browser, drive), await device(browser, drive)];
  await songOn(phone);
  await setUp(phone);
  await setUp(laptop);
  // Neither device sees the other's change before making its own.
  drive.dropBefore = () => true;
  await setLevel(phone, 'Song 1', '0.2');
  await setLevel(laptop, 'Song 1', '0.9');
  await expect(status(phone)).toContainText('No connection', { timeout: 15_000 });
  await expect(status(laptop)).toContainText('No connection', { timeout: 15_000 });
  drive.dropBefore = () => false;
  await sync(phone);
  await sync(laptop);
  await expect(laptop.getByText(/changed on both devices/)).toBeVisible();
  expect((await names(laptop)).sort()).toEqual(['Song 1', 'Song 1 (this computer)']);
  await sync(phone);
  expect((await names(phone)).sort()).toEqual(['Song 1', 'Song 1 (this computer)']);
  for (const page of [phone, laptop]) {
    for (const [name, value] of [['Song 1 (this computer)', '0.9'], ['Song 1', '0.2']]) {
      await page.locator('.song', { has: page.getByText(name, { exact: true }) }).click();
      await expect(level(page)).toHaveValue(value);
      await page.goBack();
    }
  }
  // Settled: nothing more to do on either.
  await sync(laptop);
  await sync(phone);
  expect((await names(phone)).length).toBe(2);
});

test('a dropped connection at any step loses and doubles nothing', async ({ browser }) => {
  test.setTimeout(120_000);
  for (const [n, [when, what]] of ([['dropAfter', 'PUT session'], ['dropBefore', 'PUT session'], ['dropAfter', 'POST multipart'], ['dropBefore', 'POST multipart'], ['dropBefore', 'GET media']] as const).entries()) {
    const drive = new FakeDrive();
    const [phone, laptop] = [await device(browser, drive), await device(browser, drive)];
    await songOn(phone);
    const breaking = what === 'GET media' ? laptop : phone;
    if (breaking === laptop) await setUp(phone);
    drive[when] = (w) => w === what;
    if (page0(breaking)) await breaking.goto('./');
    await button(breaking, 'Set up sync').click();
    await button(breaking, 'Continue with Google').click();
    await expect(status(breaking), `${n}`).toContainText('No connection', { timeout: 20_000 });
    drive[when] = () => false;
    await sync(breaking);
    await synced(breaking);
    if (breaking === phone) await setUp(laptop);
    expect(await names(laptop)).toEqual(['Song 1']);
    expect(await names(phone)).toEqual(['Song 1']);
    expect(await savedTracks(laptop)).toEqual(await savedTracks(phone));
    await phone.context().close();
    await laptop.context().close();
  }
});
const page0 = (p: Page) => p.url() === 'about:blank';

test('an open song is never replaced, and recording works signed out', async ({ browser }) => {
  const drive = new FakeDrive();
  const [phone, laptop] = [await device(browser, drive), await device(browser, drive)];
  await songOn(phone);
  await setUp(phone);
  await setUp(laptop);
  await phone.locator('.song').click();
  await expect(level(phone)).toBeVisible();
  await setLevel(laptop, 'Song 1', '0.5');
  await sync(laptop);
  await phone.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(phone.getByText(/changed on your other device/)).toBeVisible({ timeout: 15_000 });
  await expect(level(phone)).toHaveValue('0.8');
  await phone.goBack();
  await synced(phone);
  await phone.locator('.song').click();
  await expect(level(phone)).toHaveValue('0.5');
  await phone.goBack();

  // An hour later the permission has run out. Nothing opens by itself, and one tap carries on.
  await phone.evaluate(() => {
    const s = JSON.parse(localStorage.getItem('four-track-google-v1')!);
    localStorage.setItem('four-track-google-v1', JSON.stringify({ ...s, until: 0 }));
  });
  const before = drive.signIns;
  await phone.reload();
  await expect(status(phone)).toContainText('Tap Sync to sign in');
  await button(phone, 'New song').click();
  await button(phone, 'Record').click();
  await expect(phone.locator('.state')).toContainText('Recording', { timeout: 15_000 });
  await phone.waitForTimeout(1000);
  await button(phone, 'Stop').click();
  await expect(button(phone, 'Undo: Recorded Track 1')).toBeEnabled({ timeout: 10_000 });
  await phone.goBack();
  expect(drive.signIns).toBe(before);
  await sync(phone);
  await synced(phone);
  expect(drive.live('settings').length).toBe(2);

  drive.full = true;
  await setLevel(phone, 'Song 1', '0.6');
  await expect(status(phone)).toContainText('Drive is full', { timeout: 15_000 });
  await button(phone, 'Settings').click();
  await expect(phone.getByText('Syncing with player@example.com.')).toBeVisible();
  await button(phone, 'Disconnect Google Drive').click();
  await expect(button(phone, 'Set up sync')).toBeVisible();
  await expect(phone.locator('.song')).toHaveCount(2);
});
