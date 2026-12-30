import { calendarEvent, calendarFile, calendarFileName } from '@/lib/calendar';
import { getSettings } from '@/lib/content';

/** Written once, at build time, like the pages. */
export const dynamic = 'force-static';

/**
 * /calendar.ics: the event for Apple Calendar, Outlook and any other calendar app.
 * `inline`, not `attachment`: Safari on iPhone then opens its own "Add to Calendar"
 * sheet instead of putting a file in Downloads. Computers save the file either way
 * (no browser shows this type as a page), under the name given here.
 */
export async function GET() {
  const settings = await getSettings();
  const event = calendarEvent(settings);
  if (!event) return new Response('The event date is not set yet.\n', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  return new Response(calendarFile(event), {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `inline; filename="${calendarFileName(settings)}"`,
    },
  });
}
