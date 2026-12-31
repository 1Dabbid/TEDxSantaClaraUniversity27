import {
  AdditiveBlending,
  Color,
  Matrix4,
  BackSide,
  DoubleSide,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  ShaderMaterial,
  Vector3,
  type Texture,
  type WebGLProgramParametersWithUniforms,
} from 'three';
import {
  ENGRAVING_START_PHI,
  HOUSE_AZ,
  MIC,
  MIC_MATRIX_INV,
  PIVOT_WORLD,
  ROW_STARTS,
  RUG_RADIUS,
  SEATING,
  SEAT_ORDER,
  SPOT_HEIGHT,
  STAGE_EDGE_Z,
  STAND_BASE,
  VIEW_AZ,
  rowHeight,
} from './layout';
import { CURTAIN } from './curtain';
import { EMPTY_MASK } from './textures';

/** Tangent of the overhead spot's nominal half-angle (the beam just covers the rug). */
const SPOT_TAN = (RUG_RADIUS + 0.25) / SPOT_HEIGHT;

/* ------------------------------------------------------------------------- */
/* Shared per-frame uniforms                                                 */
/* ------------------------------------------------------------------------- */

/**
 * Uniform objects shared by every patched material, written once per frame by
 * the camera rig (Experience). Sharing the objects means one write updates all
 * programs.
 */
export const shared = {
  /** World position of the mic key light (glints are computed against it). */
  uKeyPos: { value: new Vector3(2, 2, 2) },
  /** Key colour x intensity, for procedural glints. */
  uKeyColor: { value: new Color(1, 1, 1) },
  /** World direction towards the rim light (camera-relative, set per shot). */
  uRimDir: { value: new Vector3(0, 1, 0) },
  /** Rim colour x intensity. */
  uRimColor: { value: new Color(0, 0, 0) },
  /** Overhead spot multiplier (pool, bounce, floor reflection). */
  uSpot: { value: 1 },
  /** Volumetric cone multiplier (floor reflection of the beam). */
  uCone: { value: 1 },
  uTime: { value: 0 },
  /**
   * House lights (houseLights.ts): seats lit so far (continuous, 0 .. the house's seat count), the
   * fraction of the house lit (the warm fill the lit seats give the room), and the gain on both
   * (holds the lit house up a little longer than the stage while the light goes down after Tickets).
   */
  uSeatLit: { value: 0 },
  uHouseFill: { value: 0 },
  uSeatGain: { value: 1 },
  /** Planar floor reflection (high tier): texture, world -> texture matrix, 0..1 strength. */
  uRefl: { value: EMPTY_MASK as Texture },
  uReflMat: { value: new Matrix4() },
  uReflOn: { value: 0 },
};

/* ------------------------------------------------------------------------- */
/* GLSL helpers                                                              */
/* ------------------------------------------------------------------------- */

export const GLSL_NOISE = /* glsl */ `
float hash11(float p) { p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float hash13(vec3 p3) { p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
float vnoise3(vec3 p) {
  vec3 i = floor(p); vec3 f = fract(p); vec3 u = f * f * (3.0 - 2.0 * f);
  float n000 = hash13(i), n100 = hash13(i + vec3(1,0,0)), n010 = hash13(i + vec3(0,1,0)), n110 = hash13(i + vec3(1,1,0));
  float n001 = hash13(i + vec3(0,0,1)), n101 = hash13(i + vec3(1,0,1)), n011 = hash13(i + vec3(0,1,1)), n111 = hash13(i + vec3(1,1,1));
  return mix(mix(mix(n000, n100, u.x), mix(n010, n110, u.x), u.y), mix(mix(n001, n101, u.x), mix(n011, n111, u.x), u.y), u.z);
}
`;

/** Fragment-only helpers. */
const GLSL_BUMP = /* glsl */ `
// Screen-space bump: perturb view-space normal by a height signal h.
vec3 bumpNormal(vec3 n, vec3 viewPos, float h, float scale) {
  vec3 sx = dFdx(viewPos); vec3 sy = dFdy(viewPos);
  vec3 r1 = cross(sy, n); vec3 r2 = cross(n, sx);
  float det = dot(sx, r1);
  vec3 grad = sign(det) * (dFdx(h) * scale * r1 + dFdy(h) * scale * r2);
  return normalize(abs(det) * n - grad);
}
`;

/** Lighting helpers for patched lit materials (need vWorld, vViewPosition). */
const GLSL_LIGHT = /* glsl */ `
uniform vec3 uKeyPos; uniform vec3 uKeyColor; uniform vec3 uRimDir; uniform vec3 uRimColor;
uniform float uSpot; uniform float uCone; uniform float uTime;
uniform float uSeatLit; uniform float uHouseFill; uniform float uSeatGain;
vec3 toWorld(vec3 nView) { return normalize((vec4(nView, 0.0) * viewMatrix).xyz); }
// Thin, hard rim: grazing normals that face the rim light. On a bevel narrower than a pixel it dims, or it draws a dotted line.
float rimTerm(vec3 nView, float width) {
  vec3 L = normalize((viewMatrix * vec4(uRimDir, 0.0)).xyz);
  float bend = length(fwidth(nView));
  float f = 1.0 - clamp(dot(nView, normalize(vViewPosition)), min(0.5 * bend, 0.3), 1.0);
  float thin = 1.0 - 0.75 * smoothstep(0.35, 1.0, bend);
  return smoothstep(1.0 - width, 1.0 - width * 0.25, f) * clamp(dot(nView, L) * 1.6, 0.0, 1.0) * thin;
}
// Very sharp highlight of the key light for a (perturbed) world normal.
float keyGlint(vec3 nW, float sharp) {
  vec3 L = normalize(uKeyPos - vWorld);
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 H = normalize(L + V + vec3(1e-5));
  return pow(max(dot(nW, H), 0.0), sharp) * step(0.0, dot(nW, L));
}
// Broad GGX lobe of the key light (roughness r) times N.L: the round specular hotspot of a glossy form.
float keyLobe(vec3 nW, float r) {
  vec3 L = normalize(uKeyPos - vWorld);
  vec3 V = normalize(cameraPosition - vWorld);
  vec3 H = normalize(L + V + vec3(1e-5));
  float a2 = r * r * r * r;
  float nh = max(dot(nW, H), 0.0);
  float d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (3.14159 * d * d) * max(dot(nW, L), 0.0);
}
// Hard rim of the overhead spot on a surface standing at the edge of its beam: grazing normals that
// face the lens, only inside the soft cone, scaled by the shot's beam level (dark in close-ups).
float spotRim(vec3 nView, float width) {
  vec3 toLens = vec3(0.0, ${SPOT_HEIGHT.toFixed(2)}, 0.0) - vWorld;
  // The cone widens downwards: a stand at the edge of the pool is in the light near the floor and
  // out of it higher up, so the rim is a bright lower section fading out up the tube.
  float inCone = 1.0 - smoothstep(${(SPOT_TAN * 0.95).toFixed(4)}, ${(SPOT_TAN * 1.25).toFixed(4)}, length(vWorld.xz) / max(toLens.y, 0.1));
  vec3 L = normalize((viewMatrix * vec4(normalize(toLens), 0.0)).xyz);
  float f = 1.0 - clamp(dot(nView, normalize(vViewPosition)), 0.0, 1.0);
  // Upright surfaces only (tube, clutch, mic body): flat tops seen at a grazing angle are not a rim.
  float upright = 1.0 - smoothstep(0.45, 0.8, abs(toWorld(nView).y));
  return smoothstep(1.0 - width, 1.0 - width * 0.2, f) * clamp(dot(nView, L) * 2.0, 0.0, 1.0) * upright * inCone * uSpot * min(uCone, 1.6);
}
const vec3 SPOT_WARM = vec3(1.0, 0.93, 0.84);
// Box-filtered pulse train (pulses of half-width w centred on x = k + 0.5) over a footprint fw:
// exact area coverage, so a weave fades to its average instead of shimmering.
float pulseI(float x, float w) { return floor(x) * 2.0 * w + clamp(fract(x) - 0.5 + w, 0.0, 2.0 * w); }
float pulseF(float x, float w, float fw) {
  fw = max(fw, 1e-3);
  return (pulseI(x + 0.5 * fw, w) - pulseI(x - 0.5 * fw, w)) / fw;
}
// Level-of-detail glitter: cells about 1.5 px wide, each a tiny randomly tilted mirror.
float glitter(vec2 sp, vec3 n, vec3 T, vec3 B, float density, float tilt, float sharp) {
  float px = max(length(fwidth(sp)), 1e-7);
  float lvl = ceil(log2(px * 1.6));
  float cs = exp2(lvl);
  vec2 gc = floor(sp / cs);
  float on = step(1.0 - density, hash12(gc + lvl * 17.0));
  vec2 j = vec2(hash12(gc + 3.1 + lvl), hash12(gc + 5.7 - lvl)) * 2.0 - 1.0;
  vec3 ng = normalize(n + (j.x * T + j.y * B) * tilt);
  return on * keyGlint(toWorld(ng), sharp);
}
`;


/**
 * The seat lamps (house lights, houseLights.ts). Each seat has its own small warm downlight hung
 * SEAT_LAMP.height above its tread, with two soft lobes: one straight over the arched top of the back
 * (SEAT_LAMP.crown, behind the seat's centre), which the back of the house sees as a warm arc along
 * every lit crown, and one a little forward over the cushion (SEAT_LAMP.back < 0: towards the stage),
 * which lights the cushion, the arm tops and the stage-facing front of the back, so a view from the
 * stage sees the lit seats themselves, not only their tops. The forward lobe leaves a soft warm spill
 * on the tread in front of the row (and a glow on the riser behind the row in front). A seat comes up
 * like a tungsten lamp on a dimmer: deep amber while it warms, warm white at full.
 */
export const SEAT_LAMP = { height: 1.5, back: -0.18, crown: 0.2 };
const GLSL_SEAT_LAMP = /* glsl */ `
vec3 seatLampTint(float lv) { return mix(vec3(1.0, 0.36, 0.1), vec3(1.0, 0.68, 0.4), lv); }
// Light of one seat lamp (at lampW) on a surface at p with world normal n: soft cone, inverse square,
// wrapped so the light falls over the top of a form onto both of its faces.
float seatLamp(vec3 lampW, vec3 p, vec3 n, float wrap) {
  vec3 Lv = lampW - p;
  float d2 = dot(Lv, Lv);
  vec3 L = Lv * inversesqrt(d2);
  float cone = pow(max(L.y, 0.0), 18.0);
  float nl = clamp((dot(n, L) + wrap) / (1.0 + wrap), 0.0, 1.0);
  return cone * nl / (d2 + 0.12);
}
`;

/**
 * Spill of the seat lamps on the house (house space; high tier only). Each row's lamps are taken
 * together as one soft line of light along the row, lit as far along it as its seats are (blended
 * from seat to seat), so the treads warm in soft strips rather than tiles; the two rows either side
 * of the point. Pixels away from the seating (the stage, the aisle floor in front) leave early.
 */
