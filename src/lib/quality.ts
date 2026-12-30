'use client';

import { useSyncExternalStore } from 'react';
import { NO_WEBGL_KEY, REDUCE_MOTION_CLASS, REDUCE_MOTION_KEY, SCENE_LIKELY_CLASS } from './motion-pref';

/**
 * Rendering quality tier.
 *
 * - `static`: no WebGL canvas, no smooth scroll, no scroll-driven animation.
 *   Chosen for prefers-reduced-motion, Save-Data, a 2G-class connection, or no
 *   WebGL support. This is also what the server renders, so the HTML is always
 *   the static look.
 * - `low`: canvas with reduced DPR and cheaper effects. Phones and tablets
 *   (touch-only pointer), small viewports, clearly weak hardware (≤ 2 cores or
 *   ≤ 2 GB, or 4 cores *and* 4 GB together), or a known weak GPU.
 * - `high`: everything on. A 4-core laptop with a real GPU and a mouse is high;
 *   with an ordinary built-in one it starts at a lower resolution (gpuModest).
 *
 * Separately, `sceneEnabled()` is false when WebGL only runs on a software
 * rasterizer (SwiftShader, llvmpipe, Microsoft Basic Render Driver, or the
 * browser reports a major performance caveat). Such a device keeps smooth
 * scroll and motion (`low`), but the 3D scene is never downloaded: rendering
 * it on the CPU would block the main thread for hundreds of ms per frame.
 * SceneGate checks it before loading anything from src/scene.
 *
 * The WebGL probe itself is deferred to the first idle callback after
 * hydration (see scheduleProbe): until then the tier assumes a working GPU and
 * `sceneEnabled()` is false; the probe can then lower the tier. A browser found
 * without WebGL is remembered (localStorage), so its later visits start `static`.
 *
 * QA override: `?quality=high|low|static` on the first URL of a visit forces
 * the tier (and forces the scene on for high/low, even on software WebGL).
 *
 * Visitor override: the "Reduce motion" switch in the footer (MotionToggle)
 * stores `fp:reduce-motion` = '1' in localStorage. While it is set the tier is
 * `static` whatever else applies (it wins over the QA override too), exactly
 * as for prefers-reduced-motion: no canvas, no smooth scroll, no reveals, and
 * the stills as per-section plates. The inline boot script in SiteShell reads
 * the same key before first paint and sets `html.reduce-motion` instead of
 * `html.motion`; CSS that follows the media query also follows that class.
 * Change it with `setReduceMotion()`, read it with `useReduceMotion()`.
 *
 * Read it in components with `useQuality()`. Outside React use `getQuality()`
 * and `subscribeQuality()`. Everything here is SSR safe: the server always
 * sees `static` and no scene.
 */
export type Quality = 'high' | 'low' | 'static';

type NavigatorExtras = Navigator & {
  deviceMemory?: number;
  connection?: {
    saveData?: boolean;
    effectiveType?: string;
    addEventListener?: (t: string, cb: () => void) => void;
  };
};

type GpuInfo = { webgl: boolean; software: boolean; weak: boolean; modest: boolean; renderer: string };

let cached: Quality | null = null;
let cachedScene = false;
let gpu: GpuInfo | null = null;
const ASSUMED_GPU: GpuInfo = { webgl: true, software: false, weak: false, modest: false, renderer: '' };
const NO_GPU: GpuInfo = { webgl: false, software: false, weak: false, modest: false, renderer: '' };

// The probe of an earlier visit found no WebGL: until this visit's probe has run, assume the
// same (the boot script in SiteShell reads the same note and leaves `html.motion` off).
let noWebglNote: boolean | undefined;
function readNoWebglNote(): boolean {
  if (noWebglNote !== undefined) return noWebglNote;
  noWebglNote = false;
  try {
    noWebglNote = window.localStorage.getItem(NO_WEBGL_KEY) === '1';
  } catch {
    /* storage blocked: the probe decides, a little later */
  }
  return noWebglNote;
}
function writeNoWebglNote(none: boolean) {
  if (none === readNoWebglNote()) return;
  noWebglNote = none;
  try {
    if (none) window.localStorage.setItem(NO_WEBGL_KEY, '1');
    else window.localStorage.removeItem(NO_WEBGL_KEY);
  } catch {
    /* storage blocked */
  }
}
let override: Quality | null | undefined;
const listeners = new Set<() => void>();

