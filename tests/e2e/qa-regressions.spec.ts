import { expect, test } from '@playwright/test';
import { eventFacts, settle } from './helpers';

/*
 * Regressions found in the pre-launch QA pass. Each test states the behaviour
 * that must hold.
 */

test.describe('first screen on a small phone', () => {
  test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true });

  test('name, theme, date, venue and both hero actions are visible without scrolling', async ({ page }) => {
    await page.goto('/');
    await settle(page, 1500);
    const hero = page.locator('[data-section="hero"]');
    const inView = async (sel: string) => {
      const box = await hero.locator(sel).first().boundingBox();
      expect(box, sel).not.toBeNull();
      expect(box!.y + box!.height, `${sel} bottom`).toBeLessThanOrEqual(740);
    };
    await inView('h1');
    await inView('time');
    // Two actions: Tickets, and either Speakers (once announced) or Get updates (mailing list).
    const actions = hero.locator('a.btn');
    expect(await actions.count()).toBeGreaterThanOrEqual(2);
    for (const i of [0, 1]) {
      const box = await actions.nth(i).boundingBox();
      expect(box, `hero action ${i}`).not.toBeNull();
      expect(box!.y + box!.height, `hero action ${i} bottom`).toBeLessThanOrEqual(740);
    }
    await expect(hero.getByText(eventFacts().venueName)).toBeInViewport();
  });
});

test.describe('the headline in a narrow, tall window', () => {
  for (const size of [
    { width: 320, height: 800 },
    { width: 360, height: 900 },
    { width: 430, height: 1100 },
  ]) {
    test(`${size.width}x${size.height}: every word of the theme stays on one line`, async ({ page }) => {
      await page.setViewportSize(size);
      await page.goto('/');
      const lines = await page.locator('#hero-title [data-hero-word]').evaluateAll((words) => words.map((w) => w.clientHeight / parseFloat(getComputedStyle(w).fontSize)));
      for (const l of lines) expect(l).toBeLessThan(1.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
    });
  }
});

test.describe('the homepage on a phone does not say things twice', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('Venue leaves the times to Schedule, keeps the map with the address, and the footer lists sit side by side', async ({ page }) => {
    await page.goto('/');
    await settle(page, 1000);
    const venue = page.locator('[data-section="venue"]');
    await expect(venue.getByRole('link', { name: /Open in Maps/ })).toHaveCount(1);
    await expect(venue.locator('address')).toContainText(/\d{5}/);
    const place = await page.evaluate(() => {
      const box = (el: Element) => el.getBoundingClientRect();
      const map = [...document.querySelectorAll<HTMLElement>('[data-section="venue"] a.btn')].find((a) => a.offsetParent)!;
      const site = document.querySelector('nav[aria-labelledby="footer-site"]')!;
      return {
        fromAddress: box(map).top - box(document.querySelector('[data-section="venue"] address')!).bottom,
        plate: box(document.querySelector('[data-venue-plate]')!).height,
        site: box(site).right,
        beside: box(site.nextElementSibling!).left,
        siteTop: box(site).top,
        besideTop: box(site.nextElementSibling!).top,
        wide: document.documentElement.scrollWidth,
      };
    });
    expect(place.fromAddress).toBeLessThan(80);
    expect(place.plate).toBeLessThan(140);
    expect(place.beside).toBeGreaterThan(place.site);
    expect(Math.abs(place.besideTop - place.siteTop)).toBeLessThan(2);
    expect(place.wide).toBe(390);
    // Said once: where Schedule shows the times, Venue does not repeat them.
    const doors = venue.getByText(/^Doors:/);
    if (await page.locator('[data-section="schedule"] [data-timeline]').count()) await expect(doors).toBeHidden();
    else await expect(doors).toBeVisible();
  });
});

test('mailto links to the event inboxes carry a subject', async ({ page }) => {
  await page.goto('/');
  const hrefs = await page.locator('a[href^="mailto:"]').evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
  expect(hrefs.length).toBeGreaterThan(0);
  for (const h of hrefs) expect(h, h).toMatch(/[?&]subject=/);
});

test('print: no scene, no header controls, content visible', async ({ page }) => {
  await page.goto('/');
  await settle(page, 800);
  await page.emulateMedia({ media: 'print' });
  expect(await page.locator('nav[aria-label="Primary"]').evaluate((n) => getComputedStyle(n).display)).toBe('none');
  expect(await page.locator('body').evaluate((b) => getComputedStyle(b).backgroundColor)).toBe('rgb(255, 255, 255)');
  const h1 = page.locator('h1');
  expect(await h1.evaluate((e) => getComputedStyle(e).color)).toBe('rgb(0, 0, 0)');
  // The tall pinned runways collapse to their content.
  const runway = await page.locator('[data-section="theme"]').evaluate((s) => s.getBoundingClientRect().height);
  expect(runway).toBeLessThan(page.viewportSize()!.height * 2);
});

test.describe('speakers stage (desktop, motion)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the card strip ignores the pointer until it has risen into view', async ({ page }) => {
    await page.goto('/');
    await settle(page, 1500);
    const ok = await page.evaluate(() => document.documentElement.classList.contains('motion'));
    test.skip(!ok, 'motion is off in this browser');
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-section="speakers"]')!;
      window.scrollTo(0, s.getBoundingClientRect().top + window.scrollY + 10);
    });
    const strip = page.locator('[data-speakers-strip]');
    await expect.poll(() => strip.evaluate((e) => getComputedStyle(e).pointerEvents), { timeout: 5000 }).toBe('none');
    await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-section="speakers"]')!;
      const r = s.getBoundingClientRect();
      window.scrollTo(0, r.top + window.scrollY + 0.8 * (r.height - window.innerHeight));
    });
    await expect.poll(() => strip.evaluate((e) => getComputedStyle(e).pointerEvents), { timeout: 5000 }).toBe('auto');
  });
});