const SEAT_SPILL_RX = [SEATING.firstRadius + SEAT_LAMP.back - 1.2, SEATING.firstRadius + (SEATING.rows.length - 1) * SEATING.rowGap + 1.2];
const GLSL_SEAT_POOLS = /* glsl */ `
const int SEAT_ROWS = ${SEATING.rows.length};
const float ROW_N[SEAT_ROWS] = float[SEAT_ROWS](${SEATING.rows.map((n) => n.toFixed(1)).join(', ')});
const float ROW_START[SEAT_ROWS] = float[SEAT_ROWS](${ROW_STARTS.map((n) => n.toFixed(1)).join(', ')});
const float ROW_Y[SEAT_ROWS] = float[SEAT_ROWS](${SEATING.rows.map((_, k) => rowHeight(k).toFixed(4)).join(', ')});
const float SEAT_ORD[${SEAT_ORDER.length}] = float[${SEAT_ORDER.length}](${SEAT_ORDER.map((n) => n.toFixed(1)).join(', ')});
float seatLv(int k, float side, float q) {
  int i = int(ROW_START[k] + (side < 0.0 ? 0.0 : ROW_N[k] * 0.5) + q);
  return clamp(uSeatLit - SEAT_ORD[i], 0.0, 1.0);
}
vec3 rowSpill(int k, float ang, float side, float R, vec2 rN, vec3 p, vec3 n) {
  float Rk = ${SEATING.firstRadius.toFixed(3)} + float(k) * ${SEATING.rowGap.toFixed(3)};
  float half_ = ROW_N[k] * 0.5;
  // Continuous seat index from the aisle along this row.
  float u = (abs(ang) * Rk - ${(SEATING.aisle / 2).toFixed(4)}) / ${SEATING.pitch.toFixed(4)} - 0.5;
  float q0 = clamp(floor(u), 0.0, half_ - 1.0);
  float q1 = min(q0 + 1.0, half_ - 1.0);
  float lv = mix(seatLv(k, side, q0), seatLv(k, side, q1), smoothstep(0.0, 1.0, clamp(u - q0, 0.0, 1.0)));
  lv *= smoothstep(-1.1, -0.3, u) * (1.0 - smoothstep(half_ - 0.8, half_ + 0.2, u));
  if (lv <= 0.0) return vec3(0.0);
  float dr = Rk + ${SEAT_LAMP.back.toFixed(3)} - R;
  float dy = ROW_Y[k] + ${SEAT_LAMP.height.toFixed(3)} - p.y;
  float d2 = dr * dr + dy * dy;
  float ir = inversesqrt(d2);
  float Ly = dy * ir;
  float nl = clamp(n.y * Ly + dot(n.xz, rN) * dr * ir, 0.0, 1.0);
  return seatLampTint(lv) * (lv * sqrt(lv) * Ly * Ly * Ly * Ly * nl / (d2 + 0.7));
}
vec3 seatPools(vec3 p, vec3 n) {
  vec2 d = p.xz - vec2(${SEATING.centre.x.toFixed(4)}, ${SEATING.centre.z.toFixed(4)});
  float R = length(d);
  if (R < ${SEAT_SPILL_RX[0].toFixed(3)} || R > ${SEAT_SPILL_RX[1].toFixed(3)}) return vec3(0.0);
  vec2 rN = d / R;
  float ang = atan(d.x, d.y);
  float side = ang < 0.0 ? -1.0 : 1.0;
  float t = (R - ${(SEATING.firstRadius + SEAT_LAMP.back).toFixed(3)}) / ${SEATING.rowGap.toFixed(3)};
  int k0 = int(clamp(floor(t), 0.0, float(SEAT_ROWS - 1)));
  int k1 = min(k0 + 1, SEAT_ROWS - 1);
  vec3 sum = rowSpill(k0, ang, side, R, rN, p, n);
  if (k1 != k0) sum += rowSpill(k1, ang, side, R, rN, p, n);
  return sum;
}
`;

/**
 * Highlight roll-off for the microphone and its stand. A reflection many times brighter than white
 * still shows as white, but where it meets black the averaged edge pixels stay white too: a staircase,
 * whatever the multisampling. Rolled off just above white, an edge pixel half covered looks half lit.
 */
const GLSL_ROLL = /* glsl */ `
vec3 rollOff(vec3 c) {
  float m = max(c.r, max(c.g, c.b));
  if (m <= 0.8) return c;
  return c * ((0.8 + 1.1 * (1.0 - exp((0.8 - m) / 1.1))) / m);
}
`;

type Patch = {
  uniforms: Record<string, { value: unknown }>;
  vertexHead?: string;
  vertexBody?: string;
  fragmentHead?: string;
  /** Runs just before alpha test (may edit diffuseColor.a). */
  alphaBody?: string;
  /** Runs after normal_fragment_maps: may edit diffuseColor, roughnessFactor, metalnessFactor, normal, totalEmissiveRadiance, ccMul. */
  fragmentBody: string;
  /**
   * Drop image-based lighting entirely. Needed because three replaces a
   * material's envMapIntensity with scene.environmentIntensity whenever the
   * scene environment is used, so a per-material 0 would be ignored.
   */
  noEnv?: boolean;
  /** Height (m) over which this surface's floor reflection fades out (1/e); defaults to REFL_FADE. */
  reflFade?: number;
  /** Last word on the lit colour (gl_FragColor), before the roll-off. */
  outBody?: string;
  /** Roll the brightest highlights off (GLSL_ROLL): metal that meets a black background needs it for smooth edges. */
  roll?: boolean;
  /** Least roughness the lamps are seen with: they are softboxes, not points, so on polished metal their glint is a wide sheen. The studio reflections stay as sharp as the material. */
  lampSize?: number;
};

function patch(material: MeshStandardMaterial, key: string, p: Patch) {
  material.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    Object.assign(shader.uniforms, shared, p.uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vObj;\nvarying vec3 vWorld;\n${p.vertexHead ?? ''}`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\nvObj = position;\nvWorld = (modelMatrix * vec4(position, 1.0)).xyz;\n${p.vertexBody ?? ''}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\nvarying vec3 vObj;\nvarying vec3 vWorld;\n${GLSL_NOISE}\n${GLSL_BUMP}\n${GLSL_LIGHT}\n${p.roll ? GLSL_ROLL : ''}\n${p.fragmentHead ?? ''}`,
      )
      .replace(
        '#include <lights_fragment_begin>',
        p.lampSize ? `float ownRough = material.roughness; material.roughness = max(ownRough, ${p.lampSize.toFixed(2)});\n#include <lights_fragment_begin>\nmaterial.roughness = ownRough;\nreflectedLight.directSpecular *= lampMul;` : '#include <lights_fragment_begin>',
      )
      .replace('#include <opaque_fragment>', `#include <opaque_fragment>\n${p.outBody ?? ''}${p.roll ? '\ngl_FragColor.rgb = rollOff(gl_FragColor.rgb);' : ''}`)
      .replace('#include <alphatest_fragment>', `{\n${p.alphaBody ?? ''}\n}\n#include <alphatest_fragment>`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\nfloat ccMul = 1.0;\nfloat sheenMul = 1.0;\nfloat lampMul = 1.0;\n{\n${p.fragmentBody}\n}`)
      .replace('material.clearcoat = clearcoat;', 'material.clearcoat = clearcoat * ccMul;')
      // In the floor reflection (mirrored camera below the deck) every surface fades with its height
      // above the floor, like a reflection in a satin finish: contact is sharp and full, a metre up is gone.
      // Once faded out it is dropped from the mirrored pass, so it cannot black out what it stands
      // in front of (the stand's dark silhouette cut a thin line through the reflected beam).
      .replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>\nif (cameraPosition.y < 0.0) { float reflF = exp(-max(vWorld.y, 0.0) / ${(p.reflFade ?? REFL_FADE).toFixed(3)}); if (reflF < 0.02) discard; gl_FragColor.rgb *= reflF; }`,
      )
      .replace('material.sheenColor = sheenColor;', 'material.sheenColor = sheenColor * sheenMul;');
    if (p.noEnv) shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_maps>', '');
  };
  material.customProgramCacheKey = () => key;
  material.userData.patchUniforms = p.uniforms;
}

const lin = (hex: string) => new Color(hex);
/** Height (m) over which a surface's floor reflection fades out (1/e). */
const REFL_FADE = 0.3; // Color() converts sRGB hex to linear working space
/**
 * The microphone and its stand fade out of the floor reflection much sooner. The stand stands in
 * the middle of the rug, and cut pile does not mirror: what the deck beyond the rug would show is
 * the upper tube and the mic, 1.5 m from the foot, a pale stripe below the rug that reads as a drip
 * from the stand. With a short fade only what is near the floor reflects (the cable on the deck).
 */
const STAND_REFL_FADE = 0.08;

/* ------------------------------------------------------------------------- */
/* Microphone                                                                */
/* ------------------------------------------------------------------------- */

export type BodyUniforms = { uMask: { value: Texture }; uMaskTexel: { value: [number, number] } };

/**
 * Black anodised, turned barrel: circumferential tool marks (anisotropic
 * highlight running down the barrel), clear sealed coat, laser-etched band of
 * bare frosted aluminium with bright bevelled walls and glitter, micro
 * scratches that only resolve in macro, knurled grip.
 */
