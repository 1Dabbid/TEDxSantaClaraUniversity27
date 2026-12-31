# TEDxSantaClaraUniversity · Fine Print

The event site for **TEDxSantaClaraUniversity**, theme **Fine Print**: Friday, April 23, 2027, Locatelli Student Activity Center, Santa Clara University. Live at **https://fineprint.tedxscu.com** (Vercel, from the GitHub repo `1Dabbid/TEDxSantaClaraUniversity27`).

Public pages: the home page (`/`, the scroll story), the topic pages `/speakers`, `/schedule`, `/venue`, `/partners`, `/team`, `/faq` (shared header and closing band in `src/components/pages/`; the navigation rule is documented at the top of `src/components/nav.ts`) and one page per speaker (`/speakers/<slug>`). Every word, date, link and photo is edited in a content admin at `/keystatic`; nobody needs to touch code to run the event.

| You want to… | Read |
| --- | --- |
| Change words, speakers, tickets, sponsors, FAQ | [docs/EDITING.md](docs/EDITING.md) |
| Put the site on Vercel, connect the domain, turn on the online admin | [docs/DEPLOY.md](docs/DEPLOY.md) |
| See how many people visit (Google Analytics, off by default) | [docs/ANALYTICS.md](docs/ANALYTICS.md) |
| Re-theme the site for next year's event | [docs/NEXT-YEAR.md](docs/NEXT-YEAR.md) |
| Work on the code | the rest of this file |

Stack: Next.js 16 (App Router, Turbopack) · React 19 · TypeScript · Tailwind CSS 4 · Keystatic (content in `/content`) · GSAP (ScrollTrigger, SplitText) + Lenis · three.js via @react-three/fiber, loaded lazily · Playwright + axe-core for tests. Node 22 (`.nvmrc`), npm.

## Quick start

```bash
npm ci             # install exactly what package-lock.json says
npm run dev        # http://localhost:3000 (admin: http://localhost:3000/keystatic)
npm run build      # production build: every public page is statically generated
npm run start      # serve the production build on :3000
npm run lint       # ESLint
npm run typecheck  # next typegen && tsc --noEmit
npm run test:e2e   # Playwright end-to-end suite (see Testing)
npm run check:content  # every content warning/error the build would report (exit 1 if any; --errors-only for blocking ones)
```

## The content admin

`/keystatic` is a Keystatic admin generated from `keystatic.config.ts`. Each save writes a YAML file in `content/` (or an image in `public/images/speakers|team|sponsors/`).

- **Local mode** (default): edits write straight to files on your computer. It only runs under `npm run dev`.
- **GitHub mode**: switched on when all four Keystatic variables are set at build time (`KEYSTATIC_GITHUB_CLIENT_ID`, `KEYSTATIC_GITHUB_CLIENT_SECRET`, `KEYSTATIC_SECRET`, `NEXT_PUBLIC_KEYSTATIC_GITHUB_APP_SLUG`; see `.env.example` and [docs/DEPLOY.md](docs/DEPLOY.md)). Editors sign in with GitHub on the live site; each save is a commit to the repo, and Vercel rebuilds.
- **Off** everywhere else: a production build (`npm run build`, any Vercel deployment) without all four variables answers **404** on `/keystatic` and `/api/keystatic/*` (`src/lib/admin.ts`). Local mode has no sign-in of its own, so it must never be reachable on a deployed site.

