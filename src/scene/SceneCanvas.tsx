'use client';

import { Canvas } from '@react-three/fiber';
import { usePathname } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { NeutralToneMapping } from 'three';
import { gpuModest, type Quality } from '@/lib/quality';
import type { EngravingFacts } from './engraving';
import Experience from './Experience';
import { LAST_STEP, modestStart, pixelRatio } from './governor';

/** window.devicePixelRatio, re-read when the window moves to a screen with another density (or is zoomed). */
function useDeviceRatio() {
  const [ratio, setRatio] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const mq = window.matchMedia(`(resolution: ${ratio}dppx)`);
    const onChange = () => setRatio(window.devicePixelRatio || 1);
    mq.addEventListener('change', onChange);
    // A move between screens can arrive as a resize alone.
    window.addEventListener('resize', onChange);
    return () => {
      mq.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
  }, [ratio]);
  return ratio;
}

/**
 * The single persistent WebGL canvas. Fixed, full viewport, behind content,
 * decorative only (aria-hidden, no pointer events; pointer input comes from
 * scrollState.pointer).
 *
 * Never import this file statically. It is loaded by SceneLoader via
 * next/dynamic (ssr: false) after first paint, so three.js stays out of the
 * initial bundle.
 *
 * It is also the one owner of the canvas' pixel ratio. <Canvas> applies its `dpr`
 * prop again on every render and resize (a phone's address bar included), so a
 * ratio set anywhere else is undone by the next one: the prop is always the
 * number for the current step, and Experience only asks for the next step.
 */
export default function SceneCanvas({
  quality,
  engraving,
}: {
  quality: Exclude<Quality, 'static'>;
  /** Optional facts engraved on the microphone barrel; defaults to src/scene/engraving.ts. */
  engraving?: Partial<EngravingFacts>;
}) {
  const pathname = usePathname();
  const device = useDeviceRatio();
  const [modest] = useState(gpuModest);
  const [taken, setTaken] = useState(0);
  // A small window that had to step down stays on the low tier when it is widened.
  const [held, setHeld] = useState(false);
  const tier = held ? 'low' : quality;
  // A modest GPU's first steps depend on the tier and the screen, so they are worked out, not stored:
  // a narrow window that is widened, or moved to a dense screen, still starts where that GPU should.
  const step = Math.max(taken, modest ? modestStart(tier, device) : 0);
  const onStepDown = useCallback(() => {
    setTaken(Math.min(step + 1, LAST_STEP));
    if (quality === 'low') setHeld(true);
  }, [quality, step]);
  return (
    <div className="scene-canvas" aria-hidden="true">
      <Canvas
        dpr={pixelRatio(tier, step, device)}
        gl={{
          // High renders through its own multisampled target, so the default framebuffer needs no MSAA.
          antialias: quality !== 'high',
          alpha: false,
          powerPreference: 'high-performance',
          stencil: false,
        }}
        camera={{ position: [2, 1.5, 1.6], fov: 30, near: 0.01, far: 90 }}
        onCreated={({ gl }) => {
          gl.toneMapping = NeutralToneMapping;
          gl.toneMappingExposure = 0;
        }}
        style={{ pointerEvents: 'none' }}
      >
        <color attach="background" args={['#000000']} />
        <Suspense fallback={null}>
          <Experience quality={tier} step={step} onStepDown={onStepDown} pathname={pathname} engraving={engraving} />
        </Suspense>
      </Canvas>
    </div>
  );
}