let userReduce: boolean | undefined;

function readUserReduce(): boolean {
  if (userReduce !== undefined) return userReduce;
  userReduce = false;
  try {
    userReduce = window.localStorage.getItem(REDUCE_MOTION_KEY) === '1';
  } catch {
    /* storage blocked: the switch still works for this page view */
  }
  return userReduce;
}

// Software rasterizers: WebGL "works" but every frame is drawn on the CPU.
const SOFTWARE_GPU = /swiftshader|llvmpipe|softpipe|software|basic render driver|mesa offscreen|lavapipe/i;
// GPUs that run the scene, but only at reduced DPR and effects. Intel: everything called "HD Graphics"
// (or with a four-digit number) before the 520 generation, and the small HD/UHD 500, 505, 510, 600,
// 605 and 610 of netbooks and Chromebooks.
const WEAK_GPU =
  /intel(?:\(r\))? hd graphics(?! p?(?:5(?:[2-9]\d|15)|6(?:[2-9]\d|15))\b)|uhd graphics 6(?:0\d|10)\b|gma \d|mali-(?:[2-4]\d\d|t\d+|g[357][12]\b)|adreno \(tm\) [2-5]\d\d|powervr|sgx|videocore|geforce (?:[2-9]\d\d|gt \d{3})m?\b|radeon (?:hd|r[579] m?\d)/i;
// The built-in GPU of most ordinary laptops since 2015 (Intel HD 520 to 630, UHD, Iris before Xe). It
// has the high tier's features but not its pixels: it keeps the full look and starts a step down
// in resolution (gpuModest, src/scene/governor.ts) instead of stuttering through the first seconds.
const MODEST_GPU = /intel.*(?:\bu?hd graphics|\biris(?!.*\bxe\b))/i;

/** How much a GPU can take, from its WebGL renderer string (exported for the tests). */
export function gpuClass(renderer: string): 'software' | 'weak' | 'modest' | 'fast' {
  if (SOFTWARE_GPU.test(renderer)) return 'software';
  if (WEAK_GPU.test(renderer)) return 'weak';
  return MODEST_GPU.test(renderer) ? 'modest' : 'fast';
}

function readOverride(): Quality | null {
  if (override !== undefined) return override;
  override = null;
  try {
    const q = new URLSearchParams(window.location.search).get('quality');
    if (q === 'high' || q === 'low' || q === 'static') override = q;
  } catch {
    /* no URL access: no override */
  }
  return override;
}

/**
 * One short-lived WebGL context, created once per page load: is WebGL there,
 * is it a software rasterizer, and is the GPU on the weak list.
 */
function probeGpu(): GpuInfo {
  if (gpu) return gpu;
  gpu = { webgl: false, software: false, weak: false, modest: false, renderer: '' };
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const get = (type: 'webgl2' | 'webgl', opts?: WebGLContextAttributes) =>
      canvas.getContext(type, opts) as WebGLRenderingContext | null;
    // A context that refuses `failIfMajorPerformanceCaveat` but exists without it is software rendered.
    let gl = get('webgl2', { failIfMajorPerformanceCaveat: true }) ?? get('webgl', { failIfMajorPerformanceCaveat: true });
    let caveat = false;
    if (!gl) {
      // getContext returns null for every later call on a canvas that already has one: use a fresh canvas.
      const c2 = document.createElement('canvas');
      c2.width = c2.height = 1;
      gl =
        (c2.getContext('webgl2') as WebGLRenderingContext | null) ??
        (c2.getContext('webgl') as WebGLRenderingContext | null);
      caveat = Boolean(gl);
    }
    if (gl) {
      // Firefox reports the real (sanitized) renderer here and warns about the debug extension;
      // Chromium and WebKit say "WebKit WebGL" and need the extension.
      let renderer = String(gl.getParameter(gl.RENDERER) ?? '');
      if (/^webkit webgl$/i.test(renderer)) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? renderer);
      }
      const cls = gpuClass(renderer);
      gpu = { webgl: true, software: caveat || cls === 'software', weak: cls === 'weak', modest: cls === 'modest', renderer };
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    /* treat as no WebGL */
  }
  writeNoWebglNote(!gpu.webgl);
  return gpu;
}

