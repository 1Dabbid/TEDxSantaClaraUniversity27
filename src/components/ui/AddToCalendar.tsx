import type { ReactNode } from 'react';
import { Arrow } from '@/components/print/Print';
import { calendarEvent, googleCalendarUrl } from '@/lib/calendar';
import { CALENDAR_FILE_PATH } from '@/lib/calendar-links';
import type { Settings } from '@/lib/content';

const link =
  'group tap inline-flex min-h-11 items-center gap-2 text-[0.9375rem] font-medium tracking-tight text-white no-underline outline-offset-4 focus-visible:outline-2 focus-visible:outline-white pointer-fine:min-h-0 pointer-fine:py-0.5';

const Label = ({ children }: { children: ReactNode }) => (
  <span className="link-draw pb-0.5 group-hover:bg-[length:100%_1px] group-focus-visible:bg-[length:100%_1px]">{children}</span>
);

/**
 * "Add to calendar": a small caption and two plain links, no menu and no script.
 * Both are always in view because neither works everywhere: apps with their own
 * browser (Instagram's, for one) may do nothing with a calendar file, and Google's
 * page needs a Google account. The whole entry follows the settings
 * (src/lib/calendar.ts); without a real event date nothing is rendered.
 *
 * The file link is a plain <a>, not next/link: there is no page to go to, so the
 * page transition must leave it alone too (data-no-transition).
 */
export function AddToCalendar({ settings }: { settings: Settings }) {
  const event = calendarEvent(settings);
  if (!event) return null;
  return (
    <div data-add-to-calendar className="print:hidden">
      <p className="fine-print text-mute">Add to calendar</p>
      <div className="flex flex-wrap items-center gap-x-6 pointer-fine:mt-2">
        <a href={googleCalendarUrl(event)} target="_blank" rel="noopener noreferrer" data-cursor="link" className={link}>
          <Label>
            <span className="sr-only">Add to </span>Google Calendar
          </Label>
          <Arrow
            dir="up-right"
            className="text-mute transition-[color,translate] duration-500 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-white"
          />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        <a href={CALENDAR_FILE_PATH} data-no-transition data-cursor="link" className={link}>
          <Label>
            <span className="sr-only">Add to </span>Apple or Outlook
          </Label>
          <Arrow dir="down" className="text-mute transition-[color,translate] duration-500 group-hover:translate-y-0.5 group-hover:text-white" />
          <span className="sr-only"> (calendar file)</span>
        </a>
      </div>
    </div>
  );
}
