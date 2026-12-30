import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { expect, test, type Page } from '@playwright/test';
import { calendarEvent, calendarFile, googleCalendarUrl } from '../../src/lib/calendar';
import { calendarLinkKind } from '../../src/lib/calendar-links';
import { parseTime } from '../../src/lib/dates';
import { CLUB_URL, SITE_NAME } from '../../src/lib/site';
import { ticketsBuyable } from '../../src/lib/tickets';
import type { Settings } from '../../src/lib/content';
import { contentValue, eventFacts, SITE_URL } from './helpers';

/**
 * "Add to calendar" (src/components/ui/AddToCalendar.tsx): the file at
 * /calendar.ics and the Google Calendar link say what Event basics and Venue say,
 * the file is well-formed (RFC 5545), and the links are where they should be.
 */

const LICENCE = 'This independent TEDx event is operated under license from TED.';

const evening = {
  themeName: 'Fine Print',
  dateISO: '2027-04-23',
  dateValid: true,
  doorsTime: '5:00 PM',
  talksTime: '6:00 PM',
  endTime: '9:00 PM',
  timesNote: 'Times are approximate and may shift slightly.',
  venueName: 'Locatelli Student Activity Center',
  venueCampus: 'Santa Clara University',
  venuePostalAddress: { street: '500 El Camino Real', city: 'Santa Clara', region: 'CA', postalCode: '95053', country: 'US' },
};
type Evening = typeof evening;
const entry = (change: Partial<Evening> = {}) => calendarEvent({ ...evening, ...change })!;

/** Checks the file's line rules, then returns its properties, unfolded and unescaped ("DTSTART;VALUE=DATE" is its own key). */
function parseIcs(file: string): Record<string, string> {
  expect(file.endsWith('END:VCALENDAR\r\n')).toBe(true);
  expect(file.replace(/\r\n/g, ''), 'every line ends in CR LF').not.toMatch(/[\r\n]/);
  for (const line of file.split('\r\n')) expect(Buffer.byteLength(line), line).toBeLessThanOrEqual(75);
  const lines = file.replace(/\r\n /g, '').trimEnd().split('\r\n');
  expect(lines[0]).toBe('BEGIN:VCALENDAR');
  expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(1);
  expect(lines.at(-2)).toBe('END:VEVENT');
  const out: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    const key = line.slice(0, colon);
    expect(key).toMatch(/^[A-Z]+(;[A-Z]+=[A-Z]+)?$/);
    const raw = line.slice(colon + 1);
    const isText = ['SUMMARY', 'LOCATION', 'DESCRIPTION'].includes(key);
    if (isText) expect(raw.replace(/\\[\\;,n]/g, ''), `${key} is escaped`).not.toMatch(/[\\;,]/);
    out[key] = isText ? raw.replace(/\\([\\;,n])/g, (_, c: string) => (c === 'n' ? '\n' : c)) : raw;
  }
  return out;
}

