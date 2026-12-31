import { GOOGLE_CALENDAR_URL } from './calendar-links';
import type { Settings } from './content';
import { isRealDate } from './content-checks';
import { EVENT_TIME_ZONE, eventDateTimes } from './dates';
import { CLUB_URL, SITE_NAME, SITE_URL, venueLine } from './site';

/**
 * The event as a calendar entry, built only from Event basics and Venue, for the
 * two "Add to calendar" links: a filled-in Google Calendar page and the file at
 * /calendar.ics (RFC 5545) that Apple Calendar, Outlook and others open.
 *
 * An entry someone has saved is a copy: it never follows a later change here. So
 * its text says when the times are approximate and sends people back to the site.
 */

type CalendarSettings = Pick<
  Settings,
  'themeName' | 'dateISO' | 'dateValid' | 'doorsTime' | 'talksTime' | 'endTime' | 'timesNote' | 'venueName' | 'venueCampus' | 'venuePostalAddress'
>;

export type CalendarEvent = {
  title: string;
  location: string;
  description: string;
  /** No start time is known yet: `start` and `end` are then dates, the end one day later (exclusive). */
  allDay: boolean;
  /** "20270424T000000Z" (UTC), or "20270423" for an all-day entry. */
  start: string;
  /** '' while the start is known and the end is not. */
  end: string;
  /** The same for every version of this year's entry, so adding it again updates it where the app allows. */
  uid: string;
  /** Fixed by the event date, never the build's clock: the same content always gives the same file. */
  stamp: string;
};

const LICENCE_LINE = 'This independent TEDx event is operated under license from TED.';

/** "2027-04-23T17:00:00-07:00" -> "20270424T000000Z". */
const utcStamp = (iso: string | number) => new Date(iso).toISOString().replace(/[-:]|\.\d{3}/g, '');
const compactDate = (utcMs: number) => utcStamp(utcMs).slice(0, 8);

/** The entry, or null when the event date is not a real date (then nothing offers it). */
export function calendarEvent(s: CalendarSettings): CalendarEvent | null {
  if (!s.dateValid || !isRealDate(s.dateISO)) return null;
  const [year, month, day] = s.dateISO.split('-').map(Number);
  const { startDate, endDate = '' } = eventDateTimes(s.dateISO, s.doorsTime || s.talksTime, s.endTime);
  const allDay = startDate === s.dateISO;

  const times = [
    s.doorsTime ? `Doors open at ${s.doorsTime}.` : '',
    s.talksTime ? `Talks start at ${s.talksTime}.` : '',
    s.endTime ? `The event ends at ${s.endTime}.` : '',
  ].filter(Boolean);
  // The note itself (Event basics) speaks of what is still to come; a saved entry keeps only its gist.
  if (times.length && s.timesNote) times.push('Times are approximate.');
  const description = [
    times.join(' ') || 'Doors and talk times are to be announced.',
    `This entry does not update by itself. For the latest details, see ${SITE_URL}`,
    'You need a ticket to attend. This calendar entry is not a ticket.',
    LICENCE_LINE,
  ].join('\n\n');

  const a = s.venuePostalAddress;
  return {
    title: `${SITE_NAME}: ${s.themeName}`,
    location: [venueLine(s), a.street, a.city, [a.region, a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
    description,
    allDay,
    start: allDay ? compactDate(Date.UTC(year, month - 1, day)) : utcStamp(startDate),
    end: allDay ? compactDate(Date.UTC(year, month - 1, day + 1)) : endDate && utcStamp(endDate),
    uid: `${SITE_NAME}-${year}@${new URL(CLUB_URL).hostname}`,
    stamp: utcStamp(Date.UTC(year - 1, month - 1, day)),
  };
}

/** Google Calendar's new-event page with everything filled in; the visitor still has to save it there. */
export function googleCalendarUrl(e: CalendarEvent): string {
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: e.title,
    // Google needs both ends; without an end time the entry is a moment, not an invented length.
    dates: `${e.start}/${e.end || e.start}`,
    ctz: EVENT_TIME_ZONE,
    location: e.location,
    details: e.description,
  });
  return `${GOOGLE_CALENDAR_URL}?${params}`;
}

/** RFC 5545 TEXT: backslash, semicolon and comma escaped, line breaks as \n, other control characters dropped. */
const icsText = (text: string) =>
  text
    .replace(/[\\;,]/g, '\\$&')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');

/** A content line cut into pieces of at most 75 octets (UTF-8, never inside a character), joined by CRLF and a space. */
function foldLine(line: string): string {
  const pieces: string[] = [];
  let piece = '';
  let octets = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (octets + size > 75) {
      pieces.push(piece);
      piece = ' ';
      octets = 1;
    }
    piece += ch;
    octets += size;
  }
  return [...pieces, piece].join('\r\n');
}

/** The .ics file. No METHOD line: that marks an invitation sent by an organizer, and would have to name one (RFC 5546). */
export function calendarFile(e: CalendarEvent): string {
  const type = e.allDay ? ';VALUE=DATE' : '';
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${SITE_NAME}//Event//EN`,
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${e.uid}`,
    `DTSTAMP:${e.stamp}`,
    `DTSTART${type}:${e.start}`,
    ...(e.end ? [`DTEND${type}:${e.end}`] : []),
    `SUMMARY:${icsText(e.title)}`,
    `LOCATION:${icsText(e.location)}`,
    `DESCRIPTION:${icsText(e.description)}`,
    `URL:${SITE_URL}`,
    // An evening with no times yet should not block out the visitor's whole day.
    `TRANSP:${e.allDay ? 'TRANSPARENT' : 'OPAQUE'}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
    .map((line) => `${foldLine(line)}\r\n`)
    .join('');
}

/** "TEDxSantaClaraUniversity-2027.ics" */
export const calendarFileName = (s: Pick<Settings, 'dateISO'>) => `${SITE_NAME}-${s.dateISO.slice(0, 4)}.ics`;