export function createBodyMaterial(cheap: boolean) {
  const uniforms = {
    uMask: { value: EMPTY_MASK as Texture },
    uMaskTexel: { value: [1 / 4096, 1 / 2048] as [number, number] },
    uBand: { value: [MIC.bandY[0], MIC.bandY[1]] },
    uKnurl: { value: [MIC.knurlY[0], MIC.knurlY[1], MIC.knurlR] },
    uKnurlN: { value: 72 },
    uDepth: { value: 9e-5 },
    uEtch: { value: lin('#b9bbbf') },
    /** 0..1: fades the engraving in once its mask has been built. */
    uMaskOn: { value: 0 },
    /** Turn of the sleeve (engraving, knurl, tool marks) about the mic axis, radians (look.turn). */
    uTurn: { value: 0 },
  };
  const params = { color: lin('#2b2c30'), metalness: 1, roughness: 0.3 };
  const m = cheap
    ? new MeshStandardMaterial(params)
    : new MeshPhysicalMaterial({
        ...params,
        anisotropy: 0.3,
        anisotropyRotation: Math.PI / 2,
        clearcoat: 0.4,
        clearcoatRoughness: 0.16,
      });
  patch(m, `mic-body-${cheap ? 1 : 0}`, {
    reflFade: STAND_REFL_FADE,
    roll: true,
    lampSize: 0.52,
    uniforms,
    vertexHead: 'varying vec3 vTanV; varying vec3 vBitV;',
    vertexBody: `
      vec3 tObj = normalize(vec3(position.z, 0.0, -position.x) + vec3(1e-7, 0.0, 0.0));
      vTanV = normalize(normalMatrix * tObj);
      vBitV = normalize(normalMatrix * cross(normal, tObj));`,
    fragmentHead: `
      varying vec3 vTanV; varying vec3 vBitV;
      uniform sampler2D uMask; uniform vec2 uMaskTexel; uniform vec2 uBand; uniform vec3 uKnurl;
      uniform float uKnurlN; uniform float uDepth; uniform vec3 uEtch; uniform float uMaskOn; uniform float uTurn;
      // How much of the pixel is etched metal, and the brightest that metal may get.
      float ink; float inkCap;`,
    fragmentBody: `
      float r = length(vObj.xz);
      float phi = atan(vObj.x, vObj.z) - uTurn;
      vec3 T = normalize(vTanV);
      vec3 B = normalize(vBitV);
      vec2 sp = vec2(phi * r, vObj.y);
      // The black coat takes little of the lamps' sheen; bare etched metal takes all of it.
      lampMul = 0.5;
      ink = 0.0; inkCap = 2.0;
      // Turned finish: fine circumferential tool marks.
      float fy = fwidth(vObj.y);
      float k1 = 1.0 - smoothstep(0.3, 1.0, fy * 16000.0);
      float k2 = 1.0 - smoothstep(0.1, 0.35, fy * 2600.0);
      float l1 = mix(0.5, hash11(floor(vObj.y * 16000.0)), k1);
      float l2 = mix(0.5, hash11(floor(vObj.y * 2600.0) + 17.0), k2);
      roughnessFactor = clamp(roughnessFactor * (0.83 + 0.3 * l1 + 0.06 * l2), 0.05, 1.0);
      diffuseColor.rgb *= 0.97 + 0.06 * l2;
      normal = normalize(normal + B * (l1 - 0.5) * 0.05 * k1);

      // Micro scratches: only where they resolve (macro), they catch the key.
      float ks = 1.0 - smoothstep(0.12, 0.35, fy * 3500.0);
      float scratch = 0.0;
      if (ks > 0.0) {
        vec2 sg = sp * 700.0;
        vec2 cell = floor(sg);
        vec2 f = fract(sg) - 0.5;
        float a = hash12(cell) * 3.14159;
        vec2 dir = vec2(cos(a), sin(a));
        float dl = abs(dot(f, vec2(-dir.y, dir.x)));
        float len = abs(dot(f, dir));
        float w = fwidth(sg.y) * 0.7 + 0.004;
        scratch = step(0.8, hash12(cell + 7.1)) * (1.0 - smoothstep(0.0, w, dl)) * (1.0 - smoothstep(0.25, 0.5, len)) * ks;
        vec3 nS = normalize(normal + (-dir.y * T + dir.x * B) * 0.6 * sign(hash12(cell + 2.0) - 0.5));
        totalEmissiveRadiance += uKeyColor * scratch * keyGlint(toWorld(nS), 40.0) * 0.06;
        roughnessFactor = mix(roughnessFactor, 0.1, scratch * 0.7);
      }

      // Handling marks: soft smudges in the sheen, only close up.
      float smudge = smoothstep(0.45, 0.8, vnoise(sp * vec2(260.0, 190.0)) * 0.6 + vnoise(sp * 900.0) * 0.4) * ks;
      roughnessFactor += smudge * 0.07;

      // Shade where parts meet: under the collar, either side of the clip, in the seams' grooves.
      float occ = 1.0 - 0.75 * exp(-max(${(MIC.taperY[1] + 0.0004).toFixed(4)} - vObj.y, 0.0) / 0.0011);
      float toClip = max(abs(vObj.y - ${MIC.clipY.toFixed(4)}) - 0.0075, 0.0);
      occ *= 1.0 - 0.8 * exp(-toClip / 0.0014);
      diffuseColor.rgb *= occ;

      float bv = (vObj.y - uBand.x) / (uBand.y - uBand.x);
      if (bv > 0.0 && bv < 1.0 && r > 0.005) {
        // u = 0 (where every row begins) at ENGRAVING_START_PHI, left of the camera axis.
        vec2 uv = vec2((phi - (${ENGRAVING_START_PHI.toFixed(4)})) * 0.15915494, bv);
        vec2 dx = dFdx(uv); vec2 dy = dFdy(uv);
        dx.x -= floor(dx.x + 0.5); dy.x -= floor(dy.x + 0.5);
        float mr = textureGrad(uMask, uv, dx, dy).r;
        float tpp = max(max(abs(dx.x), abs(dy.x)) / uMaskTexel.x, max(abs(dx.y), abs(dy.y)) / uMaskTexel.y);
        vec2 e = max(uMaskTexel * 1.0, max(abs(dx), abs(dy)));
        float mxp = textureGrad(uMask, uv + vec2(e.x, 0.0), dx, dy).r;
        float mxn = textureGrad(uMask, uv - vec2(e.x, 0.0), dx, dy).r;
        float myp = textureGrad(uMask, uv + vec2(0.0, e.y), dx, dy).r;
        float myn = textureGrad(uMask, uv - vec2(0.0, e.y), dx, dy).r;
        vec2 grad = vec2((mxp - mxn) / (2.0 * e.x * 6.2831853 * r), (myp - myn) / (2.0 * e.y * (uBand.y - uBand.x)));
        float resolved = 1.0 - smoothstep(0.8, 2.5, tpp);
        // Razor glyph edges where the texture is magnified; mip average otherwise, a little thinned: a
        // stroke that half covers its pixels must look half lit, or small letters swell and fill in.
        vec2 gu = vec2(mxp - mxn, myp - myn) / (2.0 * e);
        float fwm = abs(dot(gu, dx)) + abs(dot(gu, dy));
        float mSharp = smoothstep(0.5 - fwm * 0.7 - 0.02, 0.5 + fwm * 0.7 + 0.02, mr);
        float m = mix(pow(mr, 1.35), mSharp, resolved);
        // The bevel shows only where it is wider than a pixel or so: thinner, it breaks into teeth.
        float wide = 1.0 - smoothstep(0.25, 0.5, fwm);
        float wall = 4.0 * mr * (1.0 - mr) * resolved * uMaskOn * wide;
        // Round the side of the barrel letters shrink to slivers: they fade there rather than sparkle.
        float seen = uMaskOn * mix(smoothstep(0.1, 0.32, dot(normal, normalize(vViewPosition))), 1.0, resolved);
        m *= seen;
        grad *= seen;
        normal = normalize(normal + uDepth * (grad.x * T + grad.y * B) * mix(0.35, mix(0.2, 1.0, wide), resolved));
        // Etched floor: frosted bare aluminium. Walls: bright polished bevel.
        float kf = 1.0 - smoothstep(0.3, 1.0, fy * 60000.0);
        float frost = 0.8 + 0.4 * mix(0.5, hash12(floor(sp * 60000.0)), kf);
        vec3 etchCol = uEtch * frost * occ;
        diffuseColor.rgb = mix(diffuseColor.rgb, etchCol, m);
        diffuseColor.rgb = mix(diffuseColor.rgb, uEtch * 1.15, wall * 0.8);
        metalnessFactor = mix(metalnessFactor, 1.0, max(m, wall));
        roughnessFactor = mix(roughnessFactor, 0.36, m);
        roughnessFactor = mix(roughnessFactor, 0.1, wall);
        ccMul = 1.0 - max(m, wall) * 0.9;
        lampMul = mix(lampMul, mix(0.6, 1.0, resolved), max(m, wall));
        ink = m;
        inkCap = mix(0.8, 2.0, resolved);
        // Glitter of the frosted floor and wall facets as the key sweeps.
        float gl = glitter(sp, normal, T, B, 0.035, 0.42, 420.0) * ks;
        totalEmissiveRadiance += uKeyColor * gl * (m * 0.9 + wall) * 0.08;
        // Idle life at hero distance: a very faint, slow diagonal sheen travels up the engraving
        // every ~30 s (off in the macro shots and in wide shots).
        float camD = distance(cameraPosition, vWorld);
        float atHero = smoothstep(0.16, 0.3, camD) * (1.0 - smoothstep(0.9, 1.6, camD));
        float sw = fract(uTime * 0.033) * 1.6 - 0.3;
        float band = exp(-pow((bv + phi * 0.18 - sw) / 0.07, 2.0));
        totalEmissiveRadiance += uKeyColor * band * atHero * (m * 0.5 + wall) * 0.012;
      }

      if (vObj.y > uKnurl.x && vObj.y < uKnurl.y) {
        float P = 6.2831853 * uKnurl.z / uKnurlN;
        float s = phi * uKnurl.z;
        vec2 ab = vec2(s + vObj.y, s - vObj.y) / P;
        vec2 f = fract(ab) - 0.5;
        vec2 tri = 1.0 - 2.0 * abs(f);
        float h = min(tri.x, tri.y);
        vec2 dh = tri.x < tri.y ? vec2(-sign(f.x), -sign(f.x)) : vec2(-sign(f.y), sign(f.y));
        float flatTop = smoothstep(0.78, 0.86, h);
        dh *= (1.0 - flatTop) * 0.75;
        float fw = length(fwidth(vObj)) / P;
        float k = 1.0 - smoothstep(0.25, 0.8, fw);
        vec3 nk = normalize(normal - (dh.x * T + dh.y * B));
        normal = normalize(mix(normal, nk, k));
        diffuseColor.rgb *= mix(1.0, 0.45 + 0.75 * smoothstep(0.0, 0.35, h), k);
        roughnessFactor = mix(roughnessFactor + 0.1, roughnessFactor * (0.6 + 0.4 * flatTop), k);
        ccMul = 0.3;
        totalEmissiveRadiance += uKeyColor * k * flatTop * keyGlint(toWorld(normal), 220.0) * 0.08;
        roughnessFactor += 0.12 * (1.0 - k);
      }
      totalEmissiveRadiance += uRimColor * rimTerm(normal, 0.45) * 0.3 * occ;
      totalEmissiveRadiance += SPOT_WARM * spotRim(normal, 0.3) * 1.6;`,
    // Small letters stay under white, so the paper-thin gaps inside them stay open.
    outBody: `
      float inkL = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b)) / max(ink, 0.05);
      gl_FragColor.rgb *= mix(1.0, min(1.0, inkCap / max(inkL, 1e-3)), sqrt(ink));
      ${cheap ? '' : '// Tells the composite (Post.tsx) to leave the small print alone: it is filtered here already.\n      gl_FragColor.a = clamp((inkCap - 0.8) / 1.2, 0.0, 1.0);'}`,
  });
  return { material: m, uniforms };
}

/**
 * The grille's weave (metres unless noted): a plain weave of round steel wire pressed into two half
 * balls that meet under the middle band. `crimp` is how far a wire rides over and under its middle layer.
 */
export const WEAVE = { pitch: 0.00158, wire: 0.00026, crimp: 0.00023, foam: 0.0011 };
/** Radius of the weave's middle layer: the crests of the wires reach MIC.grilleR. */
const WEAVE_R = MIC.grilleR - WEAVE.crimp - WEAVE.wire;

/**
 * Woven steel grille over black foam. The ball itself is a plain sphere; each pixel follows its own
 * line of sight into the weave and finds the two wires it can meet, as real round wires at their own
 * height, so they pass over and under each other, slide against the foam behind them as the camera
 * moves, close up towards the edge of the ball and leave a fine bumpy outline. How much of a pixel a
 * wire covers is worked out as an area, never sampled: when the wires get smaller than a pixel the
 * weave fades to the grey of its average instead of shimmering or drawing rings.
 */