/** "20270424T000000Z" as a wall clock at the venue: "2027-04-23 17:00". */
function atVenue(stamp: string): string {
  const iso = stamp.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z');
  return new Date(iso).toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles', dateStyle: 'short', timeStyle: 'short' });
}
const clock = (time: string) => {
  const { h, m } = parseTime(time)!;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

test.describe('the calendar entry', () => {
  test('doors to end, in UTC, on daylight saving time and off it', () => {
    // April 23 2027 is PDT (UTC-7): 5 PM is midnight UTC, already the 24th there.
    expect(entry()).toMatchObject({ allDay: false, start: '20270424T000000Z', end: '20270424T040000Z' });
    // The same evening in December is PST (UTC-8).
    expect(entry({ dateISO: '2027-12-03' })).toMatchObject({ start: '20271204T010000Z', end: '20271204T050000Z' });
    // An end after midnight is the next day.
    expect(entry({ endTime: '12:30 AM' }).end).toBe('20270424T073000Z');
    // Talks start the entry while the doors time is blank.
    expect(entry({ doorsTime: '' }).start).toBe('20270424T010000Z');
  });

  test('the text: times, approximate, the site, a ticket is needed, the licence sentence', () => {
    const e = entry();
    expect(e.title).toBe('TEDxSantaClaraUniversity: Fine Print');
    expect(e.location).toBe('Locatelli Student Activity Center, Santa Clara University, 500 El Camino Real, Santa Clara, CA 95053');
    expect(e.description).toBe(
      [
        'Doors open at 5:00 PM. Talks start at 6:00 PM. The event ends at 9:00 PM. Times are approximate.',
        `This entry does not update by itself. For the latest details, see ${SITE_URL}`,
        'You need a ticket to attend. This calendar entry is not a ticket.',
        LICENCE,
      ].join('\n\n'),
    );
    // Once the note about the times is emptied (Event basics), the times are firm.
    expect(entry({ timesNote: '' }).description).not.toContain('approximate');
  });

  test('no times yet: an all-day entry; no end yet: a start only, never an invented length', () => {
    const blank = { doorsTime: '', talksTime: '', endTime: '' };
    const day = entry(blank);
    expect(day).toMatchObject({ allDay: true, start: '20270423', end: '20270424' });
    expect(day.description).toContain('to be announced');
    expect(day.description).not.toContain('approximate');
    const ics = parseIcs(calendarFile(day));
    expect(ics['DTSTART;VALUE=DATE']).toBe('20270423');
    expect(ics['DTEND;VALUE=DATE']).toBe('20270424');
    expect(new URL(googleCalendarUrl(day)).searchParams.get('dates')).toBe('20270423/20270424');
    // The exclusive end rolls over the month and the year.
    expect(entry({ ...blank, dateISO: '2027-12-31' }).end).toBe('20280101');

    const open = entry({ endTime: '' });
    expect(open.end).toBe('');
    expect(parseIcs(calendarFile(open))).not.toHaveProperty('DTEND');
    expect(new URL(googleCalendarUrl(open)).searchParams.get('dates')).toBe('20270424T000000Z/20270424T000000Z');
  });

  test('no entry without a real event date', () => {
    for (const change of [{ dateValid: false }, { dateISO: '' }, { dateISO: '2027-02-30' }, { dateISO: 'April 23' }]) {
      expect(calendarEvent({ ...evening, ...change })).toBeNull();
    }
  });

  test('the file escapes and folds whatever is typed in the admin', () => {
    const themeName = `Commas, semicolons; back\\slashes \\n and «ünïcödé» ${'🎤é'.repeat(40)}`;
    const venueName = 'Hall A;\r\nRoom 2, upstairs';
    const e = entry({ themeName, venueName });
    const file = calendarFile(e);
    // Folding never cuts a character: every line is valid UTF-8 on its own, and unfolding gives the text back.
    expect(file).not.toContain('\ufffd');
    const ics = parseIcs(file);
    expect(ics.SUMMARY).toBe(`${SITE_NAME}: ${themeName}`);
    expect(ics.LOCATION).toContain('Hall A;\nRoom 2, upstairs, Santa Clara University');
    // The Google link carries the same words.
    const google = new URL(googleCalendarUrl(e)).searchParams;
    expect(google.get('text')).toBe(e.title);
    expect(google.get('details')).toBe(e.description);
  });

  test('the id lasts all year and the time stamp does not depend on when the site is built', () => {
    const ics = parseIcs(calendarFile(entry()));
    expect(ics.UID).toBe(`TEDxSantaClaraUniversity-2027@${new URL(CLUB_URL).hostname}`);
    expect(ics.DTSTAMP).toBe('20260423T000000Z');
    // A changed date or theme is still the same entry; next year's is another.
    expect(entry({ dateISO: '2027-05-07', themeName: 'Other' }).uid).toBe(ics.UID);
    expect(entry({ dateISO: '2028-04-21' }).uid).not.toBe(ics.UID);
    // February 29 has no "a year before": still a real time stamp.
    expect(entry({ dateISO: '2028-02-29' }).stamp).toBe('20270301T000000Z');
  });

  test('analytics knows the two links from any other', () => {
    const kind = (href: string) => calendarLinkKind(new URL(href), SITE_URL);
    expect(kind(`${SITE_URL}/calendar.ics`)).toBe('file');
    expect(kind(googleCalendarUrl(entry()))).toBe('google');
    for (const other of [`${SITE_URL}/schedule`, 'https://example.com/calendar.ics', 'https://calendar.google.com/']) expect(kind(other)).toBeNull();
  });
});

/** This build's own content. */
const { themeName, dateISO, venueName, campus } = eventFacts();
const doors = contentValue('settings.yaml', 'doorsTime');
const end = contentValue('settings.yaml', 'endTime');
const buyable = ticketsBuyable({
  ticketState: contentValue('tickets.yaml', 'ticketState') as Settings['ticketState'],
  ticketUrl: contentValue('tickets.yaml', 'ticketUrl'),
  ticketEmbedUrl: contentValue('tickets.yaml', 'ticketEmbedUrl'),
});

test.describe('on the built site', () => {
  test('/calendar.ics is a calendar file with this event in it', async ({ request }) => {
    const res = await request.get('/calendar.ics');
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toBe('text/calendar; charset=utf-8');
    // Shown, not forced into Downloads: Safari on iPhone opens its "Add to Calendar" sheet.
    expect(res.headers()['content-disposition']).toBe(`inline; filename="${SITE_NAME}-${dateISO.slice(0, 4)}.ics"`);
    const ics = parseIcs(await res.text());
    expect(ics.VERSION).toBe('2.0');
    // Not an invitation: METHOD would need an organizer, and the same word in the content type.
    expect(ics).not.toHaveProperty('METHOD');
    expect(ics.SUMMARY).toBe(`${SITE_NAME}: ${themeName}`);
    expect(ics.LOCATION).toContain(`${venueName}, ${campus}`);
    expect(ics.URL).toBe(SITE_URL);
    expect(ics.DESCRIPTION).toContain(SITE_URL);
    expect(ics.DESCRIPTION).toContain('This calendar entry is not a ticket.');
    expect(ics.DESCRIPTION).toContain(LICENCE);
    // The club's addresses are on the site, not in people's calendars.
    expect(ics.DESCRIPTION).not.toMatch(/@/);
    if (doors) {
      expect(atVenue(ics.DTSTART)).toBe(`${dateISO} ${clock(doors)}`);
      expect(ics.DESCRIPTION).toContain(`Doors open at ${doors}.`);
      if (end) expect(atVenue(ics.DTEND)).toContain(clock(end));
    }
  });

  const block = (page: Page) => page.locator('[data-add-to-calendar]');
  const google = 'Add to Google Calendar (opens in a new tab)';
  const file = 'Add to Apple or Outlook (calendar file)';

  test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false });

    test('two plain links in Tickets (while there is nothing to buy) and on /schedule, nowhere else', async ({ page, request }) => {
      await page.goto('/');
      await expect(block(page)).toHaveCount(buyable ? 0 : 1);
      await expect(page.locator('[data-section="tickets"] [data-add-to-calendar]')).toHaveCount(buyable ? 0 : 1);
      await page.goto('/venue');
      await expect(block(page)).toHaveCount(0);

      await page.goto('/schedule');
      await expect(block(page)).toHaveCount(1);
      await expect(block(page).getByRole('link')).toHaveCount(2);
      const ics = parseIcs(await (await request.get('/calendar.ics')).text());
      const toGoogle = block(page).getByRole('link', { name: google, exact: true });
      await expect(toGoogle).toHaveAttribute('target', '_blank');
      await expect(toGoogle).toHaveAttribute('rel', /noopener/);
      const url = new URL((await toGoogle.getAttribute('href'))!);
      expect(url.origin + url.pathname).toBe('https://calendar.google.com/calendar/render');
      expect(url.searchParams.get('action')).toBe('TEMPLATE');
      expect(url.searchParams.get('text')).toBe(ics.SUMMARY);
      expect(url.searchParams.get('location')).toBe(ics.LOCATION);
      expect(url.searchParams.get('details')).toBe(ics.DESCRIPTION);
      if (doors && end) expect(url.searchParams.get('dates')).toBe(`${ics.DTSTART}/${ics.DTEND}`);
      await expect(block(page).getByRole('link', { name: file, exact: true })).toHaveAttribute('href', '/calendar.ics');
    });

    test('not on paper, where a link is no use', async ({ page }) => {
      await page.goto('/schedule');
      await expect(block(page)).toBeVisible();
      await page.emulateMedia({ media: 'print' });
      await expect(block(page)).toBeHidden();
    });
  });

  test('the file link saves the file and the page stays; nothing is asked of Google', async ({ page }) => {
    const outside: string[] = [];
    page.on('request', (r) => {
      if (!r.url().startsWith('http://127.0.0.1')) outside.push(r.url());
    });
    await page.goto('/schedule');
    // The motion engine, which takes over in-site links, is running.
    await expect(page.locator('html.motion')).toHaveCount(1);
    await page.waitForLoadState('networkidle');
    const link = block(page).getByRole('link', { name: file, exact: true });
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    expect(download.suggestedFilename()).toBe(`${SITE_NAME}-${dateISO.slice(0, 4)}.ics`);
    await page.waitForTimeout(800);
    await expect(page).toHaveURL(/\/schedule$/);
    await expect(page.locator('html.nav-pending')).toHaveCount(0);
    expect(outside).toEqual([]);
  });

  for (const width of [320, 390]) {
    test.describe(`on a ${width} px phone`, () => {
      test.use({ viewport: { width, height: 700 }, hasTouch: true, isMobile: true });
      test('both links are full-size targets that fit the screen', async ({ page }) => {
        for (const route of buyable ? ['/schedule'] : ['/schedule', '/?quality=static']) {
          await page.goto(route);
          for (const link of await block(page).getByRole('link').all()) {
            const box = (await link.boundingBox())!;
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.width).toBeGreaterThanOrEqual(44);
            expect(box.x + box.width).toBeLessThanOrEqual(width);
          }
        }
      });
    });
  }
});

