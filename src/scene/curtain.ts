import { BufferAttribute, BufferGeometry, type Vector3 } from 'three';

/**
 * The upstage curtain: heavy velvet hung on a curved track. It runs straight
 * across behind the stage centre, then bends round the +X side, which is the
 * side the camera turns to look at as it orbits from Speakers to Schedule and
 * up over Venue (choreography.ts). On a flat back wall those views ran off
 * along the cloth at a grazing angle; on the bend the camera always faces it.
 * The -X side stays flat: the camera itself passes there.
 *
 * `s` is the distance along the track (m), 0 where the bend starts, negative
 * towards -X.
 */
export const CURTAIN = { z: -4.6, bendX: 0.8, radius: 6.2, from: -11, to: 11, height: 7 };
/** How far the folds stand in front of (and behind) the track, metres. */
const FOLD_FRONT = 0.1;
const FOLD_BACK = 0.09;

/** The track at `s`: x, z and the horizontal normal towards the stage. */
function trackPoint(s: number): [number, number, number, number] {
  const { z, bendX, radius } = CURTAIN;
  if (s <= 0) return [bendX + s, z, 0, 1];
  const a = s / radius;
  return [bendX + Math.sin(a) * radius, z + (1 - Math.cos(a)) * radius, -Math.sin(a), Math.cos(a)];
}

/** Air (m) between a point on the stage and the curtain's track, seen from above. */
export function curtainAir(p: Vector3): number {
  const { z, bendX, radius } = CURTAIN;
  const back = p.z - z;
  if (p.x <= bendX) return back;
  return radius - (back < radius ? Math.hypot(p.x - bendX, back - radius) : p.x - bendX);
}
/** The deepest a fold reaches into the room from the track (clearance.ts). */
export const CURTAIN_FOLD = FOLD_FRONT;

/**
 * The cloth: one column of vertices per slice of a fold, `slices` slices to a
 * fold. Every fold has its own width, depth and lean, and wanders a little on
 * its way down, so no two match and none is ruler straight. Attributes:
 * `normal` the track's own normal, `aFold` = (slope of the fold's face across
 * it, how far forward the cloth stands 0..1, s). The material turns the slope
 * into the shading normal, so the light on a fold is smooth however few slices
 * it has.
 */
export function curtainGeometry(slices: number, rows: number): BufferGeometry {
  let seed = 2027;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const folds: { a: number; w: number; d: number; peak: number; p: number; q: number }[] = [];
  let a = CURTAIN.from;
  while (a < CURTAIN.to) {
    // Mostly generous folds with a narrow one tucked in now and then.
    const narrow = rnd() < 0.28;
    const w = narrow ? 0.17 + rnd() * 0.09 : 0.31 + rnd() * 0.25;
    folds.push({ a, w, d: narrow ? 0.45 + rnd() * 0.25 : 0.75 + rnd() * 0.25, peak: 0.34 + rnd() * 0.32, p: rnd() * 6.28, q: rnd() * 6.28 });
    a += w;
  }
  const cols = folds.length * (slices + 1);
  const count = cols * (rows + 1);
  const pos = new Float32Array(count * 3);
  const nor = new Float32Array(count * 3);
  const fold = new Float32Array(count * 3);
  const index: number[] = [];
  const depth = FOLD_FRONT + FOLD_BACK;
  // Where a crease sits at a height: neighbours share it, so the cloth stays closed.
  const crease = (k: number, y: number) => {
    const f = folds[Math.min(k, folds.length - 1)];
    const s = k < folds.length ? f.a : f.a + f.w;
    return s + (Math.sin(y * 0.55 + f.p) * 0.045 + Math.sin(y * 1.25 + f.q) * 0.012) * Math.min(1, (CURTAIN.height - y) / 2);
  };
  let i = 0;
  folds.forEach((f, k) => {
    for (let c = 0; c <= slices; c++) {
      const t = c / slices;
      // Two half parabolas meeting at the crest: a round front, a crease on either side.
      const u = t < f.peak ? (t - f.peak) / f.peak : (t - f.peak) / (1 - f.peak);
      const h = 1 - u * u;
      const dh = (-2 * u) / (t < f.peak ? f.peak : 1 - f.peak);
      for (let r = 0; r <= rows; r++) {
        // Rows close up towards the floor, where the hem is looked at from near by.
        const y = CURTAIN.height * Math.pow(r / rows, 1.5);
        const s0 = crease(k, y);
        const w = crease(k + 1, y) - s0;
        const s = s0 + w * t;
        // Gathered at the track, fuller towards the hem.
        const full = f.d * (1.08 - 0.3 * (y / CURTAIN.height));
        const [x, z, nx, nz] = trackPoint(s);
        const out = -FOLD_BACK + depth * full * h;
        pos.set([x + nx * out, y, z + nz * out], i * 3);
        nor.set([nx, 0, nz], i * 3);
        fold.set([(depth * full * dh) / w, full * h, s], i * 3);
        if (c < slices && r < rows) {
          const n = i + rows + 1;
          index.push(i, n, i + 1, n, n + 1, i + 1);
        }
        i++;
      }
    }
  });
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setAttribute('normal', new BufferAttribute(nor, 3));
  g.setAttribute('aFold', new BufferAttribute(fold, 3));
  g.setIndex(index);
  g.computeBoundingSphere();
  return g;
}
