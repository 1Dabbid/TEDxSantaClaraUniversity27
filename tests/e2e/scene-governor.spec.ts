import { expect, test, type Page } from '@playwright/test';
import { gpuClass } from '../../src/lib/quality';
import { LAST_STEP, createGovernor, govern, modestStart, pixelRatio, stepDraws } from '../../src/scene/governor';

/**
 * The live scene's slow-device mode (src/scene/governor.ts, SceneCanvas): what each step gives up,
 * when a step is taken, and that a step once taken survives a resize.
 */

/** Runs the governor on a device that draws `fps(step)` frames a second; returns the steps and the outcome. */
function run(fps: (step: number) => number, seconds: number, start = 0) {
  const g = createGovernor();
  let step = start;
  let stills = false;
  for (let t = 0; t < seconds; ) {
    const dt = 1 / fps(step);
    t += dt;
    const move = govern(g, dt, { age: t, step, handOver: true });
    if (move === 'down') step++;
    if (move === 'stills') stills = true;
  }
  return { step, stills };
}

test.describe('steps', () => {
  test('every step draws less than the one before, on any screen, and never raises the resolution', () => {
    for (const tier of ['high', 'low'] as const) {
      for (const device of [0.67, 1, 1.25, 1.5, 2, 3]) {
        for (let s = 1; s <= LAST_STEP; s++) {
          const before = pixelRatio(tier, s - 1, device);
          const after = pixelRatio(tier, s, device);
          expect(after, `${tier} ${device}x step ${s}`).toBeLessThanOrEqual(before);
          const same = JSON.stringify(stepDraws(tier, s)) === JSON.stringify(stepDraws(tier, s - 1));
          if (same) expect(after, `${tier} ${device}x step ${s} changes something`).toBeLessThan(before * 0.95);
        }
      }
    }
  });

  test('step 0 is the full picture: the screen’s own density up to the tier’s cap', () => {
    expect(pixelRatio('high', 0, 1)).toBe(1);
    expect(pixelRatio('high', 0, 1.5)).toBeCloseTo(1.5);
    expect(pixelRatio('high', 0, 2)).toBe(2);
    expect(pixelRatio('high', 0, 3)).toBe(2);
    expect(pixelRatio('low', 0, 1)).toBe(1);
    expect(pixelRatio('low', 0, 3)).toBe(1.5);
  });

  test('the high tier’s detail and post pass go once, together, after two steps of resolution', () => {
    expect([0, 1, 2, 3, 4].map((s) => stepDraws('high', s).tier)).toEqual(['high', 'high', 'high', 'low', 'low']);
    expect([0, 1, 2].map((s) => stepDraws('high', s).reflection)).toEqual([true, true, false]);
    expect(stepDraws('low', 0)).toEqual({ tier: 'low', reflection: false });
  });
});

test.describe('when to step down', () => {
  test('a fast device is never touched', () => {
    for (const fps of [50, 60, 120]) expect(run(() => fps, 120)).toEqual({ step: 0, stills: false });
  });

  test('one that recovers after a step stays there', () => {
    expect(run((s) => (s === 0 ? 38 : 58), 60)).toEqual({ step: 1, stills: false });
  });

  test('one that stays slow goes to the last step, then to the stills', () => {
    expect(run(() => 14, 60)).toEqual({ step: LAST_STEP, stills: true });
    // Watchable at the last step: no hand-over.
    expect(run((s) => 20 + s * 4, 60)).toEqual({ step: LAST_STEP, stills: false });
  });

  test('a frame rate capped at 30 (low power mode, battery saver) costs two steps at most', () => {
    expect(run(() => 30, 120)).toEqual({ step: 2, stills: false });
    // One that starts lower (a modest built-in GPU) gives up one more step, not two.
    expect(run(() => 30, 120, 1)).toEqual({ step: 2, stills: false });
    expect(run(() => 30, 120, 2)).toEqual({ step: 3, stills: false });
    // 30 only because the picture is heavy: goes on until it is light enough.
    expect(run((s) => [18, 24, 30, 48, 60][s], 120).step).toBe(3);
  });
});