/**
 * The Tickets section in every ticket state, without changing content or building
 * again: the real source, compiled with the project's TypeScript (Playwright
 * rewrites JSX in files it imports), with only the content reader and the scroll
 * animation replaced.
 */
function loadTickets() {
  const root = process.cwd();
  const cache = new Map<string, Record<string, unknown>>();
  const stubs: Record<string, unknown> = {
    '@/lib/content': { getFaq: async () => [{ question: 'Q', answer: 'A' }] },
    '@/motion/sections/TicketsMotion': { TicketsMotion: () => null },
    'next/link': { __esModule: true, default: (p: object) => createElement('a', p) },
  };
  const load = (path: string): Record<string, unknown> => {
    const found = [path, `${path}.ts`, `${path}.tsx`].find((f) => /\.tsx?$/.test(f) && existsSync(f))!;
    if (cache.has(found)) return cache.get(found)!;
    const mod: { exports: Record<string, unknown> } = { exports: {} };
    cache.set(found, mod.exports);
    const { outputText } = ts.transpileModule(readFileSync(found, 'utf8'), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    const require = (id: string) => {
      if (id in stubs) return stubs[id];
      if (id.startsWith('@/')) return load(join(root, 'src', id.slice(2)));
      if (id.startsWith('.')) return load(join(found, '..', id));
      return createRequire(found)(id) as unknown;
    };
    new Function('require', 'module', 'exports', outputText)(require, mod, mod.exports);
    return mod.exports;
  };
  return load(join(root, 'src/components/sections/Tickets')).Tickets as (p: { settings: object }) => Promise<ReactElement>;
}

test('Tickets offers the calendar in every state except while tickets can be bought', async () => {
  const Tickets = loadTickets();
  const base = {
    ...evening,
    eventName: SITE_NAME,
    dateLong: 'Friday, April 23, 2027',
    capacity: 100,
    ticketUrl: '',
    ticketEmbedUrl: '',
    ticketSaleExpected: '',
    ticketPriceNote: '',
    newsletterUrl: 'https://example.com/list',
    livestreamUrl: '',
    sections: { showFaq: true },
  };
  const offered = async (change: object) =>
    renderToStaticMarkup(await Tickets({ settings: { ...base, ...change } })).includes('href="/calendar.ics"');
  const shop = 'https://tickets.example.com/e';
  expect(await offered({ ticketState: 'coming-soon' })).toBe(true);
  // "On sale" with no link yet: nothing to buy, so the date is still worth saving.
  expect(await offered({ ticketState: 'on-sale' })).toBe(true);
  expect(await offered({ ticketState: 'on-sale', ticketUrl: shop })).toBe(false);
  expect(await offered({ ticketState: 'on-sale', ticketEmbedUrl: shop })).toBe(false);
  expect(await offered({ ticketState: 'sold-out', ticketUrl: shop })).toBe(true);
  expect(await offered({ ticketState: 'closed' })).toBe(true);
  // No real event date: never.
  expect(await offered({ ticketState: 'coming-soon', dateValid: false })).toBe(false);
});
