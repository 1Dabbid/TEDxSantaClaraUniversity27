import { AdditiveBlending, Color, DoubleSide, Mesh, PMREMGenerator, PlaneGeometry, Quaternion, Scene, ShaderMaterial, Vector3, type Texture, type WebGLRenderer } from 'three';
import { MIC_AXIS, VIEW_AZ } from './layout';

/**
 * Procedural studio environment: a black void with a few softboxes, the way product films light
 * machined metal. Every box is graduated (bright in the middle, fading to nothing at its edges), so a
 * turned barrel shows one long clean gradient instead of a burnt streak, and none is so bright that
 * black metal under it goes as white as the etched letters. Rendered once into a PMREM. No HDR download.
 */
type Box = {
  /** Room boxes: position (m) round the microphone, turned with the camera axis, facing the middle. */
  pos?: [number, number, number];
  /** Barrel boxes: angle (radians) round the microphone's axis from the camera, 8 m out, along the axis. It shows on the barrel at half this angle from the middle. */
  barrel?: number;
  /** Width and height (m). */
  size: [number, number];
  intensity: number;
  color?: string;
  /** Fall-off of each half (0 = hard edge .. 1 = fades from the very middle): the two sides across, then along. */
  soft?: [number, number, number];
};

/** Direction towards the camera of the hero and the engraving macro. */
const TO_CAMERA = new Vector3(Math.sin(VIEW_AZ), 0.05, Math.cos(VIEW_AZ)).normalize();
/** The room boxes were placed for a camera heading of 0.44 rad: turn them with the camera axis. */
const ROOM_TURN = VIEW_AZ - 0.44;

const BOXES: Box[] = [
  // The key softbox: one clear peak down the lit side of the barrel, inside a wide dim skirt that falls away long on both sides.
  { barrel: 1.02, size: [3, 15], intensity: 8, soft: [1, 1, 0.5] },
  { barrel: 0.85, size: [8.5, 15], intensity: 2.6, soft: [1, 1, 0.5] },
  // Along the outside of it, a thin bright strip: the one crisp line down the coat, clear of the letters' first words.
  { barrel: 1.36, size: [0.5, 15], intensity: 2.5, soft: [0.7, 0.7, 0.4] },
  // Two cool boxes draw the shadow side of the barrel: a soft dim sheen across it, and its outline.
  { barrel: -1.55, size: [3.2, 15], intensity: 1.5, color: '#d7e2fb', soft: [1, 1, 0.5] },
  { barrel: -2.45, size: [2.2, 15], intensity: 2.2, color: '#e6edfb', soft: [0.8, 0.8, 0.5] },
  // A very dim wall behind the camera: black metal hardly shows it, bare etched metal does, so the
  // fine print stays legible between the two boxes.
  { barrel: -0.35, size: [15, 15], intensity: 0.2, soft: [1, 1, 1] },
  // Long overhead softbox: narrow and dim, because the flat top of the stand's base mirrors it whole
  { pos: [0, 9, 0], size: [3.5, 14], intensity: 1.2, soft: [0.7, 0.7, 0.6] },
  // Tall rim boxes behind left and right
  { pos: [-6, 1.5, -6], size: [1.4, 10], intensity: 9, soft: [0.9, 0.9, 0.6] },
  { pos: [6.5, 2, -4.5], size: [1.2, 10], intensity: 8, soft: [0.9, 0.9, 0.6] },
  // A broad dim one behind: hardly on the microphone, it keeps the dark seats across the room from going black.
  { pos: [0, 3, -9], size: [14, 9], intensity: 1.6, soft: [1, 1, 1] },
  // Side kicker, cool
  { pos: [9, 3, 2], size: [1.4, 7], intensity: 1.6, color: '#dfe8ff', soft: [1, 1, 0.8] },
  // Warm kicker, opposite
  { pos: [-9, 4, 3], size: [1.6, 6], intensity: 0.9, color: '#ffe9d6', soft: [1, 1, 0.8] },
];

function boxMaterial(b: Box) {
  return new ShaderMaterial({
    uniforms: { uColor: { value: new Color(b.color ?? '#ffffff').multiplyScalar(b.intensity) }, uSoft: { value: new Vector3(...(b.soft ?? [1, 1, 1])) } },
    vertexShader: /* glsl */ `
      varying vec2 vP;
      void main() { vP = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform vec3 uSoft;
      varying vec2 vP;
      float edge(float x, float soft) { return 1.0 - smoothstep(1.0 - soft, 1.0, abs(x)); }
      void main() { gl_FragColor = vec4(uColor * edge(vP.x, vP.x < 0.0 ? uSoft.x : uSoft.y) * edge(vP.y, uSoft.z), 1.0); }`,
    blending: AdditiveBlending,
    depthTest: false,
    side: DoubleSide,
    toneMapped: false,
  });
}

export function createStudioEnvironment(gl: WebGLRenderer): Texture {
  const scene = new Scene();
  scene.background = new Color('#000000');
  const geo = new PlaneGeometry(1, 1);
  const meshes: Mesh[] = [];
  for (const b of BOXES) {
    const m = new Mesh(geo, boxMaterial(b));
    m.scale.set(b.size[0], b.size[1], 1);
    if (b.barrel !== undefined) {
      m.position.copy(TO_CAMERA).applyQuaternion(new Quaternion().setFromAxisAngle(MIC_AXIS, b.barrel)).multiplyScalar(8);
      m.up.copy(MIC_AXIS);
      m.lookAt(0, 0, 0);
    } else {
      m.position.set(...(b.pos ?? [0, 9, 0])).applyAxisAngle(new Vector3(0, 1, 0), ROOM_TURN);
      m.lookAt(0, 1, 0);
    }
    scene.add(m);
    meshes.push(m);
  }
  const pmrem = new PMREMGenerator(gl);
  const rt = pmrem.fromScene(scene, 0, 0.1, 50);
  pmrem.dispose();
  geo.dispose();
  for (const m of meshes) (m.material as ShaderMaterial).dispose();
  return rt.texture;
}
