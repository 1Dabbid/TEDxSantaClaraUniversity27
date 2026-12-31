/**
 * Where the two "Add to calendar" links lead (src/components/ui/AddToCalendar.tsx).
 * On its own, without imports, because Analytics.tsx recognizes the links by these
 * in the browser; what the entry says is built in calendar.ts, at build time.
 */

/** The calendar file for Apple Calendar, Outlook and the rest (src/app/calendar.ics/route.ts). */
export const CALENDAR_FILE_PATH = '/calendar.ics';
/** Google Calendar's "new event" page, filled in from the address. */
export const GOOGLE_CALENDAR_URL = 'https://calendar.google.com/calendar/render';

/** Which of the two a link is, or null for any other link. */
export function calendarLinkKind(link: { origin: string; pathname: string }, siteOrigin: string): 'google' | 'file' | null {
  if (link.origin === siteOrigin && link.pathname === CALENDAR_FILE_PATH) return 'file';
  return `${link.origin}${link.pathname}` === GOOGLE_CALENDAR_URL ? 'google' : null;
}
