import { expect, test, type Page } from '@playwright/test';
import { settle } from './helpers';

/**
 * The closing shot behind the mailing list (src/components/sections/Newsletter.tsx): the lit stage
 * from the back row, as a still for every visitor, loaded only near the end of the page. With the
 * live scene: stills.spec.ts.
 */

const closing = (page: Page) => page.locator('[data-closing-still]');
const image = (page: Page) => closing(page).locator('img');
const requests = (page: Page) => {
  const urls: string[] = [];
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith('/stills/closing-')) urls.push(u.pathname);
  });
  return urls;
};
const toTheEnd = (page: Page) =>
  page.evaluate(() => {
    const y = document.querySelector('#newsletter')!.getBoundingClientRect().top + window.scrollY;
    const lenis = (window as unknown as { __fpPerf?: { lenis?: { scrollTo: (y: number, o: object) => void } } }).__fpPerf?.lenis;
    if (lenis) lenis.scrollTo(y, { immediate: true, force: true });
    else window.scrollTo(0, y);
  });
const drawn = (page: Page) => image(page).evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0);

test.describe('closing still', () => {
  test('loads only near the end of the page; decorative', async ({ page }) => {
    const requested = requests(page);
    await page.goto('/');
    await settle(page, 600);
    await expect(closing(page)).toHaveAttribute('aria-hidden', 'true');
    await expect(image(page)).toHaveAttribute('alt', '');
    expect(requested).toEqual([]);

    await toTheEnd(page);
    await expect.poll(() => requested).toEqual(['/stills/closing-landscape.avif']);
    await expect.poll(() => drawn(page)).toBe(true);
    await expect(closing(page)).toBeVisible();
  });

  test('nothing of the live scene shows through: the section is opaque black', async ({ page }) => {
    await page.goto('/');
    expect(await page.locator('#newsletter').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(0, 0, 0)');
  });

  test('phones: the portrait frame, with the stage above the headline', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const requested = requests(page);
    await page.goto('/');
    await settle(page, 300);
    await toTheEnd(page);
    await expect.poll(() => requested).toEqual(['/stills/closing-portrait.avif']);
    const { top, height, title } = await page.evaluate(() => {
      const r = document.querySelector('[data-closing-still]')!.getBoundingClientRect();
      return { top: r.top, height: r.height, title: document.querySelector('#newsletter-title')!.getBoundingClientRect().top };
    });
    // The rug ends at about 41% of the frame.
    expect(title).toBeGreaterThan(top + height * 0.43);
    await context.close();
  });

  test.describe('reduced motion', () => {
    test.use({ reducedMotion: 'reduce' });

    test('shown, and still', async ({ page }) => {
      await page.goto('/');
      await settle(page, 300);
      await toTheEnd(page);
      await expect.poll(() => drawn(page)).toBe(true);
      await expect(closing(page)).toBeVisible();
      expect(await image(page).evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
    });
  });

  test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false });

    test('shown', async ({ page }) => {
      const requested = requests(page);
      await page.goto('/');
      await image(page).scrollIntoViewIfNeeded();
      await expect(closing(page)).toBeVisible();
      await expect.poll(() => requested).toEqual(['/stills/closing-landscape.avif']);
    });
  });

  test('Save-Data: never shown, never requested, no empty room on a phone', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true, effectiveType: '4g', addEventListener() {}, removeEventListener() {} } }),
    );
    const requested = requests(page);
    await page.goto('/');
    await expect(page.locator('html')).toHaveClass(/save-data/);
    await toTheEnd(page);
    await page.waitForTimeout(500);
    await expect(closing(page)).toBeHidden();
    expect(requested).toEqual([]);
    expect(await page.locator('#newsletter').evaluate((el) => parseFloat(getComputedStyle(el).paddingTop))).toBeLessThan(120);
    await context.close();
  });

  test('forced colours: hidden, never requested', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    const requested = requests(page);
    await page.goto('/');
    await toTheEnd(page);
    await page.waitForTimeout(500);
    await expect(closing(page)).toBeHidden();
    expect(requested).toEqual([]);
  });

  test('print: hidden', async ({ page }) => {
    await page.emulateMedia({ media: 'print' });
    await page.goto('/');
    await expect(closing(page)).toBeHidden();
  });
});