function compute(): Quality {
  if (typeof window === 'undefined') return 'static';
  if (readUserReduce()) return 'static';
  const forced = readOverride();
  if (forced) return forced;

  const nav = navigator as NavigatorExtras;
  const mq = (q: string) => window.matchMedia(q).matches;

  if (mq('(prefers-reduced-motion: reduce)')) return 'static';
  const conn = nav.connection;
  if (conn?.saveData) return 'static';
  if (conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g') return 'static';
  // Until the idle-time probe has run, assume a working hardware GPU (see scheduleProbe).
  // (Or, if an earlier visit found no WebGL at all, assume that still holds.)
  const g = gpu ?? (readNoWebglNote() ? NO_GPU : ASSUMED_GPU);
  if (!g.webgl) return 'static';

  // Touch-first device (phone, tablet): no fine pointer anywhere.
  const touchOnly = mq('(pointer: coarse)') && !mq('(any-pointer: fine)');
  const small = Math.min(window.innerWidth, window.innerHeight) < 600 || window.innerWidth < 768;
  // deviceMemory is Chromium-only and capped at 8; hardwareConcurrency is capped/rounded by some browsers
  // (Safari reports at most 8, sometimes 4). Treat a single "4" as normal, only both together as weak.
  const mem = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined;
  const cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : undefined;
  const veryWeak = (mem !== undefined && mem <= 2) || (cores !== undefined && cores <= 2);
  const modest = mem !== undefined && mem <= 4 && cores !== undefined && cores <= 4;

  if (touchOnly || small || veryWeak || modest || g.weak || g.software) return 'low';
  return 'high';
}

/** False when the 3D scene must not be downloaded at all (static tier or software-only WebGL). */
export function sceneEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  getQuality();
  return cachedScene;
}

function computeScene(q: Quality): boolean {
  if (q === 'static') return false;
  if (readOverride()) return true;
  // Unknown until the probe ran: the scene waits for load + idle anyway, so it simply waits for the probe too.
  return gpu !== null && !gpu.software;
}

/**
 * The WebGL probe costs one context creation (≈10 ms on a laptop, 30–40 ms on a
 * 4x-throttled phone profile). It runs at the first idle moment after hydration
 * instead of inside it; the tier is then recomputed (a weak or software GPU moves
 * high → low, no WebGL at all → static) before the scene is ever requested.
 */
let probeScheduled = false;
function scheduleProbe() {
  if (probeScheduled || typeof window === 'undefined') return;
  probeScheduled = true;
  if (readOverride()) {
    // Forced tier: still probe (diagnostics), but synchronously so the scene can start.
    probeGpu();
    return;
  }
  const run = () => {
    probeGpu();
    recompute();
  };
  if ('requestIdleCallback' in window) window.requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 300);
}

/** The renderer string the tier was based on (diagnostics only; '' before the first probe or on the server). */
export function gpuRenderer(): string {
  return gpu?.renderer ?? '';
}

/**
 * True for a built-in GPU that should start the high tier at a lower resolution. Never under a
 * forced `?quality=` or `?perf=off`: those show the scene exactly as asked (the stills script).
 */
export function gpuModest(): boolean {
  if (!gpu?.modest || readOverride()) return false;
  return !/[?&]perf=off\b/.test(window.location.search);
}