test('GPU names: small and old built-in GPUs get the low tier, ordinary ones start a step down', () => {
  const angle = (s: string) => `ANGLE (Intel, ${s} (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)`;
  for (const name of ['HD Graphics', 'HD Graphics 400', 'HD Graphics 4000', 'HD Graphics 5500', 'HD Graphics 500', 'UHD Graphics 600', 'UHD Graphics 605', 'UHD Graphics 610']) {
    expect(gpuClass(angle(`Intel(R) ${name}`)), name).toBe('weak');
  }
  for (const name of ['HD Graphics 515', 'HD Graphics 520', 'HD Graphics 615', 'HD Graphics 630', 'HD Graphics P630', 'UHD Graphics 617', 'UHD Graphics 620', 'UHD Graphics 630', 'UHD Graphics', 'UHD Graphics 770', 'Iris(TM) Plus Graphics 640', 'Iris(R) Plus Graphics']) {
    expect(gpuClass(angle(`Intel(R) ${name}`)), name).toBe('modest');
  }
  expect(gpuClass('ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)')).toBe('modest');
  for (const name of ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Apple GPU']) {
    expect(gpuClass(name), name).toBe('fast');
  }
  expect(gpuClass('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')).toBe('software');
  // Dense screens start lower; the low tier starts where it always did.
  expect([modestStart('high', 1), modestStart('high', 2), modestStart('low', 2)]).toEqual([1, 2, 0]);
});

/** Drawing-buffer pixels per CSS pixel, width and height, of the live canvas. */
const ratio = (page: Page) =>
  page.evaluate(() => {
    const c = document.querySelector<HTMLCanvasElement>('.scene-canvas canvas')!;
    const box = document.querySelector('.scene-canvas')!.getBoundingClientRect();
    return { x: c.width / box.width, y: c.height / box.height, w: box.width, h: box.height };
  });
const step = (page: Page) => page.evaluate(() => (window as unknown as { __scene?: { step: number } }).__scene?.step ?? -1);

/** Resizes, waits until the canvas has followed, and returns its new ratio. */
async function resizeTo(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await expect
    .poll(async () => {
      const r = await ratio(page);
      return Math.abs(r.w - width) < 2 && Math.abs(r.h - height) < 2 && Math.abs(r.x - r.y) < 0.02;
    }, { timeout: 20_000 })
    .toBe(true);
  // A re-applied ratio would land with the resize or on the next render: give both time.
  await page.waitForTimeout(400);
  return (await ratio(page)).x;
}

test.describe('a resize never undoes a step down', () => {
  test('laptop: a stepped-down canvas keeps its lower resolution when the window changes size', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1000, height: 620 });
    await page.goto('/?quality=low&perf=slow&scene-debug=1');
    await expect.poll(() => step(page), { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await ratio(page)).x, { timeout: 20_000 }).toBeLessThan(0.9);
    let last = (await ratio(page)).x;
    for (const [w, h] of [[820, 560], [1000, 620], [1000, 560]]) {
      const now = await resizeTo(page, w, h);
      expect(now, `${w}x${h}`).toBeLessThanOrEqual(last + 0.01);
      last = now;
    }
    // At the end of the ladder, and after the hand-over to the stills, still the same.
    await expect.poll(() => step(page), { timeout: 60_000 }).toBe(LAST_STEP);
    expect(await resizeTo(page, 900, 600)).toBeCloseTo(pixelRatio('low', LAST_STEP, 1), 1);
  });

  test('phone: the address bar sliding away and back does not raise the resolution', async ({ browser }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ viewport: { width: 390, height: 660 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await page.goto('/?quality=low&perf=slow&scene-debug=1');
    await expect.poll(() => step(page), { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await ratio(page)).x, { timeout: 20_000 }).toBeLessThan(1.3);
    let last = (await ratio(page)).x;
    for (const h of [740, 660, 740]) {
      const now = await resizeTo(page, 390, h);
      expect(now, `390x${h}`).toBeLessThanOrEqual(last + 0.01);
      last = now;
    }
    await context.close();
  });

  test('a device that is not stepped down keeps its full resolution through a resize, and follows the screen’s density', async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto('/?quality=low&perf=off&scene-debug=1');
    await expect.poll(() => step(page), { timeout: 60_000 }).toBe(0);
    expect((await ratio(page)).x).toBeCloseTo(1, 1);
    expect(await resizeTo(page, 700, 560)).toBeCloseTo(1, 1);
    // Moved to a denser screen: 2 device pixels per CSS pixel (the low tier stops at 1.5).
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 560, deviceScaleFactor: 2, mobile: false });
    await expect.poll(async () => (await ratio(page)).x, { timeout: 20_000 }).toBeCloseTo(1.5, 1);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 700, height: 560, deviceScaleFactor: 1, mobile: false });
    await expect.poll(async () => (await ratio(page)).x, { timeout: 20_000 }).toBeCloseTo(1, 1);
    expect(await step(page)).toBe(0);
  });
});
