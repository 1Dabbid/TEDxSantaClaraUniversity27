import type { Quality } from '@/lib/quality';

/**
 * Adaptive quality: what each step down gives up, and when to take one. Pure
 * (no three.js, no DOM), so tests/e2e/scene-governor.spec.ts can run it as is.
 *
 * The steps, cheapest look first:
 *   0  as requested;
 *   1  fewer pixels (about a third off): soft, hardly seen in motion;
 *   2  fewer again, and the floor's faint reflection goes (one scene pass less);
 *   3  high tier only: the post pass and the high tier's detail go together, so
 *      the shaders are relinked once, not twice, and only on a device where
 *      pixels alone were not enough. Low tier: fewer pixels;
 *   4  the smallest picture still worth moving;
 *   then the still frames (SceneGate).
 */
type Tier = Exclude<Quality, 'static'>;

export const LAST_STEP = 4;

/** Drawing-buffer pixels per CSS pixel at each step, on a plain (1x) screen and at the tier's densest. */
const RATIOS: Record<Tier, { cap: number; plain: number[]; dense: number[] }> = {
  high: { cap: 2, plain: [1, 0.85, 0.72, 0.72, 0.6], dense: [2, 1.64, 1.3, 1.2, 1] },
  low: { cap: 1.5, plain: [1, 0.85, 0.75, 0.67, 0.6], dense: [1.5, 1.25, 1.05, 0.9, 0.8] },
};

/** The canvas' pixel ratio for a tier, a step and the screen's own ratio (window.devicePixelRatio). */
export function pixelRatio(tier: Tier, step: number, device: number): number {
  const { cap, plain, dense } = RATIOS[tier];
  const i = Math.min(Math.max(step, 0), LAST_STEP);
  const d = Math.min(Math.max(device, 0.25), cap);
  // Zoomed out in the browser (under 1): the same number of real pixels as on a plain screen.
  if (d <= 1) return plain[i] * d;
  return plain[i] + ((dense[i] - plain[i]) * (d - 1)) / (cap - 1);
}

/** What a tier still draws at a step. */
export const stepDraws = (tier: Tier, step: number) => ({
  /** Material and geometry detail, and with it the post pass. */
  tier: (tier === 'high' && step < 3 ? 'high' : 'low') as Tier,
  reflection: tier === 'high' && step < 2,
});

/** Where a laptop with a modest built-in GPU starts: full detail, fewer pixels, fewer still on a dense screen. */
export const modestStart = (tier: Tier, device: number) => (tier === 'high' ? (device > 1.25 ? 2 : 1) : 0);

export function createGovernor() {
  return {
    t: 0,
    frames: 0,
    /** Poor windows in a row. */
    bad: 0,
    /** Windows in a row that stayed slow at the last step; 'done' once the stills were asked for. */
    slow: 0 as number | 'done',
    /** Frame rate at the first step down, and how many steps were taken since. */
    fps0: 0,
    taken: 0,
  };
}
export type Governor = ReturnType<typeof createGovernor>;

/**
 * One frame. Returns 'down' to take the next step, 'stills' to give up on the
 * live scene, else null. `age` is seconds since the loop (re)started: the first
 * four are start-up work, not the device's pace. `handOver`: may ask for the
 * stills. `forceSlow` reads every window as slow (?perf=slow, tests).
 */
export function govern(
  g: Governor,
  dt: number,
  { age, step, handOver, forceSlow = false }: { age: number; step: number; handOver: boolean; forceSlow?: boolean },
): 'down' | 'stills' | null {
  const last = step >= LAST_STEP;
  if (last && (!handOver || g.slow === 'done')) return null;
  g.t += dt;
  g.frames++;
  if (g.t <= (forceSlow ? 0.3 : 1.5)) return null;
  const fps = forceSlow ? 0 : g.frames / g.t;
  g.t = 0;
  g.frames = 0;
  if (!last) {
    g.bad = fps < 46 ? g.bad + 1 : 0;
    if (g.bad < 2 || age <= 4) return null;
    // A phone in low power mode or a laptop in battery saver draws 30 frames a second whatever the
    // scene costs. Down to about half the pixels and nothing changed: stop giving up quality.
    if (g.taken >= 1 && step >= 2 && fps > 28 && fps < 32 && Math.abs(fps - g.fps0) < 2) return null;
    g.bad = 0;
    if (g.taken === 0) g.fps0 = fps;
    g.taken++;
    return 'down';
  }
  // Four slow windows in a row, so a hiccup or a tab coming back (the loop sleeps while hidden, and
  // the clock restarts on waking) never adds up to a hand-over.
  g.slow = fps < 24 && age > 4 ? (g.slow as number) + 1 : 0;
  if (g.slow < 4) return null;
  g.slow = 'done';
  return 'stills';
}