export function createGrilleMaterial(cheap: boolean) {
  const uniforms = {
    uGC: { value: MIC.grilleC },
    uMicInv: { value: MIC_MATRIX_INV },
    uFoam: { value: lin('#101012') },
  };
  const n = (v: number) => v.toFixed(6);
  const m = new MeshStandardMaterial({ color: lin('#a9acb1'), metalness: 1, roughness: 0.26 });
  m.transparent = true; // only the outline's edge pixels are part covered
  patch(m, `mic-grille-${cheap ? 1 : 0}`, {
    reflFade: STAND_REFL_FADE,
    roll: true,
    uniforms,
    vertexHead: 'uniform mat4 uMicInv; varying vec3 vEye;',
    vertexBody: 'vEye = (uMicInv * vec4(cameraPosition, 1.0)).xyz;',
    fragmentHead: `
      uniform float uGC; uniform vec3 uFoam; uniform mat4 uMicInv; uniform highp mat3 normalMatrix; varying vec3 vEye;
      const float W_R = ${n(WEAVE_R)}; const float W_P = ${n(WEAVE.pitch)};
      const float W_W = ${n(WEAVE.wire / WEAVE.pitch)}; const float W_A = ${n(WEAVE.crimp / WEAVE.pitch)};
      const float W_Z = ${n(WEAVE.foam / WEAVE.pitch)}; const float W_S = ${n(MIC.grilleSquash)};
      // Height of a wire along its run x in row k (the two families are half a wave apart: over, under).
      float crimp(float x, float k) { return W_A * cos(3.14159265 * (x - 0.5 + k)); }
      // Covered part of a pixel for wires of half-width w (in rows) seen over a footprint f.
      float cover(float y, float w, float f) { return pulseF(y, min(w, 0.5), f); }`,
    fragmentBody: `
      // The line of sight, in the ball's own space (unsquashed to a true sphere).
      vec3 q = vObj - vec3(0.0, uGC, 0.0); q.y /= W_S;
      vec3 eye = vEye - vec3(0.0, uGC, 0.0); eye.y /= W_S;
      vec3 rd = normalize(q - eye);
      // Pixel size (m) at the ball.
      float px = max(length(dFdx(vViewPosition.xy / vViewPosition.z)), length(dFdy(vViewPosition.xy / vViewPosition.z))) * vViewPosition.z;
      vec3 pc = q - rd * dot(q, rd);
      float b2 = max(dot(pc, pc), 1e-10);
      vec3 d = normalize(pc - rd * sqrt(max(W_R * W_R - b2, 1e-10)));
      float cs = max(-dot(rd, d), 0.0);
      float csw = max(cs, 0.16);
      // Weave coordinates: each half ball is one sheet, laid out from its own pole (no pinching at the neck).
      float hy = d.y < 0.0 ? -1.0 : 1.0;
      float ay = 1.0 + abs(d.y);
      float k = sqrt(2.0 / ay);
      float dk = -0.5 * k / ay * hy;
      vec2 g = d.xz * k * W_R / W_P;
      vec3 Gx = vec3(k, d.x * dk, 0.0); Gx -= d * dot(d, Gx);
      vec3 Gy = vec3(0.0, d.z * dk, k); Gy -= d * dot(d, Gy);
      vec3 vT = -rd - d * cs;
      // Slide across the weave per unit of height, towards the eye.
      vec2 vt = vec2(dot(Gx, vT), dot(Gy, vT)) / csw;
      float gx2 = dot(Gx, Gx); float gy2 = dot(Gy, Gy);
      vec2 S = sqrt(vec2(gx2, gy2) + vt * vt);
      float f = px / W_P;
      // How well the weave resolves, 1 = clear, 0 = finer than a pixel: ca for the pattern of wires and
      // holes (their spacing, foreshortened towards the edge of the ball), aa for the round shading on
      // each wire (its thickness too, so it goes first).
      float fs = f * max(S.x, S.y);
      float ca = 1.0 - smoothstep(0.32, 0.62, fs);
      float aa = (1.0 - smoothstep(0.36, 1.0, f / (2.0 * W_W))) * (1.0 - smoothstep(0.3, 0.8, fs));

      // Wires running along g.x (A) and along g.y (B), met at their own height.
      float hA = crimp(g.x, floor(g.y));
      vec2 pA = g + vt * hA;
      float kA = floor(pA.y);
      hA = crimp(pA.x, kA); pA = g + vt * hA;
      float hB = -crimp(g.y, floor(g.x));
      vec2 pB = g + vt * hB;
      float kB = floor(pB.x);
      hB = -crimp(pB.y, kB); pB = g + vt * hB;
      float eA = clamp((pA.y - kA - 0.5) / (S.y * W_W), -0.98, 0.98);
      float eB = clamp((pB.x - kB - 0.5) / (S.x * W_W), -0.98, 0.98);
      float cA = mix(min(2.0 * S.y * W_W, 1.0), cover(pA.y, S.y * W_W, S.y * f * 1.3), ca);
      float cB = mix(min(2.0 * S.x * W_W, 1.0), cover(pB.x, S.x * W_W, S.x * f * 1.3), ca);
      // Round wires: the normal where the line of sight meets each one.
      vec3 V = -rd;
      vec3 aA = normalize(cross(Gy, d)); aA *= sign(dot(aA, Gx));
      vec3 aB = normalize(cross(Gx, d)); aB *= sign(dot(aB, Gy));
      aA = normalize(aA - d * W_A * 3.14159 * sin(3.14159265 * (pA.x - 0.5 + kA)) * sqrt(gx2));
      aB = normalize(aB + d * W_A * 3.14159 * sin(3.14159265 * (pB.y - 0.5 + kB)) * sqrt(gy2));
      vec3 vA = normalize(V - aA * dot(V, aA) + d * 1e-4); vec3 sA = cross(aA, vA); sA *= sign(dot(sA, Gy));
      vec3 vB = normalize(V - aB * dot(V, aB) + d * 1e-4); vec3 sB = cross(aB, vB); sB *= sign(dot(sB, Gx));
      vec3 nA = sA * eA + vA * sqrt(1.0 - eA * eA);
      vec3 nB = sB * eB + vB * sqrt(1.0 - eB * eB);
      float zA = hA + W_W * dot(nA, d); float zB = hB + W_W * dot(nB, d);
      float over = mix(0.5, smoothstep(-0.02, 0.02, zA - zB), aa);
      float tA = cA * (1.0 - cB * (1.0 - over));
      float tB = cB * (1.0 - cA * over);
      float mask = clamp(tA + tB, 0.0, 1.0);

      // Wires darken where they dive under a crossing and down their sides towards the foam.
      float dA = smoothstep(-W_A * 1.1, W_A * 0.7, hA) * smoothstep(-0.1, 0.85, dot(nA, d));
      float dB = smoothstep(-W_A * 1.1, W_A * 0.7, hB) * smoothstep(-0.1, 0.85, dot(nB, d));
      float ao = mix(0.16 + 0.18 * cs, 0.12 + 0.88 * (tA * dA + tB * dB) / max(tA + tB, 1e-3), aa);
      // The ball sits in its collar and under its band: both ends fall into shade.
      float seat = smoothstep(0.0, 0.0035, vObj.y - 0.1125) * smoothstep(0.0, 0.0016, abs(q.y) - 0.0022);
      ao *= mix(0.25, 1.0, seat);

      // Foam a little below the wires, seen through them, with the shadow of the weave across it (one flat dark tone on phones).
      ${cheap ? 'vec3 foam = uFoam * 0.45 * seat;' : `      vec3 Lk = normalize((uMicInv * vec4(uKeyPos, 1.0)).xyz - vObj);
      float lc = max(dot(Lk, d), 0.0);
      vec3 lT = (Lk - d * lc) / max(lc, 0.3);
      vec2 gf = g - vt * W_Z + vec2(dot(Gx, lT), dot(Gy, lT)) * W_Z;
      float fw = 0.35 + f;
      float shade = (1.0 - cover(gf.y, W_W * 1.1, fw) * 0.9) * (1.0 - cover(gf.x, W_W * 1.1, fw) * 0.9);
      vec3 foam = uFoam * shade * seat * (0.7 + 0.6 * vnoise((g - vt * W_Z) * 5.0) * aa);`}

      // Unresolved, the wires seen at the edge of the ball still show the eye their fronts: without this
      // lean the outline shines like glass.
      vec3 nO = normalize(mix(normalize(d + V * 0.9 * (1.0 - cs)), normalize(nA * tA + nB * tB + d * 1e-3), aa * step(1e-3, tA + tB)));
      vec3 N = normalize(normalMatrix * d);
      vec3 nW = normalize(normalMatrix * nO);
      diffuseColor.rgb = mix(foam, diffuseColor.rgb * ao, mask);
      metalnessFactor = mask;
      // The spread of a round wire's normals inside one pixel becomes roughness: no fireflies.
      float spread = f * min(max(S.x, S.y), 3.0) / W_W;
      float r2 = roughnessFactor * roughnessFactor;
      float rough = sqrt(min(sqrt(r2 * r2 + min(0.3, 0.05 * spread * spread)), 1.0));
      roughnessFactor = mix(0.95, mix(0.62, rough, aa), mask);
      normal = normalize(mix(N, nW, mask));

      // The bumpy outline: the crest of the wires where the line of sight passes closest to the ball.
      vec3 dc = pc / sqrt(b2);
      vec2 gc = dc.xz * sqrt(2.0 / (1.0 + abs(dc.y))) * W_R / W_P;
      vec2 fc = (fract(gc) - 0.5) / W_W;
      vec2 up2 = sqrt(max(1.0 - fc * fc, 0.0)) * W_W;
      float crest = max(crimp(gc.x, floor(gc.y)) + up2.y, -crimp(gc.y, floor(gc.x)) + up2.x);
      float edge = W_R + W_P * mix(W_A * 0.4, mix(W_A * 0.5, crest, 0.75), aa);
      diffuseColor.a = clamp((edge - sqrt(b2)) / px + 0.5, 0.0, 1.0);
      // Outside the outline the shell is empty: it must not hide the dust behind it.
      if (diffuseColor.a < 0.004) discard;

      // The key's soft hotspot across the ball as a whole, so it reads as round.
      totalEmissiveRadiance += uKeyColor * keyLobe(toWorld(N), 0.5) * mask * ao * mix(0.09, 0.035, aa);
      totalEmissiveRadiance += uRimColor * rimTerm(N, 0.3) * mask * (0.25 + 0.75 * ao) * mix(0.55, 0.4 + 0.6 * clamp(dot(nW, N), 0.0, 1.0), aa) * 0.55;
      totalEmissiveRadiance += SPOT_WARM * spotRim(N, 0.35) * mix(0.4, 1.0, mask) * 2.0;`,
  });
  return { material: m, uniforms };
}

/** Satin nickel (band ring, thumb screw, threads): warm, softly brushed. */
export function createNickelMaterial(cheap: boolean) {
  const m = new MeshStandardMaterial({ color: lin('#b4b0a8'), metalness: 1, roughness: 0.15 });
  patch(m, `nickel-${cheap ? 1 : 0}`, {
    reflFade: STAND_REFL_FADE,
    roll: true,
    lampSize: 0.3,
    uniforms: {},
    fragmentBody: `
      float fy = fwidth(vObj.y);
      float k1 = 1.0 - smoothstep(0.3, 1.0, fy * 9000.0);
      float l1 = mix(0.5, hash11(floor(vObj.y * 9000.0)), k1);
      roughnessFactor = clamp(roughnessFactor * (0.8 + 0.4 * l1), 0.05, 1.0);
      totalEmissiveRadiance += uRimColor * rimTerm(normal, 0.3) * 0.6;
      totalEmissiveRadiance += SPOT_WARM * spotRim(normal, 0.4) * 2.5;`,
  });
  return m;
}

/** Polished chrome (upper stand tube). */
export function createPolishedMaterial() {
  const m = new MeshStandardMaterial({ color: lin('#d4d6da'), metalness: 1, roughness: 0.1, envMapIntensity: 1.3 });
  patch(m, 'chrome', {
    reflFade: STAND_REFL_FADE,
    roll: true,
    uniforms: {},
    fragmentHead: `
      // A tall strip light at azimuth az (from the camera axis of the hero), w wide each way, mirrored in
      // the upright tube: worked out here, not in the shared studio, where it would cross the engraving.
      float strip(vec2 h, float az, float w) {
        float a = az + ${VIEW_AZ.toFixed(4)};
        vec2 s = vec2(sin(a), cos(a));
        float x = atan(h.x * s.y - h.y * s.x, dot(h, s));
        float fw = w + fwidth(x);
        x /= fw; x *= x;
        return w / fw / (1.0 + x * x);
      }`,
    fragmentBody: `
      // Between its two strips chrome shows the dark of the room.
      diffuseColor.rgb *= 0.22;
      vec2 mir = normalize(reflect(vWorld - cameraPosition, toWorld(normal)).xz + 1e-6);
      #ifdef USE_ENVMAP
      totalEmissiveRadiance += envMapIntensity * (strip(mir, 1.15, 0.15) * vec3(3.6) + strip(mir, -0.85, 0.07) * vec3(0.7, 0.8, 1.0));
      #endif
      totalEmissiveRadiance += uRimColor * rimTerm(normal, 0.3) * 0.6;
      totalEmissiveRadiance += SPOT_WARM * spotRim(normal, 0.7) * 10.0;`,
  });
  return m;
}

