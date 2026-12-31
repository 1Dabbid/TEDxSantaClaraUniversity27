import type { Settings } from '@/lib/content';
import { partnerCta } from '@/lib/links';
import { MoreLink } from '@/components/pages/MoreLink';
import { SectionLabel } from '@/components/ui/SectionLabel';

/**
 * Partner invitation on the home page. Text only, by TEDx rule: no sponsor
 * logos or names on the home page, ever (tests/e2e/home-html.spec.ts). It
 * invites; the pitch itself (and the red "Become a partner") lives on /partners.
 *
 * Not a scene section (no data-section): it sits on black after Tickets, where
 * the 3D journey is already fading out, so the camera simply holds. Its ground
 * fades in over the first 6rem (no hard edge under the room above) and ends at
 * the density of the next section's scrim (.scrim-solid), and it drives the
 * still frames' fade to black (data-still-end, globals.css).
 */
export function PartnerBand({ settings }: { settings: Settings }) {
  const cta = partnerCta(settings);
  const mail =
    cta.kind === 'email'
      ? `mailto:${settings.partnershipsEmail}?subject=${encodeURIComponent(`Partnering with ${settings.eventName}`)}`
      : null;
  return (
    <section
      aria-labelledby="partner-band-title"
      data-still-end
      className="relative isolate bg-[linear-gradient(to_bottom,rgb(0_0_0/0),#000_6rem,#000_calc(100%-6rem),rgb(0_0_0/0.84))] py-24 sm:py-32"
    >
      <div className="shell">
        <div className="grid gap-10 border-y border-white/15 py-12 sm:py-16 md:grid-cols-12 md:items-end">
          <div className="md:col-span-7">
            <SectionLabel>For organizations</SectionLabel>
            <h2
              id="partner-band-title"
              data-reveal="lines"
              className="mt-6 text-title font-semibold tracking-tight text-balance"
            >
              {settings.copy.partnerBandHeading}
            </h2>
            <p data-reveal="fade" className="mt-5 max-w-xl text-lg text-mute">
              {settings.copy.partnerBandBody}
            </p>
          </div>
          <div className="flex flex-col items-start gap-4 md:col-span-5 md:items-end">
            {/* Navigation, not an action: the quiet link (Button.tsx, "Which style where"). */}
            <MoreLink href="/partners" label="Partnership details" className="" />
            {mail ? (
              <a href={mail} className="link-draw inline-block py-2.5 text-mute pointer-fine:py-1.5 hover:text-white [overflow-wrap:anywhere]">
                or write to {settings.partnershipsEmail}
              </a>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