Pages read content only through `src/lib/content.ts` (Keystatic's reader, at build time); components never import Keystatic. Editor mistakes never break the build: the loader reads through a lenient copy of the admin schema and repairs or drops bad links, images (checked by magic bytes, `src/lib/content-images.ts`), slugs, dates and times with a "Content warning" naming the file and field (`src/lib/content-checks.ts`); only invalid YAML or an impossible select option stops the build, with a message naming the file, the field label and the allowed values. The event name is the constant `SITE_NAME`, not an admin field. The admin splits event settings into six singletons (Event basics, Theme copy, Venue & directions, Tickets & speaker applications, Contact, Show / hide sections) and `getSettings()` merges them into one `Settings` object. **Theme copy** (`content/theme-copy.yaml`, defaults in `src/lib/theme-copy.ts`, resolved by `resolveThemeCopy()` in `content-checks.ts`) holds the theme-specific headings, footnotes, captions and empty-state lines as `settings.copy`; components never hard-code those. The canonical site URL (the `SITE_URL` env var at build time, else `DEFAULT_SITE_URL`), club URL and the TEDx seat cap live in `src/lib/site.ts`, not content; the share-image alt text (`ogAlt()`), venue line and seat label helpers there are built from content. **Event basics > Seat capacity** (`settings.capacity`) is the single seat count for every page; the Tickets ruler draws one tick per seat and passes the count to its scroll moment as `data-seats`. **Livestream link** renders as `WatchLive` (`src/components/ui/WatchLive.tsx`) in the hero and Tickets, and nothing while blank.

## Architecture

```
src/
  app/                  layout.tsx: minimal root layout (document, font, metadata) shared by site and admin
  app/(site)/           the public pages, under the site chrome (components/SiteShell.tsx): /, /partners,
                        /speakers, /speakers/[slug] (+ its opengraph-image.tsx), error.tsx (page error boundary)
  app/                  outside the group: /keystatic, /api/keystatic (no site chrome or CSS, so Keystatic's
                        popovers paint above the form), sitemap.ts, robots.ts (noindex on Vercel previews), manifest.ts, calendar.ics (the "Add to calendar" file, lib/calendar.ts), icons (icon.svg,
                        favicon.ico, apple-icon.png; rasters from scripts/generate-icons.mjs),
                        opengraph-image.tsx (built at build time), not-found.tsx (renders SiteShell itself: a 404
                        is outside every route group), global-error.tsx (self-contained, root layout failures)
  components/           SiteShell (site CSS, header, footer, scene gate, smooth scroll, motion root), Header, Footer,
                        MobileMenu, Logo, SkipLink, nav.ts
  components/sections/  Hero, Theme, Speakers, Schedule, Venue, Tickets, PartnerBand (not a scene section), Team, Faq, Newsletter
  components/print/     the "fine print" primitives: clause numbers, TBA marker, status register, crop marks, JSON-LD
  lib/                  content.ts (loader), quality.ts (tiers), site.ts (constants), dates.ts (fixed-timezone dates), jsonld.ts, links.ts, tickets.ts, admin.ts (whether /keystatic exists)
  motion/               MotionRoot, SmoothScroll (Lenis), SceneGate, gsap.ts, lenisRef.ts, useSectionMotion.ts
  motion/engine/        reveal, cursor, magnetic, navigation (page transitions), chrome (header), focus
  motion/sections/      one scroll moment per section (*Motion.tsx) + kit.ts
  scene/                the WebGL scene (see below)
```

**The HTML is the design.** The server always renders the static, reduced-motion version: everything readable and visible without JavaScript. Motion and the 3D scene are layered on top in the browser and never carry content.

### Scene contracts (`src/scene/`)

- `scrollState.ts`: a plain mutable singleton (no React renders): `progress` (page 0..1), `sections[id]` for each entry of `SECTION_IDS` (`hero, theme, speakers, schedule, venue, tickets, team, faq, newsletter`; 0 when the section top meets the viewport bottom, 1 when its bottom meets the viewport top), `pointer` (-1..1, y up), `velocity`. `src/motion/SmoothScroll.tsx` is its only writer; sections are found by `[data-section="<id>"]`. The order of sections in `src/app/(site)/page.tsx` must match `SECTION_IDS`. Sections follow content state (docs/EDITING.md, "What appears when"): Speakers and Schedule shrink to a short "to be announced" beat, and Team renders nothing until a name is public, so its progress stays 0 and `journey()` skips it.
- `SceneCanvas.tsx`: the single fixed, full-viewport, `aria-hidden`, `pointer-events: none` canvas. Pixel ratio up to 2 on high and 1.5 on low, less on a slow device. Never import it statically: `SceneLoader` loads it with `next/dynamic({ ssr: false })` after `load` + idle.
- `Experience.tsx`: the scene itself (microphone, rug, spotlight, 100 seats, one scroll-driven camera); keeps its default export and `quality` prop. It steps resolution and then detail and post-processing down by itself when the frame rate stays low (`governor.ts` holds the steps; `SceneCanvas.tsx` alone sets the pixel ratio).
- **Tuning points**: `choreography.ts` is the camera choreography as data: one subject (the microphone), one continuous camera move over the whole scroll journey (where section k spans J = k..k+1). The move is written as a few keys per channel (`DESKTOP_MOVE`, `PORTRAIT_MOVE`: distance, orbit, elevation, aim, screen anchor) plus light keys, and sampled into `DESKTOP_SHOTS` / `PORTRAIT_SHOTS`; `AWAY_SHOT` frames other routes. Where the subject sits across the width over Speakers, Venue and Tickets is measured from the page layout (`contentLayout.ts`). Its rules (no cuts or reversals, speed limits per scroll step for the turn, the subject's travel and the change of scale, never still while a 3D section shows, the subject in frame and clear of the copy) are checked by `window.__sceneSim.motion()` with `?scene-debug=1`; pass it the copy boxes from `__sceneSim.copyBoxes()` at each step to check the copy against the real layout. `engraving.ts` is the text laser-etched around the microphone (event name, theme, date, venue, license line, numbered clauses). The theme, date, venue and seat lines come from content at run time (`engravingLines()` in `src/lib/site.ts`, passed in by the site shell); the constants in `engraving.ts` are only their fallbacks, so edit the content, not the constants, and regenerate the still frames afterwards (`npm run stills`). The clauses and the choreography are meant to be edited in code.
- `SceneGate` (`src/motion/SceneGate.tsx`, in `SiteShell`) decides whether the scene exists: mounted on `/` when `useSceneEnabled()`; on other routes only if the home page was already shown in this visit (then the canvas is hidden and paused, so going back home is instant). A cold load of `/partners` or a speaker page never downloads three.js.
- Readability never depends on the canvas: sections carry their own scrims (`scrim-*`, `hero-scrim`, `theme-scrim`, … in `globals.css`).

### Still frames (`src/components/SceneStills.tsx`, `public/stills/`)

Visitors who never get the live canvas (no JavaScript, reduced motion, Save-Data, no WebGL, a software renderer) see still frames of the same shots instead: hero microphone, engraved macro, the rug in its spotlight, the schedule orbit, the room of seats. They are server-rendered `<picture>` elements (AVIF + WebP, landscape and portrait), driven by CSS only:

- **Default**: one fixed stack under the sections' scrims. Each section's still cross-fades in as the section reaches mid-viewport (scroll-driven animations on named view timelines, set in the "Scene stills" block of `globals.css`). A still below the hero stays `display: none`, so its lazy image is not requested, until its section enters the viewport.
- **Reduced motion**, and browsers without scroll-driven animations when motion is off: no stack; each section carries its still as a background plate (`::before`, top of the section, fading out). Without scroll-driven animations and with motion on, only the hero still shows.
- **Live scene**: visitors who get the canvas never see a still. The boot script in `SiteShell` sets `html.scene-likely` before first paint (home page, motion on, not 2G, not forced colours, not `?quality=static`), which keeps the stack hidden (the hero image is `loading="lazy"`, so it is not even requested); `SceneGate` runs the GPU probe right after the first paint, prefetches the scene chunk once the scene is confirmed, sets `html.scene-pending` and then `html.scene-live` once the canvas has drawn. The page shows black until the canvas fades in. If the probe finds no usable WebGL (or the scene fails, or the context is lost), `scene-likely` is removed and the stills fade in. The same happens if the scene runs but stays slow: it lowers its quality step by step, and if it is still under 24 frames a second at the last step for about six seconds, the canvas is hidden and paused and the stills take over for the rest of the visit.
- Save-Data (with JavaScript): the hero still only (`html.save-data`). Print: hidden. Home page only.
- **The closing shot** (`closing-*`, `src/components/sections/Newsletter.tsx`): the lit stage from the back row, behind the mailing list. Every visitor gets this one, live scene included (the canvas stays asleep there); it is lazy, so it loads only near the end of the page. Its camera and light are in the `SHOTS` entry of the capture script, not in `choreography.ts`.

**Regenerate them whenever the scene changes** (`src/scene/**`: shots, materials, lighting, engraving) and commit the images; the build itself never needs a GPU:

```bash
npm run build
PW_CHROMIUM_PATH=/path/to/chromium npm run stills     # starts `next start` on :3121 if nothing answers there
```

`scripts/capture-stills.mjs` opens `/?quality=high&perf=off&scene-debug=1&snap=1` (landscape 1600x900, high tier) and `/?quality=low&…` (portrait, 390x780 at DPR 2 = 780x1560, low tier) in one headless Chromium, hides all DOM, scrolls to each shot's journey position (`SHOTS` at the top of the script, J as in `choreography.ts`), waits until the frame has settled and is not black (SwiftShader is slow: several minutes in all), then encodes with `sharp` (bundled with Next.js) at the highest quality under the per-file budget. Options: `STILLS_ONLY=theme,portrait`, `STILLS_RAW=<dir>` + `STILLS_RESUME=1` to keep captures already made, `STILLS_ENCODE_ONLY=1` to re-encode, a `darken` factor per shot if text contrast over a frame needs it, `STILLS_URL` for a server you started yourself. If a shot moves to another J, update `SHOTS`; if the output size changes, update `SceneStills.tsx`.

### Motion engine (`src/motion/`)

- `html.motion` is set by an inline script before first paint, by the same rules as the quality tier (JS on, no reduced motion, no Save-Data, no 2G connection, not `?quality=static`, WebGL not known to be missing, not on `/keystatic`), so a visit that will be static never gets the taller motion layout or downloads the motion engine. `MotionRoot` follows later changes (a first visit without WebGL is only known after the GPU probe; the Reduce motion switch) and keeps the reader on their deep link or in their section when it switches (`src/motion/anchor.ts`). All pre-reveal CSS is scoped to `html.motion`.
- Resizing the window or rotating a phone keeps the reader in the same section at the same fraction (`SmoothScroll`).
- Section moments far below the fold are set up at an idle moment, or when the reader comes near, instead of during page load (`useSectionMotion`).
- `MotionRoot` lazy-loads the engine (`src/motion/engine/index.ts`): `reveal.ts` (the `data-reveal="lines|chars|fade|rule|stagger"` attribute API, CSS failsafe if the engine never arrives), `cursor.ts` (`data-cursor="link|loupe"`), `magnetic.ts` (`data-magnetic`), `navigation.ts` (smooth anchors with header offset, a curtain between routes, focus moved to `#main`, scroll position restored on back/forward), `chrome.ts` (header hides on scroll down; red reading-progress hairline), `focus.ts`.
- `SmoothScroll` dynamically imports GSAP and Lenis only when motion is on; Lenis runs on the GSAP ticker. Always import GSAP from `@/motion/gsap`.
- Section moments live in `src/motion/sections/*Motion.tsx`, run through `useSectionMotion` (lazy GSAP, scoped context, reverted on route change). Gate any new animation on `useQuality() !== 'static'` and animate *from* the static layout.

### Quality tiers (`src/lib/quality.ts`)

`useQuality()` returns `'high' | 'low' | 'static'` (the server and hydration always see `static`).

| Tier | When | What runs |
| --- | --- | --- |
| `static` | `prefers-reduced-motion`, Save-Data, a 2G/slow-2G connection, or no WebGL | no canvas, no Lenis, native scroll, no scroll animation |
| `low` | touch-only pointer, viewport under 768 px wide or under 600 px on its short side, ≤ 2 GB memory or ≤ 2 cores, ≤ 4 GB **and** ≤ 4 cores, a GPU on the weak list, or a software renderer | motion, smooth scroll, cheaper scene |
| `high` | everything else (a 4-core laptop with a real GPU and a mouse) | everything |

Separately, `sceneEnabled()` / `useSceneEnabled()` is **false when WebGL only runs on a software rasterizer** (SwiftShader, llvmpipe, Microsoft Basic Render Driver, or a "major performance caveat"): such a device keeps motion (`low`) but never downloads the scene. The WebGL probe runs at the first idle moment after hydration; until then the scene stays off and the probe may lower the tier.

### Debug switches (query string on the first URL of a visit)

| Switch | Effect |
| --- | --- |
| `?quality=high`, `?quality=low`, `?quality=static` | force the tier; `high`/`low` also force the scene on, even on software WebGL |
| `?perf` | exposes `window.__fpPerf` (`gsap`, `ScrollTrigger`, `lenis`, `refreshes` count) for performance and leak audits |
| `?perf=off` | turns off the scene's automatic quality step-down and its hand-over to the still frames (also exposes `__fpPerf`) |
| `?perf=slow` | makes the scene read every frame as slow: it steps down within seconds and hands over to the still frames (tests) |
| `?post=0` | scene without post-processing |
| `?scene-debug=1` | writes per-frame camera/quality state to `window.__scene`; enables the `envrot` and `keymul` lighting parameters |

Build and environment switches: `SITE_URL=https://… npm run build` sets the canonical origin (see docs/DEPLOY.md, "The canonical URL"; the e2e suite reads the same variable). `ANALYZE=1 npm run build` emits browser source maps so first-load chunks can be attributed per module. `CSP_FRAME_SRC` (space-separated origins) adds extra allowed frame origins for a ticket checkout embed that nests a second frame; the embed URL's own origin is read from `content/tickets.yaml` at build time. `NEXT_PUBLIC_GA_MEASUREMENT_ID=G-…` switches Google Analytics on (off by default; production builds only, never Vercel previews; see [docs/ANALYTICS.md](docs/ANALYTICS.md)) and adds Google's hosts to the public site's policy. See `next.config.ts` for the full Content-Security-Policy and headers.

### Performance budget

- Initial JavaScript on `/`: **≈148 KB gzip** actually downloaded. The framework floor (Next.js + React runtime) is ≈138–140 KB, so the site's own code adds about 10 KB.
- The 3D chunk (three.js, @react-three/fiber and the scene) is **≈260 KB gzip, lazy**: requested only after `load` + idle, only on `/`, only when the scene is enabled.
- GSAP, Lenis and the motion engine load on demand and never in static mode. The stylesheet is inlined into the HTML (`experimental.inlineCss`). Fonts are self-hosted; there is no third-party request on public pages unless Google Analytics is switched on (docs/ANALYTICS.md), and then `gtag.js` is requested only after `load`, the scene's first frames and an idle moment.
- To check: `ANALYZE=1 npm run build`, then load the production build with DevTools' network panel (JS filter, "transferred" column).

## Testing

`tests/e2e` holds a Playwright suite (Chromium) that runs against a production build (`npm run build && npm run start` on port 3100, configured in `playwright.config.ts`). It covers: every public route (status 200, exactly one `h1`, a title and description, no console errors or failed requests), the no-JavaScript home page (full event name, date, venue, Tickets link, the TEDx license sentence), no sponsor logos on the home page, anchors that resolve, the mobile menu (focus trap, Escape), reduced motion, the `?quality=` overrides (the canvas mounts with `?quality=low`), scroll restoration across a page transition, the FAQ by keyboard, horizontal overflow at 320/390/768/1440 px, robots.txt, the sitemap, noindex on unannounced speakers, the admin being switched off (404 on `/keystatic` and the Keystatic API, since the suite's build has no GitHub variables), the "Watch live" livestream link (`livestream.spec.ts` renders the component with a sample URL, so no livestream URL is ever committed for testing, and checks the built home page against `content/contact.yaml`), axe-core accessibility checks on `/`, `/partners` and a speaker page, and the content loader's defensive checks (`content-checks.spec.ts`: link normalisation, slugs, dates, times, TED texts, FAQ placeholders, image type sniffing, with temporary fixtures, never `/content`). Google Analytics is covered twice: `analytics-off.spec.ts` on the normal build (no Google host in the policy, no off-site request) and `analytics-on.spec.ts` on a second build with a made-up Measurement ID, which the config builds first, keeps in `.next-ga` and serves on the next port (requests to Google are answered inside the test, never sent). Record a known bug as a `test.fixme` that describes the correct behaviour, and remove the marker with the fix.

```bash
npm run test:e2e                                         # builds, serves, tests
PW_SKIP_BUILD=1 npm run test:e2e                         # reuse the existing .next (and .next-ga) builds
PW_SKIP_ANALYTICS=1 npm run test:e2e                     # leave out the second build and analytics-on.spec.ts
PW_CHROMIUM_PATH=/path/to/chromium npm run test:e2e      # use a Chromium already on disk
npx playwright install chromium                          # or download the matching browser once
npm run test:e2e:report                                  # open the last HTML report
```

The working admin is not covered by the suite (it would need a second, `next dev` server). Check it by hand after touching `keystatic.config.ts`, `src/lib/admin.ts` or `src/app/keystatic`: run `npm run dev`, open `http://localhost:3000/keystatic`, and check that the sidebar lists **Event basics** and that an entry opens.

CI (`.github/workflows/ci.yml`) runs lint, typecheck and build in one job, and the e2e suite in a second job (`npx playwright install --with-deps chromium`); the HTML report is uploaded as an artifact when it fails.

## Deployment

Vercel builds the production branch (the repo's default branch; rename it to `main` before importing, see the guide) on every push (including every save in the admin in GitHub mode); pull requests and other branches get preview URLs. Step-by-step setup, the domain, the Keystatic GitHub App and rollback are in [docs/DEPLOY.md](docs/DEPLOY.md).

## Brand rules baked in

- Always write **TEDxSantaClaraUniversity** in full.
- The logo (`public/brand/logo-on-black.png`, `logo-on-white.png`) only sits on solid black (header, footer, OG image) with clear space. Never place it over the canvas, recolour, distort or combine it with other marks.
- The footer carries the required line: "This independent TEDx event is operated under license from TED."
- Sponsor logos appear only on `/partners`, at most 24 px tall and 72 px wide (always smaller than the event logo).
- Accent red `#EB0028` (editable in Event basics), used sparingly.