/** Red light bounced off the rug, for things near the rug edge. */
const GLSL_BOUNCE = /* glsl */ `
  vec3 bounceRed(vec3 nW) {
    float rr = length(vWorld.xz);
    vec3 toRug = normalize(vec3(-vWorld.x, -max(vWorld.y, 0.05) * 1.5, -vWorld.z));
    float face = clamp(dot(nW, toRug) * 0.7 + 0.3, 0.0, 1.0);
    float near = exp(-max(rr - ${RUG_RADIUS.toFixed(2)}, 0.0) / 0.45) * exp(-vWorld.y / 0.55);
    return vec3(0.9, 0.02, 0.05) * face * near * uSpot * 0.16;
  }`;

/**
 * Satin black powder-coated cast metal for the stand and clip. Near the clip
 * the key is allowed past its narrow cone as a soft fill, so the clip, yoke
 * and thumb screw read as machined parts (bevel glints, a broad sheen and a
 * clean rim) rather than a dark silhouette.
 */
export function createHardwareMaterial() {
  const m = new MeshStandardMaterial({ color: lin('#2c2c30'), metalness: 0.9, roughness: 0.4 });
  patch(m, 'hardware', {
    reflFade: STAND_REFL_FADE,
    roll: true,
    uniforms: { uClip: { value: PIVOT_WORLD.clone() } },
    fragmentHead: GLSL_BOUNCE + 'uniform vec3 uClip;',
    fragmentBody: `
      float n = vnoise(vWorld.xy * 900.0 + vWorld.z * 700.0);
      roughnessFactor = clamp(roughnessFactor + (n - 0.5) * 0.12, 0.05, 1.0);
      vec3 nW = toWorld(normal);
      float toClip = distance(vWorld, uClip);
      float nearClip = exp(-toClip / 0.06);
      // The clip and plug are a lighter black than the stand.
      diffuseColor.rgb *= mix(0.34, 1.0, 1.0 - smoothstep(0.08, 0.2, toClip));
      vec3 Lk = normalize(uKeyPos - vWorld);
      float wrap = clamp(dot(nW, Lk) * 0.6 + 0.4, 0.0, 1.0);
      float ndv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
      float fres = 0.08 + 0.92 * pow(1.0 - ndv, 5.0);
      totalEmissiveRadiance += uKeyColor * nearClip * (keyLobe(nW, 0.38) * 0.02 * (0.3 + fres) + keyGlint(nW, 180.0) * 0.05 + wrap * 0.0035);
      totalEmissiveRadiance += bounceRed(nW);
      totalEmissiveRadiance += uRimColor * rimTerm(normal, mix(0.35, 0.5, nearClip)) * mix(0.6, 0.28, nearClip);
      // Thumb screw / clip: a thin key-coloured edge all round the silhouette, so the knurled
      // knob reads as a turned part instead of a dark blob against the black.
      totalEmissiveRadiance += uKeyColor * nearClip * smoothstep(0.55, 0.95, 1.0 - ndv) * 0.0045;
      totalEmissiveRadiance += SPOT_WARM * spotRim(normal, 0.45) * 4.0;`,
    // The base lies flat and mirrors every softbox above it: held down, or it turns into a pale disc.
    outBody: `
      if (vWorld.y < 0.075) gl_FragColor.rgb = mix(totalEmissiveRadiance, gl_FragColor.rgb, 0.2);`,
  });
  return m;
}

/** Black rubber mic cable. */
export function createCableMaterial() {
  const m = new MeshStandardMaterial({ color: lin('#0c0c0d'), metalness: 0, roughness: 0.45, envMapIntensity: 0.5 });
  patch(m, 'cable', {
    roll: true,
    uniforms: {},
    fragmentHead: GLSL_BOUNCE,
    fragmentBody: `
      totalEmissiveRadiance += bounceRed(toWorld(normal)) * 0.6;
      totalEmissiveRadiance += uRimColor * rimTerm(normal, 0.3) * 0.25;
      totalEmissiveRadiance += SPOT_WARM * spotRim(normal, 0.4) * 0.6;`,
  });
  return m;
}

/* ------------------------------------------------------------------------- */
/* Stage                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Dark polished stage floor: contact shadows, gaffer-tape spike marks, red
 * bounce from the rug, and (high tier) a blurred analytic reflection of the
 * light beam.
 */
export function createFloorMaterial(cheap: boolean) {
  const m = new MeshStandardMaterial({ color: lin('#080808'), metalness: 0, roughness: 0.45, envMapIntensity: 0 });
  patch(m, `floor-${cheap ? 1 : 0}`, {
    noEnv: true,
    uniforms: {
      uRugR: { value: RUG_RADIUS },
    },
    fragmentHead: `uniform float uRugR; uniform sampler2D uRefl; uniform mat4 uReflMat; uniform float uReflOn;
      float sdBox(vec2 p, vec2 b) { vec2 d = abs(p) - b; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0); }`,
    fragmentBody: `
      vec2 p = vWorld.xz;
      float rr = length(p);
      // Contact shadows: tight under the rug lip, broad around it (the stand stands on the rug).
      float ao = 1.0 - 0.8 * (1.0 - smoothstep(uRugR, uRugR + 0.05, rr)) - 0.15 * (1.0 - smoothstep(uRugR, uRugR + 0.4, rr));
      ao = max(ao, 0.0);
      diffuseColor.rgb *= ao;
      float broad = vnoise(p * 0.35) * 0.6 + vnoise(p * 1.3 + 4.0) * 0.4;
      float scuff = vnoise(p * vec2(9.0, 2.0) + 2.0) * vnoise(p * 24.0);
      roughnessFactor = clamp(0.5 + 0.14 * broad + 0.08 * scuff, 0.05, 1.0) + (1.0 - ao) * 0.3;
      diffuseColor.rgb *= 0.85 + 0.3 * broad;
      // Boards running up and down stage: a fine, slightly rougher seam every 14 cm (box-filtered,
      // gone once it is under a pixel wide), and a faint tone change from board to board.
      float bx = p.x / 0.142;
      float fwb = fwidth(bx) + 1e-5;
      float dSeam = abs(fract(bx + 0.5) - 0.5);
      float seam = (1.0 - smoothstep(0.012, 0.012 + fwb, dSeam)) * (1.0 - smoothstep(0.08, 0.3, fwb));
      float board = hash11(floor(bx) + 3.0);
      diffuseColor.rgb *= (0.94 + 0.12 * board) * (1.0 - 0.35 * seam);
      roughnessFactor = clamp(roughnessFactor + 0.04 * (board - 0.5) + 0.15 * seam, 0.05, 1.0);
      // Spike tape: a T downstage centre, two corner marks.
      vec2 q = p - vec2(0.0, uRugR + 0.32);
      float d = min(sdBox(q, vec2(0.12, 0.024)), sdBox(q - vec2(0.0, 0.085), vec2(0.024, 0.07)));
      vec2 q2 = p - vec2(-2.35, 0.9);
      d = min(d, min(sdBox(q2, vec2(0.13, 0.024)), sdBox(q2 - vec2(-0.106, 0.1), vec2(0.024, 0.1))));
      vec2 q3 = p - vec2(1.25, -2.1);
      d = min(d, min(sdBox(q3, vec2(0.13, 0.024)), sdBox(q3 - vec2(0.106, -0.1), vec2(0.024, 0.1))));
      float afw = fwidth(d) + 1e-5;
      float tape = 1.0 - smoothstep(-afw, afw, d);
      float wear = 0.8 + 0.3 * vnoise(p * 300.0);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.09, 0.09, 0.085) * wear, tape);
      roughnessFactor = mix(roughnessFactor, 0.75, tape);
      // Warm spill from the spot's soft outer field: a bright ring hugging the rug that dies into
      // the dark within a couple of metres (the room around the pool reads as black).
      float outside = smoothstep(uRugR - 0.02, uRugR + 0.02, rr);
      float dr = max(rr - uRugR, 0.0);
      float spill = exp(-dr / 0.75) * 0.8 + exp(-dr / 0.22) * 0.9;
      totalEmissiveRadiance += diffuseColor.rgb * vec3(1.0, 0.93, 0.85) * spill * outside * uSpot * 3.2;
      // Red bounce spilling off the rug onto the polished deck.
      totalEmissiveRadiance += vec3(0.8, 0.0, 0.021) * (exp(-dr / 0.3) * 0.075 + exp(-dr / 0.9) * 0.02) * outside * uSpot;
      // The lit curtain glows faintly on the boards at its foot (its track: curtain.ts), dark again right
      // under the hem, so the cloth stands on the deck instead of ending over a black gap.
      vec2 cq = vec2(p.x - ${CURTAIN.bendX.toFixed(2)}, ${(CURTAIN.z + CURTAIN.radius).toFixed(2)} - p.y);
      bool bent = cq.x > 0.0 && cq.y > 0.0;
      float cs = bent ? atan(cq.x, cq.y) * ${CURTAIN.radius.toFixed(2)} : cq.x;
      float air = max((bent || cq.x <= 0.0) ? ${CURTAIN.radius.toFixed(2)} - (bent ? length(cq) : cq.y) : ${CURTAIN.radius.toFixed(2)} - cq.x, 0.0);
      float foot = exp(-air / 0.85) * smoothstep(-0.05, 0.5, air) * exp(-pow((cs - 2.6) / 5.0, 2.0));
      totalEmissiveRadiance += vec3(1.0, 0.72, 0.64) * foot * (0.7 + 0.6 * board * broad) * (1.0 - 0.5 * seam) * uSpot * clamp(uCone * 4.0, 0.0, 1.0) * 0.028;
      // The house lights (houseLights.ts) spill warm onto the downstage deck as the room fills.
      if (uHouseFill > 0.0) {
        float hz = p.x * ${Math.sin(HOUSE_AZ).toFixed(4)} + p.y * ${Math.cos(HOUSE_AZ).toFixed(4)};
        totalEmissiveRadiance += vec3(1.0, 0.52, 0.26) * smoothstep(0.5, ${STAGE_EDGE_Z.toFixed(1)}, hz) * outside * uHouseFill * uSeatGain * 0.006;
      }
      // Scuffs: faint, continuous drag marks that break the reflection up (no thresholds, so no
      // islands or speckles for the bloom to find).
      float sc1 = vnoise(vec2(dot(p, vec2(0.8, 0.6)) * 3.0, dot(p, vec2(-0.6, 0.8)) * 40.0));
      float sc2 = vnoise(vec2(length(p - vec2(0.6, 1.9)) * 55.0, atan(p.y - 1.9, p.x - 0.6) * 2.0));
      float scuff2 = sc1 * sc1 * 0.14 + sc2 * 0.06 * exp(-rr * 0.4);
      roughnessFactor = clamp(roughnessFactor + scuff2 * 0.25, 0.05, 1.0);
      vec3 Vd = normalize(vWorld - cameraPosition);
      float fres = 0.04 + 0.96 * pow(1.0 - clamp(-Vd.y, 0.0, 1.0), 5.0);
      float gloss = 1.0 - smoothstep(0.42, 0.85, roughnessFactor);
      ${
        cheap
          ? `
      // Low tier: a painted reflection (no extra pass): the rug's red glow just beyond its near edge, a soft warm column under the beam.
      vec2 toCam = normalize(cameraPosition.xz - p);
      float nearSide = clamp(dot(p / max(rr, 1e-4), toCam) * 0.5 + 0.5, 0.0, 1.0);
      float redRefl = exp(-max(rr - uRugR, 0.0) / 0.5) * outside * nearSide;
      totalEmissiveRadiance += (vec3(0.83, 0.0, 0.022) * redRefl * 0.08 + vec3(1.0, 0.94, 0.86) * exp(-rr * rr / 6.0) * outside * uCone * 0.03) * fres * gloss * uSpot * 3.0;`
          : `
      // Planar reflection (rendered mirrored at half resolution): Fresnel-weighted, blurred by roughness
      // and stretched vertically like a real glossy floor, jittered by the scuffs.
      vec4 rc = uReflMat * vec4(vWorld, 1.0);
      vec2 ruv = rc.xy / max(rc.w, 1e-4);
      vec2 wob = (vec2(vnoise(p * 7.0), vnoise(p * 7.0 + 5.2)) - 0.5) * 0.006 * (0.6 + 2.0 * scuff2);
      // Everything the deck mirrors stands on the rug, so the reflection blurs and fades the further
      // the deck point is from the rug's edge (the reflected beam spreads into a broad glow, never a line).
      float lod = mix(0.6, 2.6, smoothstep(0.4, 0.9, roughnessFactor)) + min(2.4, dr * 1.6);
      vec2 sv = vec2(0.0, 0.012 * (1.0 + lod));
      vec2 sh = vec2(0.006 * (1.0 + lod), 0.0);
      vec3 refl = textureLod(uRefl, ruv + wob, lod).rgb * 0.3
                + textureLod(uRefl, ruv + wob + sv, lod + 0.6).rgb * 0.2 + textureLod(uRefl, ruv + wob - sv, lod + 0.6).rgb * 0.2
                + textureLod(uRefl, ruv + wob + sh, lod + 0.6).rgb * 0.1 + textureLod(uRefl, ruv + wob - sh, lod + 0.6).rgb * 0.1
                + textureLod(uRefl, ruv + wob + 2.5 * sv, lod + 1.2).rgb * 0.05 + textureLod(uRefl, ruv + wob - 2.5 * sv, lod + 1.2).rgb * 0.05;
      totalEmissiveRadiance += refl * fres * mix(0.35, 1.0, gloss) * uReflOn * 4.0 * mix(0.35, 1.0, exp(-dr / 1.6));`
      }`,
  });
  return m;
}

