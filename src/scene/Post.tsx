'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  BufferAttribute,
  BufferGeometry,
  CustomBlending,
  HalfFloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  type PerspectiveCamera,
  Scene,
  ShaderMaterial,
  UnsignedByteType,
  Vector2,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three';
import { look } from './look';
import { createReflection } from './reflection';

const VERT = /* glsl */ `
  varying vec2 vUv;
  void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const HASH = /* glsl */ `
  float hash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }`;

/**
 * Bloom chain (high tier): the bright part of the frame at a quarter of its size, blurred down three
 * more halvings and back up. Every pass is small, so the whole chain costs about one texture read per
 * screen pixel, and its tents leave no box or square shapes round a highlight.
 */
const BLOOM_LEVELS = 4;
/** How much of the next, wider level each level takes on the way up (level 0 is the sharpest). */
const BLOOM_MIX = [0.72, 0.55, 0.5];

/** Scene -> quarter size: four bilinear reads of the half size mip, each weighted down by its own brightness, so one hot pixel never flickers in the glow. */
const BLOOM_PRE_FRAG = /* glsl */ `
  uniform sampler2D tSrc; uniform vec2 uTexel;
  varying vec2 vUv;
  vec4 hi(vec2 uv) {
    vec3 c = textureLod(tSrc, uv, 1.0).rgb;
    // NaN / Inf guard: one bad pixel would otherwise spread through the whole chain.
    if (any(isnan(c)) || any(isinf(c))) return vec4(0.0, 0.0, 0.0, 1.0);
    c = min(c, vec3(4.0));
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    // Only true highlights glow (soft knee).
    float k = max(l - 0.95, 0.0);
    float w = 1.0 / (1.0 + l);
    return vec4(c * (k * k / (k + 0.3)) / max(l, 1e-4) * w, w);
  }
  void main() {
    vec4 s = hi(vUv + uTexel * vec2(-1.0, -1.0)) + hi(vUv + uTexel * vec2(1.0, -1.0))
           + hi(vUv + uTexel * vec2(-1.0, 1.0)) + hi(vUv + uTexel * vec2(1.0, 1.0));
    gl_FragColor = vec4(s.rgb / s.a, 1.0);
  }`;

/** Halve: the centre and four corners. */
const BLOOM_DOWN_FRAG = /* glsl */ `
  uniform sampler2D tSrc; uniform vec2 uTexel;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tSrc, vUv).rgb * 4.0;
    c += texture2D(tSrc, vUv + uTexel * vec2(-1.0, -1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, -1.0)).rgb
       + texture2D(tSrc, vUv + uTexel * vec2(-1.0, 1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, 1.0)).rgb;
    gl_FragColor = vec4(c * 0.125, 1.0);
  }`;

/** Double: an eight tap tent, blended over the level it lands on. The last one also draws the short anamorphic streak. */
const BLOOM_UP_FRAG = /* glsl */ `
  uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uMix; uniform float uStreak;
  varying vec2 vUv;
  void main() {
    vec3 c = texture2D(tSrc, vUv + uTexel * vec2(-1.0, 0.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(1.0, 0.0)).rgb
           + texture2D(tSrc, vUv + uTexel * vec2(0.0, -1.0)).rgb + texture2D(tSrc, vUv + uTexel * vec2(0.0, 1.0)).rgb;
    c += 2.0 * (texture2D(tSrc, vUv + uTexel * vec2(-0.5, -0.5)).rgb + texture2D(tSrc, vUv + uTexel * vec2(0.5, -0.5)).rgb
              + texture2D(tSrc, vUv + uTexel * vec2(-0.5, 0.5)).rgb + texture2D(tSrc, vUv + uTexel * vec2(0.5, 0.5)).rgb);
    c /= 12.0;
    if (uStreak > 0.001) {
      vec3 sk = vec3(0.0);
      for (int i = 1; i <= 3; i++) {
        float fi = float(i);
        vec2 d = vec2(fi * 2.0 * uTexel.x, 0.0);
        sk += (texture2D(tSrc, vUv + d).rgb + texture2D(tSrc, vUv - d).rgb) * exp(-fi * 0.7);
      }
      c += sk * uStreak * vec3(0.7, 0.82, 1.0);
    }
    gl_FragColor = vec4(c, uMix);
  }`;

/**
 * Single fullscreen composite (high tier): edge smoothing, a trace of chromatic
 * aberration at the frame's edge, fake depth of field around a focus point (mip
 * blur), the bloom chain, vignette, scrims, tone map, a black-point toe for rich
 * blacks, fine grain.
 */
const COMPOSITE_FRAG = /* glsl */ `
  uniform sampler2D tScene; uniform sampler2D tBloom; uniform vec2 uRes; uniform float uTime; uniform float uDof; uniform vec2 uFocus;
  uniform float uVig; uniform float uGrain; uniform float uBloom; uniform float uShade; uniform float uScrim;
  uniform float uCA; uniform float uEdge; uniform float uBand;
  varying vec2 vUv;
  ${HASH}
  // NaN / Inf guard: a single bad pixel would otherwise smear through every mip as a box.
  vec3 clean(vec3 c) { return (any(isnan(c)) || any(isinf(c))) ? vec3(0.0) : min(c, vec3(64.0)); }
  vec3 tap(vec2 uv, float lod) { return clean(textureLod(tScene, uv, lod).rgb); }
  // Highlights squeezed into 0..1 (and back). Edges are found and smoothed in this space: averaged
  // as light, a bright rim beside black stays a staircase however many samples it has.
  vec3 squeeze(vec3 c) { return c / (1.0 + max(c.r, max(c.g, c.b))); }
  vec3 unsqueeze(vec3 c) { return c / max(1.0 - max(c.r, max(c.g, c.b)), 0.02); }
  float tone(vec3 c) { return sqrt(dot(c, vec3(0.299, 0.587, 0.114))); }
  // Edge smoothing along the direction of the edge (after Lottes' FXAA): five reads, four more only on an edge.
  vec3 smoothEdge(vec2 uv, vec3 mid) {
    vec2 px = 1.0 / uRes;
    vec3 m = squeeze(mid);
    float lm = tone(m);
    float nw = tone(squeeze(tap(uv + vec2(-0.5, 0.5) * px, 0.0)));
    float ne = tone(squeeze(tap(uv + vec2(0.5, 0.5) * px, 0.0)));
    float sw = tone(squeeze(tap(uv + vec2(-0.5, -0.5) * px, 0.0)));
    float se = tone(squeeze(tap(uv + vec2(0.5, -0.5) * px, 0.0)));
    float lo = min(lm, min(min(nw, ne), min(sw, se)));
    float hi = max(lm, max(max(nw, ne), max(sw, se)));
    if (hi - lo < max(0.045, hi * 0.14)) return mid;
    vec2 dir = vec2((sw + se) - (nw + ne), (ne + se) - (nw + sw));
    float weak = max((nw + ne + sw + se) * 0.02, 0.004);
    dir = clamp(dir / (min(abs(dir.x), abs(dir.y)) + weak), -6.0, 6.0) * px;
    vec3 a = 0.5 * (squeeze(tap(uv - dir / 6.0, 0.0)) + squeeze(tap(uv + dir / 6.0, 0.0)));
    vec3 b = 0.5 * a + 0.25 * (squeeze(tap(uv - dir * 0.5, 0.0)) + squeeze(tap(uv + dir * 0.5, 0.0)));
    float lb = tone(b);
    return unsqueeze(lb < lo || lb > hi ? a : b);
  }
  void main() {
    vec2 uv = vUv;
    float aspect = uRes.x / uRes.y;
    vec2 c = uv - 0.5; c.x *= aspect;
    float r = length(c);
    vec2 fc = uv - uFocus; fc.x *= aspect;
    float rf = length(fc);
    float blur = uDof * smoothstep(0.1, 0.72, rf);
    float soft = smoothstep(0.0, 0.3, blur);
    vec4 here = textureLod(tScene, uv, 0.0);
    vec3 mid = clean(here.rgb);
    // The barrel's small print marks itself in alpha: smoothing would only close its letters up.
    float open = clamp(here.a, 0.0, 1.0);
    vec3 col = soft < 0.99 && open > 0.02 ? mix(mid, smoothEdge(uv, mid), open) : mid;
    float fringe = uCA * smoothstep(0.45, 1.0, r);
    if (fringe > 1e-5 && soft < 0.9) {
      vec2 ca = (uv - 0.5) * fringe;
      col.r += tap(uv - ca, 0.0).r - mid.r;
      col.b += tap(uv + ca, 0.0).b - mid.b;
      col = max(col, 0.0);
    }
    if (blur > 0.004) {
      // Two rings of four, turned against each other, one mip sharper than their spacing: a round
      // blur, where a single ring drew small type as doubled letters.
      float lod = blur * 4.5;
      vec2 px = exp2(lod) / uRes;
      lod = max(lod - 0.6, 0.0);
      vec3 b = tap(uv + vec2(px.x, 0.4 * px.y), lod) + tap(uv + vec2(-0.4 * px.x, px.y), lod)
             + tap(uv + vec2(-px.x, -0.4 * px.y), lod) + tap(uv + vec2(0.4 * px.x, -px.y), lod);
      px *= 0.5;
      b += tap(uv + vec2(px.x, -0.4 * px.y), lod) + tap(uv + vec2(0.4 * px.x, px.y), lod)
         + tap(uv + vec2(-px.x, 0.4 * px.y), lod) + tap(uv + vec2(-0.4 * px.x, -px.y), lod);
      col = mix(col, b * 0.125, soft);
    }
    col += texture2D(tBloom, uv).rgb * uBloom;
    col *= mix(1.0, smoothstep(1.2, 0.18, r), uVig);
    col *= 1.0 - uShade * smoothstep(0.52, 0.78, uv.x);
    col *= 1.0 - uScrim * (1.0 - smoothstep(0.3, 0.66, uv.x));
    col *= 1.0 - uEdge * max(1.0 - smoothstep(0.0, 0.17, uv.y), smoothstep(0.78, 0.9, uv.y));
    col *= 1.0 - uBand * smoothstep(0.6, 0.69, uv.y) * (1.0 - smoothstep(0.86, 0.94, uv.y));
    gl_FragColor = vec4(max(col, 0.0), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    // Black point toe (the darkest values sink to true black) and a gentle S-curve: the low mids
    // drop away instead of sitting as a grey veil, highlights get a little more snap.
    vec3 g0 = clamp(gl_FragColor.rgb, 0.0, 1.0);
    vec3 gt = g0 * smoothstep(0.0, 0.07, g0);
    gl_FragColor.rgb = mix(gt, gt * gt * (3.0 - 2.0 * gt), 0.22);
    float lum = dot(g0, vec3(0.333));
    float g = hash(gl_FragCoord.xy + fract(uTime * 7.13) * 917.0) - 0.5;
    gl_FragColor.rgb += g * uGrain * (0.35 + 0.65 * smoothstep(0.0, 0.25, lum));
    // Triangular dither of one 8-bit step: no banding in the long dark gradients (beam, haze, pool falloff).
    vec2 dq = gl_FragCoord.xy + fract(uTime * 3.7) * 131.0;
    gl_FragColor.rgb += (hash(dq) + hash(dq + 57.31) - 1.0) / 255.0;
  }`;

/** Low tier: no offscreen pass, just a blended vignette + scrim + grain veil over the frame. */
const OVERLAY_FRAG = /* glsl */ `
  uniform vec2 uRes; uniform float uTime; uniform float uVig; uniform float uGrain; uniform float uShade; uniform float uScrim; uniform float uEdge; uniform float uBand;
  varying vec2 vUv;
  ${HASH}
  void main() {
    vec2 c = vUv - 0.5; c.x *= uRes.x / uRes.y;
    float v = (1.0 - smoothstep(1.2, 0.18, length(c))) * uVig;
    v = 1.0 - (1.0 - v) * (1.0 - uShade * smoothstep(0.52, 0.78, vUv.x)) * (1.0 - uScrim * (1.0 - smoothstep(0.3, 0.66, vUv.x))) * (1.0 - uEdge * max(1.0 - smoothstep(0.0, 0.17, vUv.y), smoothstep(0.78, 0.9, vUv.y))) * (1.0 - uBand * smoothstep(0.6, 0.69, vUv.y) * (1.0 - smoothstep(0.86, 0.94, vUv.y)));
    float g = hash(gl_FragCoord.xy + fract(uTime * 7.13) * 917.0) - 0.5;
    float lift = max(g, 0.0) * uGrain;
    float a = clamp(v + max(-g, 0.0) * uGrain, 0.0, 1.0);
    gl_FragColor = vec4(vec3(lift), a);
  }`;

function setSamples(rt: WebGLRenderTarget, samples: number) {
  if (rt.samples === samples) return;
  rt.dispose();
  rt.samples = samples;
}

function fullscreenTriangle() {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
  return g;
}

type BloomChain = {
  rt: WebGLRenderTarget;
  bloom: WebGLRenderTarget[];
  pre: ShaderMaterial;
  down: ShaderMaterial;
  up: ShaderMaterial;
  preScene: Scene;
  downScene: Scene;
  upScene: Scene;
  cam: OrthographicCamera;
};

/** Scene highlights -> bloom[0]: threshold at a quarter size, halve three times, then back up. */
function renderBloom(gl: WebGLRenderer, r: BloomChain) {
  const auto = gl.autoClear;
  gl.autoClear = false;
  const pass = (scene: Scene, m: ShaderMaterial, src: WebGLRenderTarget, dst: WebGLRenderTarget) => {
    m.uniforms.tSrc.value = src.texture;
    (m.uniforms.uTexel.value as Vector2).set(1 / src.width, 1 / src.height);
    gl.setRenderTarget(dst);
    gl.render(scene, r.cam);
  };
  pass(r.preScene, r.pre, r.rt, r.bloom[0]);
  for (let i = 1; i < r.bloom.length; i++) pass(r.downScene, r.down, r.bloom[i - 1], r.bloom[i]);
  for (let i = r.bloom.length - 2; i >= 0; i--) {
    r.up.uniforms.uMix.value = BLOOM_MIX[i];
    r.up.uniforms.uStreak.value = i === 0 ? 0.1 : 0;
    pass(r.upScene, r.up, r.bloom[i + 1], r.bloom[i]);
  }
  gl.autoClear = auto;
}

/**
 * Owns rendering (useFrame priority 1). With `post` on: scene → HDR MSAA
 * target with mipmaps → small bloom chain → one composite pass. Otherwise renders straight to the
 * screen with a cheap blended vignette/grain veil.
 */
export default function Post({ post, reflect = false }: { post: boolean; reflect?: boolean }) {
  const get = useThree((s) => s.get);
  const size = useThree((s) => s.size);
  const dpr = useThree((s) => s.viewport.dpr);

  const res = useMemo(() => {
    const { gl } = get();
    const canHalf = gl.extensions.has('EXT_color_buffer_float') || gl.extensions.has('EXT_color_buffer_half_float');
    const rt = new WebGLRenderTarget(4, 4, {
      type: canHalf ? HalfFloatType : UnsignedByteType,
      samples: gl.capabilities.isWebGL2 ? 4 : 0,
      generateMipmaps: true,
      minFilter: LinearMipmapLinearFilter,
      magFilter: LinearFilter,
      depthBuffer: true,
    });
    const bloom = Array.from(
      { length: BLOOM_LEVELS },
      () => new WebGLRenderTarget(4, 4, { type: rt.texture.type, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false }),
    );
    const bloomPass = (fragmentShader: string, over = false) =>
      new ShaderMaterial({
        uniforms: { tSrc: { value: rt.texture }, uTexel: { value: new Vector2(1, 1) }, uMix: { value: 1 }, uStreak: { value: 0 } },
        vertexShader: VERT,
        fragmentShader,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
        transparent: over,
      });
    const pre = bloomPass(BLOOM_PRE_FRAG);
    const down = bloomPass(BLOOM_DOWN_FRAG);
    const up = bloomPass(BLOOM_UP_FRAG, true);
    const tri = fullscreenTriangle();
    const cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const composite = new ShaderMaterial({
      uniforms: {
        tScene: { value: rt.texture },
        uRes: { value: new Vector2(1, 1) },
        uTime: { value: 0 },
        uDof: { value: 0 },
        uFocus: { value: new Vector2(0.5, 0.5) },
        uVig: { value: 0.6 },
        uGrain: { value: 0.035 },
        uBloom: { value: 0.6 },
        uShade: { value: 0 },
        uScrim: { value: 0 },
        tBloom: { value: bloom[0].texture },
        uCA: { value: 0.0006 },
        uEdge: { value: 0 },
        uBand: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
    });
    const overlay = new ShaderMaterial({
      uniforms: {
        uRes: { value: new Vector2(1, 1) },
        uTime: { value: 0 },
        uVig: { value: 0.6 },
        uGrain: { value: 0.03 },
        uShade: { value: 0 },
        uScrim: { value: 0 },
        uEdge: { value: 0 },
        uBand: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: OVERLAY_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      toneMapped: false,
    });
    const compScene = new Scene();
    const compMesh = new Mesh(tri, composite);
    compMesh.frustumCulled = false;
    compScene.add(compMesh);
    const overScene = new Scene();
    const overMesh = new Mesh(tri, overlay);
    overMesh.frustumCulled = false;
    overScene.add(overMesh);
    // One mesh per pass, each in its own scene, so nothing is swapped or allocated while rendering.
    const [preScene, downScene, upScene] = [pre, down, up].map((m) => {
      const s = new Scene();
      const mesh = new Mesh(tri, m);
      mesh.frustumCulled = false;
      s.add(mesh);
      return s;
    });
    return { rt, tri, cam, composite, overlay, compScene, overScene, bloom, pre, down, up, preScene, downScene, upScene };
  }, [get]);

  useEffect(() => {
    const w = Math.max(1, Math.floor(size.width * dpr));
    const h = Math.max(1, Math.floor(size.height * dpr));
    // MSAA cost scales with pixel count; at high DPR the extra density already antialiases.
    const samples = dpr > 1.6 ? 0 : dpr > 1.2 ? 2 : 4;
    if (get().gl.capabilities.isWebGL2) setSamples(res.rt, samples);
    if (post) {
      res.rt.setSize(w, h);
      res.bloom.forEach((b, i) => b.setSize(Math.max(1, Math.ceil(w / (4 << i))), Math.max(1, Math.ceil(h / (4 << i)))));
    }
    (res.composite.uniforms.uRes.value as Vector2).set(w, h);
    (res.overlay.uniforms.uRes.value as Vector2).set(w, h);
  }, [post, res, size, dpr, get]);

  // Compile the composite / overlay programs before they are first needed.
  useEffect(() => {
    const { gl } = get();
    gl.compileAsync(post ? res.compScene : res.overScene, res.cam).catch(() => {});
    if (!post) return;
    // The bloom passes draw into their own targets: compile that variant.
    const prev = gl.getRenderTarget();
    gl.setRenderTarget(res.bloom[0]);
    for (const s of [res.preScene, res.downScene, res.upScene]) gl.compileAsync(s, res.cam).catch(() => {});
    gl.setRenderTarget(prev);
  }, [get, res, post]);

  useEffect(
    () => () => {
      res.rt.dispose();
      res.bloom.forEach((b) => b.dispose());
      res.pre.dispose();
      res.down.dispose();
      res.up.dispose();
      res.tri.dispose();
      res.composite.dispose();
      res.overlay.dispose();
    },
    [res],
  );

  // Planar floor reflection (high tier only): one small extra scene pass, skipped in macro shots.
  const reflection = useMemo(() => (reflect ? createReflection(get().gl) : null), [reflect, get]);
  useEffect(() => () => reflection?.dispose(), [reflection]);

  const resRef = useRef(res);
  useEffect(() => {
    resRef.current = res;
  }, [res]);

  useFrame((state, dt) => {
    const { scene, camera, gl } = state;
    const res = resRef.current;
    const t = state.clock.elapsedTime;
    gl.toneMappingExposure = look.exposure;
    if (reflection) {
      const w = Math.floor(state.size.width * state.viewport.dpr);
      const h = Math.floor(state.size.height * state.viewport.dpr);
      reflection.render(scene, camera as PerspectiveCamera, w, h, Math.min(dt, 0.1));
    }
    if (post) {
      const u = res.composite.uniforms;
      u.uTime.value = t;
      u.uDof.value = look.dof;
      u.uVig.value = look.vignette;
      u.uShade.value = look.shade;
      u.uScrim.value = look.scrim;
      u.uEdge.value = look.scrimEdge;
      u.uBand.value = look.band;
      u.uBloom.value = 0.45 * look.bloom;
      (u.uFocus.value as Vector2).set(look.focusX, look.focusY);
      u.uGrain.value = 0.028 * Math.min(1, look.exposure * 2);
      gl.setRenderTarget(res.rt);
      gl.clear();
      gl.render(scene, camera);
      renderBloom(gl, res);
      gl.setRenderTarget(null);
      gl.render(res.compScene, res.cam);
    } else {
      const u = res.overlay.uniforms;
      u.uTime.value = t;
      u.uVig.value = Math.min(1, look.vignette + look.dof * 0.25);
      u.uShade.value = look.shade;
      u.uScrim.value = look.scrim * 0.8;
      u.uEdge.value = look.scrimEdge;
      u.uBand.value = look.band;
      u.uGrain.value = 0.028 * Math.min(1, look.exposure * 2);
      gl.render(scene, camera);
      const auto = gl.autoClear;
      gl.autoClear = false;
      gl.render(res.overScene, res.cam);
      gl.autoClear = auto;
    }
  }, 1);

  return null;
}
