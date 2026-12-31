import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/** Routes the app's output back into its microphone after `seconds`, standing in for an earpiece held to the phone. */
async function loopback(page: Page, seconds: number, jumpAt = 0): Promise<void> {
  await page.addInitScript(({ delaySeconds, jumpAt }) => {
    let context: AudioContext | null = null;
    const taps: AudioNode[] = [];
    const connect = AudioNode.prototype.connect as (...a: unknown[]) => unknown;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (args[0] instanceof AudioDestinationNode) {
        context = this.context as AudioContext;
        if (!taps.length) {
          const delay = new DelayNode(context, { maxDelayTime: 1, delayTime: delaySeconds });
          taps.push(delay);
          if (jumpAt) setTimeout(() => (delay.delayTime.value = delaySeconds + 0.04), jumpAt * 1000);
        }
        connect.call(this, taps[0], args[1]);
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
    navigator.mediaDevices.getUserMedia = async () => {
      const out = new MediaStreamAudioDestinationNode(context!, { channelCount: 1 });
      connect.call(taps[0], out);
      return out.stream;
    };
  }, { delaySeconds: seconds, jumpAt });
}

const status = (page: Page) => page.locator('#status-text');

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  return errors;
}

test('measures the delay, then lines up a recording with the click', async ({ page }) => {
  const errors = watchErrors(page);
  await loopback(page, 0.15);
  await page.goto('./');
  await expect(page.locator('#rec-short')).toBeDisabled();

  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Delay measured', { timeout: 20_000 });
  const measured = Number((await page.locator('#cal-result').textContent())!.match(/is ([\d.]+) ms/)![1]);
  expect(measured).toBeGreaterThan(149);
  expect(measured).toBeLessThan(400);

  await page.click('#rec-short');
  await expect(status(page)).toHaveText('Recording', { timeout: 10_000 });
  await expect(page.locator('#stop')).toBeVisible();
  await page.screenshot({ path: 'test-results/recording.png' });
  await expect(status(page)).toHaveText('Recording finished', { timeout: 30_000 });

  const entry = await page.evaluate(() => JSON.parse(localStorage.getItem('four-track-timing-v1')!).log.at(-1));
  console.log('delay', measured, 'recording', JSON.stringify(entry));
  expect(entry.found).toBe(entry.expected);
  expect(Math.abs(entry.medianMs)).toBeLessThan(10);
  await expect(page.locator('#wave')).toBeVisible();
  await page.screenshot({ path: 'test-results/result.png', fullPage: true });

  expect(entry.freshDelay).toBe(true);
  await expect(page.locator('#notices')).toBeEmpty();
  await page.click('#tone');
  await expect(status(page)).toHaveText('Tone checked', { timeout: 25_000 });
  await expect(page.locator('#tone-result')).toContainText('No skips');

  await page.click('#play');
  await expect(status(page)).toHaveText('Playing');
  await page.click('#stop');
  await expect(status(page)).toHaveText('Ready');
  expect(errors).toEqual([]);
});

test('results survive closing the page, and stopping early is handled', async ({ page }) => {
  await loopback(page, 0.05);
  await page.goto('./');
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Delay measured', { timeout: 20_000 });
  await page.reload();
  await page.click('#rec-short');
  await expect(page.locator('#notices')).toContainText('measure the delay again', { timeout: 10_000 });
  await page.click('#stop');
  await expect(status(page)).toHaveText(/Ready|Recording finished/);
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Delay measured', { timeout: 20_000 });
  await expect(page.locator('[data-check=reopen] .state')).not.toHaveText('To do');
  await page.click('#rec-long');
  await expect(status(page)).toHaveText('Recording', { timeout: 10_000 });
  await page.waitForTimeout(6000);
  await page.click('#stop');
  await expect(status(page)).toHaveText('Recording finished');
  await expect(page.locator('[data-check=long] .state')).toHaveText('To do');
});

test('opens a real microphone stream and refuses a calibration it cannot hear', async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto('./');
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Try again', { timeout: 20_000 });
  await expect(page.locator('#cal-result')).toBeVisible();
  expect(errors).toEqual([]);
});

test('explains a refused microphone', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('no', 'NotAllowedError'));
  });
  await page.goto('./');
  await page.click('#calibrate');
  await expect(page.locator('#notices')).toContainText('allow the microphone');
  await expect(page.locator('#calibrate')).toBeEnabled();
});

test('a three-minute recording does not drift', async ({ page }) => {
  await loopback(page, 0.15);
  await page.goto('./');
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Delay measured', { timeout: 20_000 });
  await page.click('#rec-long');
  await expect(status(page)).toHaveText('Recording', { timeout: 10_000 });
  await expect(status(page)).toHaveText('Recording finished', { timeout: 200_000 });
  await expect(page.locator('#notices')).toBeEmpty();
  await expect(page.locator('[data-check=long] .state')).toHaveText('Passed');
});

test('an unsteady delay is reported chirp by chirp and still allows recording', async ({ page }) => {
  await loopback(page, 0.1, 8);
  await page.goto('./');
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Measured, but uneven', { timeout: 20_000 });
  await expect(page.locator('#cal-result')).toContainText('differed by 40.0 ms');
  await expect(page.locator('#cal-each')).toContainText('Each chirp');
  await page.screenshot({ path: 'test-results/uneven.png' });
  await page.click('#rec-short');
  await expect(status(page)).toHaveText('Recording finished', { timeout: 30_000 });
  const entry = await page.evaluate(() => JSON.parse(localStorage.getItem('four-track-timing-v1')!).log.at(-1));
  expect(entry.roughDelay).toBe(true);
  expect(entry.found).toBe(entry.expected);
});

test('a jump soon after the sound starts does not reach the measurement', async ({ page }) => {
  await loopback(page, 0.1, 2.2);
  await page.goto('./');
  await page.click('#calibrate');
  await expect(status(page)).toHaveText('Delay measured', { timeout: 20_000 });
});