/** TEDx red (#EB0028) in linear working space: the hue the rug must keep at its lit centre. */
export const TEDX_RED = lin('#eb0028');

/**
 * The red circle: cut-pile carpet. Fine fibres at two scales (filtered out
 * with distance, never printed-looking), only a very gentle large-scale nap
 * variation, a velvet sheen that brightens towards grazing angles, a fuzzy,
 * slightly irregular alpha-to-coverage edge and a darker pile wall. Every
 * light term is tinted with the rug's own red so the lit centre keeps the
 * TEDx hue instead of drifting to pink (white specular) or orange.
 */
export function createRugMaterial(cheap: boolean) {
  const albedo = TEDX_RED.clone().multiplyScalar(0.46);
  const params = { color: albedo, metalness: 0, roughness: 1, envMapIntensity: 0, alphaTest: 0.5 };
  const m = cheap
    ? new MeshStandardMaterial(params)
    : new MeshPhysicalMaterial({ ...params, specularIntensity: 0, sheen: 1, sheenRoughness: 0.5, sheenColor: TEDX_RED.clone().multiplyScalar(0.55) });
  m.alphaToCoverage = true;
  patch(m, `rug-${cheap ? 1 : 0}`, {
    noEnv: true,
    uniforms: { uR: { value: RUG_RADIUS }, uRed: { value: TEDX_RED }, uFoot: { value: [STAND_BASE.x, STAND_BASE.z] } },
    fragmentHead: 'uniform float uR; uniform vec3 uRed; uniform vec2 uFoot;',
    alphaBody: `
      vec2 pa = vWorld.xz;
      float ang = atan(pa.y, pa.x);
      float fwa = max(length(fwidth(pa)), 1e-6);
      float kf = 1.0 - smoothstep(0.002, 0.006, fwa);
      // Tufts poking past the edge (fine, fade with distance) plus a gentle hand-cut irregularity.
      float fz = (vnoise(vec2(ang * 900.0, 0.5)) - 0.5) * 0.012 * kf + (vnoise(pa * 500.0) - 0.5) * 0.01 * kf
               + (vnoise(vec2(ang * 23.0, 2.0)) - 0.5) * 0.006;
      diffuseColor.a = 1.0 - smoothstep(uR - 0.004 - fwa, uR + 0.006 + fwa, length(pa) + fz);`,
    fragmentBody: `
      vec2 p = vWorld.xz;
      float rr = length(p);
      float fw = max(length(fwidth(p)), 1e-6);
      float k1 = 1.0 - smoothstep(0.35 / 900.0, 1.1 / 900.0, fw);
      float k2 = 1.0 - smoothstep(0.35 / 220.0, 1.1 / 220.0, fw);
      float k3 = 1.0 - smoothstep(0.35 / 60.0, 1.1 / 60.0, fw);
      float n1 = mix(0.5, vnoise(p * 900.0), k1);
      float n2 = mix(0.5, vnoise(p * 220.0 + 7.3), k2);
      float n3 = mix(0.5, vnoise(p * 60.0 + 1.7), k3);
      float k4 = 1.0 - smoothstep(0.35 / 22.0, 1.1 / 22.0, fw);
      float n4 = mix(0.5, vnoise(p * 22.0 + 4.1), k4);
      float fib = n1 * 0.32 + n2 * 0.26 + n3 * 0.26 + n4 * 0.16;
      // Very gentle, very large-scale nap: the pile was brushed one way, not mottled.
      float nap = vnoise(p * 0.55 + 3.0);
      float na = 0.6 + nap * 1.2;
      vec2 napD = vec2(cos(na), sin(na));
      vec3 napV = normalize((viewMatrix * vec4(napD.x, 0.0, napD.y, 0.0)).xyz);
      normal = normalize(normal + napV * 0.035);
      ${cheap ? '' : 'normal = bumpNormal(normal, -vViewPosition, fib, 0.004);'}
      vec3 nW = toWorld(normal);
      float wallF = 1.0 - smoothstep(0.55, 0.92, toWorld(vNormal).y);
      float edge = smoothstep(uR - 0.06, uR, rr);
      // Spot pool: a hot centre rolling off to a deep red at the edge (with the spot's own penumbra
      // on top), so the circle reads as lit from above rather than as a flat red disc.
      float hot = 0.14 + 1.2 * exp(-rr * rr / 0.85);
      diffuseColor.rgb *= (0.64 + 0.58 * fib) * (0.94 + 0.12 * nap) * (1.0 - 0.35 * edge) * hot * mix(1.0, 0.6, wallF);
      // The stand's foot stands in the middle of the pool: a tight contact shadow where the cast base
      // presses into the pile, and the soft penumbra of the base and the mic under the overhead spot.
      float dFoot = length(p - uFoot);
      diffuseColor.rgb *= (1.0 - 0.7 * (1.0 - smoothstep(0.148, 0.2, dFoot))) * (1.0 - 0.3 * (1.0 - smoothstep(0.15, 0.42, dFoot)));
      roughnessFactor = 1.0;
      // The rug is only lit by the overhead spot: keep it dark when the spot is down.
      float lit = clamp(uSpot * 4.0, 0.0, 1.0);
      diffuseColor.rgb *= lit;
      sheenMul = lit;
      vec3 Vw = normalize(cameraPosition - vWorld);
      float pool = 1.0 - smoothstep(uR * 0.55, uR + 0.2, rr);
      // Velvet: fibre tips light up towards grazing view angles (retro-reflective pile), in the rug's own red.
      float ndv = clamp(dot(nW, Vw), 0.0, 1.0);
      float velvet = pow(1.0 - ndv, 3.0) * (0.55 + 0.45 * n1);
      totalEmissiveRadiance += uRed * velvet * pool * uSpot * 0.055;
      // Fibre highlight (Kajiya-Kay) under the overhead spot: fibres stand up, leaning along the nap.
      vec3 Tf = normalize(vec3(napD.x * 0.5, 1.0, napD.y * 0.5));
      vec3 Ls = normalize(vec3(0.0, ${SPOT_HEIGHT.toFixed(2)}, 0.0) - vWorld);
      float th = dot(Tf, normalize(Ls + Vw));
      float kk = pow(sqrt(max(1.0 - th * th, 0.0)), 24.0);
      totalEmissiveRadiance += uRed * kk * pool * (0.4 + 0.6 * n1) * uSpot * 0.03;`,
  });
  return m;
}

/**
 * The upstage curtain (geometry: curtain.ts): charcoal velvet. All its light is written here, in the
 * cloth's own frame (across the fold, up, out into the room), so it holds together all the way round
 * the bend: the glow of the beam and the lit rug at the centre of the stage, a raking wash from
 * the side that models each fold, creases that keep the light out, a velvet sheen on faces turned
 * away from the lens. It comes up from the dark of the deck and is gone again above head height and
 * out towards the wings.
 */
export function createCurtainMaterial() {
  const m = new MeshStandardMaterial({ color: lin('#0c0b0c'), metalness: 0, roughness: 0.85, envMapIntensity: 0 });
  patch(m, 'curtain', {
    noEnv: true,
    uniforms: {},
    vertexHead: 'attribute vec3 aFold; varying vec3 vFold;',
    vertexBody: 'vFold = aFold;',
    fragmentHead: 'varying vec3 vFold;',
    fragmentBody: `
      vec3 Nt = toWorld(normal);
      vec3 Tt = normalize(cross(vec3(0.0, 1.0, 0.0), Nt));
      float s = vFold.z;
      // The nap and the weight of the cloth: long, soft irregularities down each fold.
      float nap = vnoise(vec2(s * 7.0, vWorld.y * 0.8)) - 0.5;
      vec3 n = normalize(vec3(-vFold.x + nap * 0.55, 0.06, 1.0));
      vec3 Nw = normalize(Tt * n.x + vec3(0.0, n.y, 0.0) + Nt * n.z);
      normal = normalize((viewMatrix * vec4(Nw, 0.0)).xyz);
      float ndv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
      // The creases are deep: light only reaches the cloth as it comes forward.
      float open_ = smoothstep(0.02, 0.62, vFold.y);
      float ao = 0.06 + 0.94 * open_ * open_;
      vec2 toBeam = normalize(-vWorld.xz);
      float front = clamp(n.x * dot(toBeam, Tt.xz) + n.z * dot(toBeam, Nt.xz), 0.0, 1.0);
      float side = clamp(dot(n, vec3(-0.74, 0.12, 0.66)), 0.0, 1.0);
      float sheen = pow(1.0 - ndv, 3.0);
      // Along the track (out into the dark at both wings) and up it (dark at the hem and overhead).
      float along = exp(-pow((s - 2.6) / 5.0, 2.0)) * smoothstep(${CURTAIN.to.toFixed(1)}, 7.5, s);
      float up = 1.0 - smoothstep(0.8, 4.3, vWorld.y);
      float hem = 0.04 + 0.96 * smoothstep(-0.04, 0.62, vWorld.y);
      // Only with the beam up: the hero and the engraving keep their black room.
      float on = uSpot * clamp(uCone * 4.0, 0.0, 1.0);
      vec3 lit = vec3(1.0, 0.79, 0.73) * (front * front * 0.06 + pow(side, 2.5) * 0.17 + sheen * 0.05);
      totalEmissiveRadiance += lit * ao * along * up * up * hem * on;
      // Faint red bounce from the rug on the bottom of the folds.
      totalEmissiveRadiance += vec3(0.8, 0.0, 0.021) * front * ao * exp(-vWorld.y / 0.8) * hem * along * on * 0.045;
      // The house lights (houseLights.ts) wash the folds warm from the auditorium as the room fills:
      // the end of the Tickets count lights the back of the stage as well as the seats.
      if (uHouseFill > 0.0) {
        float lamH = clamp(dot(Nw, normalize(vec3(${(Math.sin(HOUSE_AZ) * 0.8).toFixed(3)}, 0.35, ${(Math.cos(HOUSE_AZ) * 0.8).toFixed(3)}))), 0.0, 1.0);
        float washH = smoothstep(0.0, 0.8, vWorld.y) * (1.0 - smoothstep(1.2, 5.0, vWorld.y)) * exp(-pow((vWorld.x + 2.5) / 7.0, 2.0));
        totalEmissiveRadiance += vec3(1.0, 0.5, 0.24) * (0.35 + 0.65 * lamH) * ao * washH * uHouseFill * uSeatGain * 0.022;
      }
      diffuseColor.rgb *= ao;`,
  });
  return m;
}