function recompute() {
  const next = compute();
  const scene = computeScene(next);
  if (next !== cached || scene !== cachedScene) {
    cached = next;
    cachedScene = scene;
    listeners.forEach((l) => l());
  }
  syncSceneLikely();
}

/**
 * `html.scene-likely` is the boot script's guess, made before first paint, that
 * the live scene will run (motion on, home page; SiteShell). The still frames stay
 * hidden while it is set, so a visitor who gets the scene never sees the soft
 * hero still first. Cleared here as soon as the scene is known not to run (static
 * tier, no WebGL or a software rasterizer): the stills then fade in.
 */
export { SCENE_LIKELY_CLASS };
function syncSceneLikely() {
  if (typeof document === 'undefined') return;
  const decided = cached === 'static' || gpu !== null || readOverride() !== null;
  if (decided && !cachedScene) document.documentElement.classList.remove(SCENE_LIKELY_CLASS);
}

/**
 * Runs the WebGL probe now instead of at the first idle moment (SceneGate calls it
 * right after the first paint when the scene is likely), so the scene, or the
 * still frames, are decided as early as is safe.
 */
export function probeNow() {
  if (typeof window === 'undefined' || gpu) return;
  getQuality();
  probeGpu();
  recompute();
}

let watching = false;
function watch() {
  if (watching || typeof window === 'undefined') return;
  watching = true;
  scheduleProbe();
  for (const q of ['(prefers-reduced-motion: reduce)', '(pointer: coarse)', '(any-pointer: fine)']) {
    window.matchMedia(q).addEventListener('change', recompute);
  }
  // The switch flipped in another tab of the site.
  window.addEventListener('storage', (e) => {
    if (e.key !== REDUCE_MOTION_KEY && e.key !== null) return;
    userReduce = undefined;
    applyUserReduce(readUserReduce());
  });
  let t: ReturnType<typeof setTimeout> | undefined;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(recompute, 250);
  });
  (navigator as NavigatorExtras).connection?.addEventListener?.('change', recompute);
}

export function getQuality(): Quality {
  if (typeof window === 'undefined') return 'static';
  if (cached === null) {
    scheduleProbe();
    cached = compute();
    cachedScene = computeScene(cached);
    syncSceneLikely();
  }
  return cached;
}

export function subscribeQuality(listener: () => void): () => void {
  watch();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function applyUserReduce(on: boolean) {
  userReduce = on;
  document.documentElement.classList.toggle(REDUCE_MOTION_CLASS, on);
  recompute();
  // The switch's own state changed even when the tier did not (e.g. already static).
  listeners.forEach((l) => l());
}

/**
 * Turns the visitor's "Reduce motion" override on or off, remembers it in
 * localStorage, and moves every consumer of the tier (motion engine, smooth
 * scroll, section motion, the scene gate) to or from `static` at once.
 */
export function setReduceMotion(on: boolean) {
  if (typeof window === 'undefined') return;
  try {
    if (on) window.localStorage.setItem(REDUCE_MOTION_KEY, '1');
    else window.localStorage.removeItem(REDUCE_MOTION_KEY);
  } catch {
    /* storage blocked: applies to this page view only */
  }
  applyUserReduce(on);
}

/** The visitor's override (not the media query). False on the server. */
export function getReduceMotion(): boolean {
  if (typeof window === 'undefined') return false;
  return readUserReduce();
}

const getServerReduce = () => false;

/** SSR safe: false on the server and during hydration, then the stored choice. */
export function useReduceMotion(): boolean {
  return useSyncExternalStore(subscribeQuality, getReduceMotion, getServerReduce);
}

const getServerQuality = (): Quality => 'static';

/** SSR safe: renders `static` on the server and during hydration, then upgrades. */
export function useQuality(): Quality {
  return useSyncExternalStore(subscribeQuality, getQuality, getServerQuality);
}

const getServerScene = () => false;

/** SSR safe: false on the server and during hydration; true once the scene may load on this device. */
export function useSceneEnabled(): boolean {
  return useSyncExternalStore(subscribeQuality, sceneEnabled, getServerScene);
}
