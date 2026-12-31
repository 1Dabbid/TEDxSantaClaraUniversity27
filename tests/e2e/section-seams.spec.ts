import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * Where two home page sections meet, their readability scrims must hand over without a bright bar
 * (both faded out at the edge) or a hard line (globals.css, "Section seams"). Measured, not read from
 * the CSS: the picture and the text are hidden and the page turned white, so what is left on screen
 * is how much light the scrims let through (255 = all of it).
 */

// By the section below the join; `after-partner` is Team, or FAQ while no team name is public.
const JOINS = ['theme', 'speakers', 'schedule', 'venue', 'tickets', 'partner', 'after-partner'] as const;
/** Share of the width at which each column is read: over the text, and over the open side. */
const COLUMNS = [0.02, 0.3, 0.6, 0.97];
const REACH = 200;

async function open(browser: Browser, opts: { width: number; height: number; phone?: boolean; reduced?: boolean }) {
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    isMobile: opts.phone,
    hasTouch: opts.phone,
    reducedMotion: opts.reduced ? 'reduce' : 'no-preference',
  });
  const page = await context.newPage();
  await page.goto('/?perf');
  await page.waitForTimeout(1200);
  await page.addStyleTag({
    content: `
      html, body { background: #fff !important; }
      * { color: transparent !important; border-color: transparent !important; text-decoration: none !important; box-shadow: none !important; }
      [data-scene-stills], canvas, svg, img, header, a, button, input, .speaker-card, .speakers-panel, .timeline-line,
      .venue-map, figure, [aria-hidden='true']:not([class*='scrim'], .theme-head, .hero-floor) { visibility: hidden !important; }
      #main > [data-section]::before { display: none !important; }`,
  });
  return { page, close: () => context.close() };
}

/** Scrolls until the section's top rests at mid-screen, and returns it with a picture taken there. */
async function shoot(page: Page, id: string) {
  const top = () =>
    page.evaluate((id) => {
      const partner = document.querySelector('[data-still-end]')!;
      const el = id === 'partner' ? partner : id === 'after-partner' ? partner.nextElementSibling! : document.getElementById(id)!;
      return Math.round(el.getBoundingClientRect().top);
    }, id);
  const middle = page.viewportSize()!.height / 2;
  for (let tries = 0; tries < 8; tries++) {
    // Relative, and again until it holds: pinned stages can still change the page's height on the way.
    await page.evaluate((by) => {
      const lenis = (window as unknown as { __fpPerf?: { lenis?: { scrollTo: (y: number, o: object) => void } } }).__fpPerf?.lenis;
      if (lenis) lenis.scrollTo(scrollY + by, { immediate: true, force: true });
      else window.scrollTo({ top: scrollY + by, behavior: 'instant' });
    }, (await top()) - middle);
    await page.waitForTimeout(700);
    const before = await top();
    // Two pictures alike: on a busy machine the first can show a scrim that is not painted yet.
    const png = (await page.screenshot({ scale: 'css' })).toString('base64');
    const again = (await page.screenshot({ scale: 'css' })).toString('base64');
    if (Math.abs(before - middle) <= 2 && (await top()) === before && png === again) return { top: before, png };
  }
  throw new Error(`${id}: the page never came to rest`);
}

/** Light let through at each row from REACH above a section's top to REACH below it, per column. */
async function light(page: Page, reader: Page, id: string) {
  const { top, png } = await shoot(page, id);
  return reader.evaluate(
    async ([png, top, reach, cols]) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      return (cols as number[]).map((f) => {
        const d = g.getImageData(Math.floor(f * img.width), Number(top) - Number(reach), 1, 2 * Number(reach)).data;
        return Array.from({ length: 2 * Number(reach) }, (_, i) => d[i * 4]);
      });
    },
    [png, top, REACH, COLUMNS] as const,
  );
}

for (const c of [
  { name: 'desktop, motion', width: 1440, height: 900 },
  // Upright phones: Hero has no floor and Theme's wash starts from nothing, so the microphone is seen
  // whole between the two blocks of text (globals.css). An opening by design; it still may not have an edge.
  { name: 'phone, motion', width: 390, height: 844, phone: true, open: 'theme' },
  // Theme's oval scrim opens a little toward the bottom of its open right edge (17 of 255, over 200 rows,
  // where the picture is black): not a bar, which measured 135 to 230 before the hand-over.
  { name: 'tablet, motion', width: 820, height: 1180, phone: true, bar: 20 },
  // Too short for the pinned stage, wider than the page's own column.
  { name: 'short wide window, motion', width: 1920, height: 650 },
  { name: 'desktop, reduced motion', width: 1440, height: 900, reduced: true },
  { name: 'phone, reduced motion', width: 390, height: 844, phone: true, reduced: true },
]) {
  test(`${c.name}: no bright bar and no hard line where two sections meet`, async ({ browser }) => {
    test.setTimeout(90_000);
    const { page, close } = await open(browser, c);
    const reader = await page.context().newPage();
    for (const id of JOINS) {
      const cols = await light(page, reader, id);
      cols.forEach((v, i) => {
        const where = `${id}, ${COLUMNS[i] * 100}% across`;
        const near = v.slice(REACH - 100, REACH + 101);
        // A bar: lighter around the join than on both sides of it.
        if (id !== c.open) expect(Math.max(...near) - Math.max(v[0], v[v.length - 1]), `${where}: bar`).toBeLessThanOrEqual(c.bar ?? 12);
        // A line: a jump between two neighbouring rows.
        const jump = Math.max(...near.slice(1).map((n, k) => Math.abs(n - near[k])));
        expect(jump, `${where}: line`).toBeLessThanOrEqual(8);
      });
    }
    await close();
  });
}