/**
 * The house (audience floor, raked treads, stage front): matte black. The
 * stage front's top edge catches the spot's spill; warm pools from the aisle
 * step lights sit on the tread fronts either side of the centre aisle.
 */
export function createVenueMaterial(cheap = false) {
  const m = new MeshStandardMaterial({ color: lin('#0b0b0c'), metalness: 0, roughness: 0.9, envMapIntensity: 0 });
  patch(m, `venue-${cheap ? 1 : 0}`, {
    noEnv: true,
    uniforms: {
      uSeat: { value: [SEATING.centre.x, SEATING.centre.z, SEATING.firstRadius, SEATING.rowGap] },
      uAisle: { value: SEATING.aisle },
      uEdgeZ: { value: STAGE_EDGE_Z },
      uHouse: { value: [Math.cos(HOUSE_AZ), Math.sin(HOUSE_AZ)] },
    },
    fragmentHead: `uniform vec4 uSeat; uniform float uAisle; uniform float uEdgeZ; uniform vec2 uHouse;\n${cheap ? '' : `${GLSL_SEAT_LAMP}\n${GLSL_SEAT_POOLS}`}`,
    fragmentBody: `
      // House space: the house is turned by HOUSE_AZ about the stage centre (layout.ts).
      vec3 nW0 = toWorld(normal);
      vec3 nW = vec3(nW0.x * uHouse.x - nW0.z * uHouse.y, nW0.y, nW0.x * uHouse.y + nW0.z * uHouse.x);
      vec3 hW = vec3(vWorld.x * uHouse.x - vWorld.z * uHouse.y, vWorld.y, vWorld.x * uHouse.y + vWorld.z * uHouse.x);
      // Stage front: a thin worn nosing along the top edge catches the spill.
      float front = step(0.7, nW.z) * (1.0 - smoothstep(0.0, 0.03, abs(hW.z - uEdgeZ)));
      float nosing = smoothstep(-0.035, -0.004, hW.y) * front;
      float spill = exp(-hW.x * hW.x / 18.0);
      totalEmissiveRadiance += vec3(1.0, 0.93, 0.86) * nosing * spill * uSpot * 0.05;
      diffuseColor.rgb *= 1.0 - 0.4 * front * (1.0 - nosing);
      // Aisle step-light pools on the treads.
      vec2 d = hW.xz - uSeat.xy;
      float R = length(d);
      float s = atan(d.x, d.y) * R;
      float fr = fract((R - uSeat.z + uSeat.w * 0.5) / uSeat.w);
      float pool = exp(-pow(abs(s) - uAisle * 0.5 + 0.08, 2.0) / 0.03) * exp(-fr * 7.0) * step(0.5, nW.y) * step(uEdgeZ + 0.3, hW.z);
      totalEmissiveRadiance += vec3(1.0, 0.6, 0.3) * pool * 0.012;
      // The seat lamps (high tier): a soft amber spill on the treads along each lit row and a glow on the
      // riser behind the row in front. Both tiers: the room's warm fill as the house fills.
      ${cheap ? '' : 'if (uSeatLit > 0.0) totalEmissiveRadiance += seatPools(hW, nW) * vec3(1.0, 0.7, 0.5) * uSeatGain * 0.06;'}
      totalEmissiveRadiance += vec3(1.0, 0.6, 0.32) * uHouseFill * uSeatGain * 0.0026 * step(uEdgeZ + 0.3, hW.z);`,
  });
  return m;
}

/**
 * Upholstered seats: fabric noise, a thin warm highlight along the curved top edge, cool rim; and
 * each seat's own lamp (GLSL_SEAT_LAMP) once the Tickets counter has reached it: the seat's level
 * comes from its place in the lighting order (the instanced `aSeat`) against uSeatLit.
 */
export function createSeatMaterial() {
  const m = new MeshStandardMaterial({ color: lin('#1f1d1d'), metalness: 0.0, roughness: 0.7, envMapIntensity: 0.2 });
  patch(m, 'seat', {
    uniforms: {
      uEdge: { value: lin('#ffd9c4').multiplyScalar(0.34) },
      uSeatRim: { value: lin('#b8c4dc').multiplyScalar(0.08) },
    },
    vertexHead: 'attribute float aSeat; uniform float uSeatLit; varying vec3 vLampW; varying vec3 vCrownW; varying float vSeatLv;',
    vertexBody: `
      #ifdef USE_INSTANCING
        // Each seat's own world position (the shared patch writes the mesh's, without the instance).
        vWorld = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;
        vLampW = (modelMatrix * instanceMatrix * vec4(0.0, ${SEAT_LAMP.height.toFixed(3)}, ${SEAT_LAMP.back.toFixed(3)}, 1.0)).xyz;
        vCrownW = (modelMatrix * instanceMatrix * vec4(0.0, ${SEAT_LAMP.height.toFixed(3)}, ${SEAT_LAMP.crown.toFixed(3)}, 1.0)).xyz;
      #else
        vLampW = (modelMatrix * vec4(0.0, ${SEAT_LAMP.height.toFixed(3)}, ${SEAT_LAMP.back.toFixed(3)}, 1.0)).xyz;
        vCrownW = (modelMatrix * vec4(0.0, ${SEAT_LAMP.height.toFixed(3)}, ${SEAT_LAMP.crown.toFixed(3)}, 1.0)).xyz;
      #endif
      vSeatLv = clamp(uSeatLit - aSeat, 0.0, 1.0);`,
    fragmentHead: `uniform vec3 uEdge; uniform vec3 uSeatRim; varying vec3 vLampW; varying vec3 vCrownW; varying float vSeatLv;\n${GLSL_SEAT_LAMP}`,
    fragmentBody: `
      float n = vnoise(vObj.xy * 260.0 + vObj.zx * 190.0);
      diffuseColor.rgb *= 0.85 + 0.3 * n;
      vec3 Nw = toWorld(normal);
      float ndv = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
      // Piping along the curved top: faces that point up and towards the stage.
      vec3 toStage = normalize(vec3(-vWorld.x, 3.0, -vWorld.z));
      float edge = smoothstep(0.62, 0.92, Nw.y) * smoothstep(0.66, 0.92, vObj.y) * clamp(dot(Nw, toStage), 0.0, 1.0);
      // Crisper on the nearest rows (the piping resolves), fading with distance so far rows stay a texture.
      float near = 1.0 - smoothstep(4.0, 11.0, length(cameraPosition - vWorld));
      totalEmissiveRadiance += uEdge * edge * (0.5 + 0.5 * pow(1.0 - ndv, 2.0)) * (0.7 + 0.6 * near) * uSpot;
      totalEmissiveRadiance += uSeatRim * smoothstep(0.72, 0.97, 1.0 - ndv) * smoothstep(0.0, 0.8, Nw.y) * (0.6 + 0.8 * near);
      // The seat's own lamp: a dimmer curve (slow at the bottom, like a filament), the light on the
      // fabric (a warm mid-grey nap: the seats only show their colour once lit), a velvet sheen at
      // grazing angles, and the arched top of the back catching it as a bright edge.
      float lv = vSeatLv;
      if (lv > 0.0) {
        float dim = lv * sqrt(lv) * uSeatGain;
        vec3 tint = seatLampTint(lv);
        float sheen = pow(1.0 - ndv, 3.0);
        float crown = smoothstep(0.5, 0.92, Nw.y) * smoothstep(0.93, 1.06, vObj.y);
        vec3 nap = vec3(0.062, 0.048, 0.041) * (0.85 + 0.3 * n);
        // The crown lobe: the arched top of the back as a bright edge, a little on the fabric round it.
        float lc = seatLamp(vCrownW, vWorld, Nw, 0.2);
        // The forward lobe, wrapped well round (the cushion and the front of the back face it at an
        // angle): the fabric itself and a velvet sheen at grazing angles, as the stage sees them.
        float lf = seatLamp(vLampW, vWorld, Nw, 0.4);
        totalEmissiveRadiance += tint * dim * (lc * (nap + sheen * 0.04 + crown * 0.3) + lf * (nap * 2.2 + sheen * 0.06));
      }
      // The room's fill: the more seats are lit, the more the house reads as a warm room.
      totalEmissiveRadiance += vec3(1.0, 0.62, 0.34) * uHouseFill * uSeatGain * 0.006 * (0.55 + 0.45 * Nw.y);
      diffuseColor.rgb *= 0.75;`,
  });
  return m;
}

/* ------------------------------------------------------------------------- */
/* Spot cone, dust, haze, motes                                              */
/* ------------------------------------------------------------------------- */

/** Spot beam: radius at the lens, and how far the soft beam geometry extends past the nominal edge. */
export const BEAM = { r0: 0.11, rBottom: RUG_RADIUS + 0.25, pad: 1.45 };
const BEAM_K = (BEAM.rBottom - BEAM.r0) / SPOT_HEIGHT;

/**
 * Light in haze: a short ray march through the beam volume, drawn on the back
 * faces of an oversized cone (so it also works with the camera inside it).
 * Gaussian radial profile (no edges), exponential falloff from the fixture
 * and a fade at the lens (no cap), Henyey-Greenstein phase (brighter looking
 * towards the light), slowly drifting haze noise, soft where it meets the
 * floor. Low tier: three samples and no noise.
 */
export function createConeMaterial(cheap = false) {
  return new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 1 },
      uColor: { value: lin('#fff8f2') },
      uHeight: { value: SPOT_HEIGHT },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; uniform float uIntensity; uniform vec3 uColor; uniform float uHeight;
      varying vec3 vWorld;
      ${GLSL_NOISE}
      const float R0 = ${BEAM.r0.toFixed(4)};
      const float K = ${BEAM_K.toFixed(5)};
      const float PAD = ${BEAM.pad.toFixed(3)};
      const int STEPS = ${cheap ? 4 : 9};
      float density(vec3 p, vec3 rd) {
        float down = uHeight - p.y;
        float R = R0 + down * K;
        float q2 = dot(p.xz, p.xz) / (R * R);
        // A shaft with a body and a soft (not fuzzy) edge: flat-topped super-gaussian plus a hot axis
        // that lands on the centre of the pool.
        float prof = exp(-q2 * q2 * 2.0) * 0.18 + exp(-q2 * 3.5) * 1.0 + exp(-q2 * 14.0) * 1.1;
        // Gentle falloff from the fixture (the shaft stays readable down to the pool), a soft fade
        // at the lens, soft floor contact.
        float fall = exp(-down / 9.0) * (0.4 + 0.6 * ${BEAM.rBottom.toFixed(3)} / (R + 0.6));
        float lens = smoothstep(0.8, 4.0, down);
        float floorF = smoothstep(0.0, 0.35, p.y);
        float n = 1.0;
        ${
          cheap
            ? `// One slow 2D noise term: the haze still drifts at rest on the cheap path.
        n = 0.78 + 0.44 * vnoise(p.xz * 1.3 + vec2(p.y * 0.5 + uTime * 0.05, -uTime * 0.08));`
            : `// The haze rolls: two layers drifting at different rates (sinking, and turning across the
        // shaft), so the light visibly moves while the page is still.
        vec3 np = p * vec3(1.1, 0.55, 1.1) + vec3(uTime * 0.045, -uTime * 0.085, uTime * 0.03);
        vec3 np2 = p * vec3(2.3, 1.2, 2.3) + vec3(-uTime * 0.07, -uTime * 0.05, uTime * 0.06);
        n = 0.5 + 0.7 * vnoise3(np) + 0.35 * vnoise3(np2);
        // Faint rays fanning from the lens (the gobo / lamp structure), drifting slowly.
        float ray = vnoise((p.xz / R) * 2.2 + vec2(uTime * 0.025, -uTime * 0.017));
        n *= 0.7 + 0.6 * ray;`
        }
        // Henyey-Greenstein, g = 0.5: haze scatters forward, so looking up the beam is brighter.
        vec3 Ld = normalize(p - vec3(0.0, uHeight, 0.0));
        float c = dot(Ld, -rd);
        float g = 0.5;
        float hg = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * c, 1.5) * 0.25;
        return prof * fall * lens * floorF * n * hg;
      }
      void main() {
        vec3 ro = cameraPosition;
        vec3 seg = vWorld - ro;
        float tExit = length(seg);
        vec3 rd = seg / tExit;
        // Entry: the other root of the padded cone (apex above the lens).
        float k = K * PAD;
        float ay = uHeight + R0 * PAD / k;
        float h = ay - ro.y;
        float a = rd.x * rd.x + rd.z * rd.z - k * k * rd.y * rd.y;
        float b = 2.0 * (ro.x * rd.x + ro.z * rd.z + k * k * h * rd.y);
        float cc = ro.x * ro.x + ro.z * ro.z - k * k * h * h;
        float disc = b * b - 4.0 * a * cc;
        float tEnter = 0.0;
        if (disc > 0.0 && abs(a) > 1e-6) {
          float sq = sqrt(disc);
          float t1 = (-b - sq) / (2.0 * a);
          float t2 = (-b + sq) / (2.0 * a);
          float tOther = abs(t1 - tExit) < abs(t2 - tExit) ? t2 : t1;
          if (tOther < tExit && ro.y + rd.y * tOther < ay) tEnter = max(tOther, 0.0);
        }
        // Clip to the floor and below the lens.
        if (rd.y < 0.0) tExit = min(tExit, -ro.y / rd.y);
        if (rd.y > 0.0) tExit = min(tExit, (uHeight - ro.y) / rd.y);
        if (rd.y < 0.0 && ro.y > uHeight) tEnter = max(tEnter, (uHeight - ro.y) / rd.y);
        float len = tExit - tEnter;
        if (len <= 0.0) discard;
        float dt = len / float(STEPS);
        float jit = hash12(gl_FragCoord.xy + fract(uTime) * 61.0);
        float sum = 0.0;
        for (int i = 0; i < STEPS; i++) {
          vec3 p = ro + rd * (tEnter + (float(i) + jit) * dt);
          sum += density(p, rd);
        }
        // The deck hides the back of the hull below this fragment, and the haze with it: let it thin
        // out towards that line (over a longer way from the crane), or it ends in a hard curve on the
        // boards round the rug.
        sum *= dt * smoothstep(0.0, mix(1.1, 2.2, smoothstep(0.8, 2.6, ro.y)), vWorld.y);
        // Low in the beam the haze also catches red light bounced off the rug.
        vec3 pm = ro + rd * (tEnter + 0.5 * len);
        float bounce = exp(-max(pm.y, 0.0) / 0.9) * exp(-max(length(pm.xz) - ${RUG_RADIUS.toFixed(2)}, 0.0) / 0.6);
        vec3 col = mix(uColor, vec3(1.0, 0.0, 0.03), bounce * 0.15);
        // In the floor reflection (mirrored camera below the deck) the haze only glints faintly:
        // a full-strength mirrored beam would wash the whole deck in front of the rug.
        float mirrored = ro.y < 0.0 ? 0.12 : 1.0;
        gl_FragColor = vec4(col * sum * uIntensity * 2.2 * mirrored, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: BackSide,
    toneMapped: true,
    fog: false,
  });
}

export function createDustMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uScale: { value: 400 },
      uIntensity: { value: 1 },
      uHeight: { value: SPOT_HEIGHT },
      uTan: { value: BEAM_K },
      /** How much the dust keeps off the copy column (left of the frame on landscape screens). */
      uCopy: { value: 1 },
      /** Overall dimming where the copy is spread over the frame (portrait). */
      uCopyAll: { value: 0 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 seed;
      uniform float uTime; uniform float uScale; uniform float uHeight; uniform float uTan;
      uniform float uCopy; uniform float uCopyAll;
      varying float vA;
      void main() {
        vec3 p = position;
        // Dust in the air of the beam: it sinks slowly and wanders in lazy eddies (a different
        // period per mote and with height), so the shaft is alive while the page is still.
        float t = uTime * (0.012 + seed.w * 0.02);
        p.y = mod(p.y - t * 2.0, uHeight * 0.95);
        float ph1 = seed.x * 6.28 + p.y * 1.3;
        float ph2 = seed.y * 6.28 - p.y * 0.9;
        p.x += sin(uTime * (0.16 + seed.z * 0.12) + ph1) * 0.16 + sin(uTime * 0.05 + seed.y * 9.0) * 0.1;
        p.z += cos(uTime * (0.13 + seed.w * 0.1) + ph2) * 0.16 + cos(uTime * 0.04 + seed.x * 7.0) * 0.1;
        float coneR = ${BEAM.r0.toFixed(4)} + (uHeight - p.y) * uTan;
        float qd = length(p.xz) / coneR;
        // Only lit inside the beam (same soft profile as the haze), brighter looking up the beam.
        float inside = exp(-qd * qd * 2.6);
        vec3 wp = (modelMatrix * vec4(p, 1.0)).xyz;
        float cph = dot(normalize(wp - vec3(0.0, uHeight, 0.0)), normalize(cameraPosition - wp));
        inside *= 0.5 + 1.5 * pow(max(cph, 0.0), 3.0);
        // Motes turn a little brighter now and then: a gentle shimmer, never a star-like spike
        // (bloom turned the old 6x sparkle into hard white points).
        float ph = sin(uTime * (0.5 + seed.z * 1.4) + seed.x * 40.0) * 0.5 + 0.5;
        float twinkle = 0.35 + 0.45 * ph + 0.9 * pow(ph, 12.0);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        // Soft specks of a few pixels, not single bright pixels: the same light over a bigger disc.
        float size = (0.8 + seed.z * 1.2) * 0.016;
        float px = size * uScale / -mv.z;
        gl_PointSize = clamp(px, 2.5, 24.0);
        // From the back of the house a mote is far under a pixel: only the brightest still show.
        float fadeNear = smoothstep(0.3, 1.5, -mv.z) * (1.0 - 0.8 * smoothstep(8.0, 13.0, -mv.z));
        // Not in the lowest air of the beam: dust there sits in front of the rug on screen and read
        // as specks on it.
        float high = smoothstep(0.6, 1.5, p.y);
        // Keep off the copy: dust over a text card reads as specks on the screen, not in the air. The
        // column matches the scrim's (Post.tsx), reaching a little further right to cover the cards.
        float sx = gl_Position.x / max(gl_Position.w, 1e-4) * 0.5 + 0.5;
        float copy = (1.0 - uCopy * 0.85 * (1.0 - smoothstep(0.42, 0.7, sx))) * (1.0 - uCopyAll);
        vA = copy * inside * twinkle * fadeNear * high * min(1.0, px / 2.5) / max(1.0, gl_PointSize * gl_PointSize / 16.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uIntensity;
      varying float vA;
      void main() {
        vec2 c = gl_PointCoord - 0.5;
        // A soft gaussian speck with a low, capped peak (nothing for bloom to turn into a point).
        float d = exp(-dot(c, c) * 18.0);
        gl_FragColor = vec4(min(vec3(1.0, 0.96, 0.9) * d * vA * 2.6 * uIntensity, vec3(0.42)), 0.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    // Adds light only: the target's alpha is the microphone's small-print flag (Post.tsx).
    premultipliedAlpha: true,
    blending: AdditiveBlending,
    toneMapped: true,
    fog: false,
    side: DoubleSide,
  });
}

/** Soft atmospheric glow behind the subject (a camera-facing quad). */
export function createHazeMaterial() {
  return new ShaderMaterial({
    uniforms: { uIntensity: { value: 0 }, uColor: { value: lin('#8d8a86') }, uTime: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uIntensity; uniform vec3 uColor; uniform float uTime;
      varying vec2 vUv;
      ${GLSL_NOISE}
      void main() {
        vec2 c = vUv - 0.5;
        float r = length(c * vec2(1.0, 1.25)) * 2.0;
        float n = vnoise(vUv * 3.0 + vec2(uTime * 0.05, -uTime * 0.035)) * 0.6 + vnoise(vUv * 7.0 - uTime * 0.04) * 0.4;
        float a = exp(-r * r * 3.2) * (0.75 + 0.5 * n) + exp(-r * r * 14.0) * 0.6;
        a *= 1.0 - smoothstep(0.85, 1.0, r);
        gl_FragColor = vec4(uColor * a * uIntensity, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    toneMapped: true,
    fog: false,
  });
}

/**
 * Out-of-focus dust motes floating just in front of the lens (positions in a
 * unit camera frustum; the group follows the camera, scaled by focus distance).
 * Brighter where a raking beam from screen right crosses them.
 */
export function createMotesMaterial() {
  return new ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 0 },
      uScale: { value: 400 },
      uTanX: { value: 0.4 },
      uTanY: { value: 0.27 },
      uBeam: { value: 0.6 },
    },
    vertexShader: /* glsl */ `
      attribute vec4 seed;
      uniform float uTime; uniform float uScale; uniform float uTanX; uniform float uTanY;
      varying float vA; varying float vBokeh;
      void main() {
        float z = -mix(0.18, 0.95, seed.z);
        vec2 xy = position.xy;
        xy += vec2(sin(uTime * 0.07 + seed.x * 6.28), cos(uTime * 0.05 + seed.y * 6.28)) * 0.08;
        xy.y = mod(xy.y + 1.0 - uTime * 0.006 * (0.5 + seed.w), 2.0) - 1.0;
        vec3 p = vec3(xy.x * uTanX * -z, xy.y * uTanY * -z, z);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        // Circle of confusion grows away from the focus plane (z = -1).
        float coc = abs(1.0 / -z - 1.0);
        float px = (0.004 + coc * 0.03) * uScale / -z;
        // Never a single hard pixel: the smallest motes are still soft discs.
        gl_PointSize = clamp(px, 2.5, 90.0);
        vBokeh = clamp(coc * 1.5, 0.0, 1.0);
        float beam = smoothstep(-0.3, 0.9, xy.x) * (0.6 + 0.4 * sin(xy.y * 2.0 + 1.0));
        float tw = 0.6 + 0.4 * sin(uTime * (0.4 + seed.w) + seed.x * 30.0);
        // Same energy spread over a larger disc: big bokeh is dimmer.
        vA = beam * tw / max(1.0, gl_PointSize * gl_PointSize / 16.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uIntensity;
      varying float vA; varying float vBokeh;
      void main() {
        float r = length(gl_PointCoord - 0.5) * 2.0;
        float disc = 1.0 - smoothstep(mix(0.2, 0.82, vBokeh), 1.0, r);
        disc *= mix(1.0, 0.75 + 0.35 * smoothstep(0.55, 0.95, r), vBokeh);
        gl_FragColor = vec4(vec3(1.0, 0.95, 0.88) * disc * vA * uIntensity, 0.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    // Adds light only: the target's alpha is the microphone's small-print flag (Post.tsx).
    premultipliedAlpha: true,
    blending: AdditiveBlending,
    toneMapped: true,
    fog: false,
  });
}
