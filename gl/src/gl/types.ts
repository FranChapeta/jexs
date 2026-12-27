/**
 * GL engine type definitions.
 */

import { EntityStore, type EntrySkin, type TextureWrap } from "@jexs/physics";
import { Context } from "@jexs/core";
import type { MsdfFont } from "./msdfText.js";
import type { EquirectSkyProgram } from "./skybox.js";
import type { FlatBatch } from "./flatBatch.js";
import type { FlatPass } from "./flatPass.js";
import type { ScenePass } from "./scenePass.js";
import type { DepthPrograms } from "./depthPass.js";
import type { DrawnPart } from "./depthMaps.js";
import type { Looks } from "./looks.js";
import type { MeshPool } from "./meshPool.js";
import type { MultiDraw } from "./multiDraw.js";
import type { RowTable } from "./rowTable.js";
import type { PassTimer } from "./passTimer.js";
import type { SsaoPass } from "./ssao.js";
import type { Eye } from "./levels.js";
import type { Culling } from "./culling.js";
import type { BoneTable } from "./boneTable.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** Compiles and links a program, or returns null when it can't. */
export type CreateProgram = (gl: WebGL2RenderingContext, vert: string, frag: string) => WebGLProgram | null;

/** Buffers with vertices, of one shape or of all in a page of `MeshPool`. */
export interface Layout {
  vbo: WebGLBuffer | null;
  stride: number;          // how many bytes each vertex takes, see `bindVertices`
  ibo: WebGLBuffer | null; // index buffer when they are indexed
  /** How they are read, made when they are first drawn, and which copy it has as the first. */
  vao: WebGLVertexArrayObject | null;
  first: number;
  /** For a shape that bends, the bones each vertex follows and how much, four short whole numbers of each. */
  follows?: WebGLBuffer;
}

/** Vertices on the card: those of a built-in shape, of an entity's own, or of a mesh. */
export interface GpuShape {
  layout: Layout;
  firstVertex: number;     // where its own start in the buffers
  vertCount: number;       // for drawArrays
  firstIndex: number;
  indexCount: number;      // for drawElements
  indexType: number;       // gl.UNSIGNED_SHORT or gl.UNSIGNED_INT
}

/**
 * GPU-side handle for an imported mesh. Stored on `MeshEntry.gpu` (typed as `unknown`
 * in the env-agnostic physics package) and cast on read here in the GL layer.
 */
export interface GpuMesh extends GpuShape {
  texture?: string;        // name of the material's own texture
  normalMap?: string;      // and of its normal map
  normalScale?: number;
  glow?: [number, number, number]; // the light it gives off, in linear light
  glowMap?: string;
  roughness?: number;      // as the scene's `shininess` says when absent
  metalness: number;
  surfaceMap?: string;     // what the two are multiplied by: its green and its blue
  color: [number, number, number, number]; // the material's own, as the screen shows it
  alphaCutoff?: number;    // what of its texture isn't there, see `MeshMaterial`
  doubleSided?: boolean;   // whether the back of its triangles is drawn too
  versions?: MeshVersions;
  skin?: EntrySkin;
}

/** What a mesh can be drawn as: itself, or simpler versions, which are other meshes or have its vertices and indices of their own. */
export interface MeshVersions {
  /** The mesh, and then each version simpler than the one before it. */
  meshes: GpuMesh[];
  /** How far each is from the mesh, in the units of its positions. For other meshes, the view's height over how tall it is where each starts. */
  errors: number[];
  /** Whether they are other meshes. */
  given: boolean;
  /** How many entities each would do for in this frame, and all of them together. */
  copies: number[];
  picked: number;
  /** Which is drawn for those: another one where they are too few for a draw of their own. */
  drawn: number[];
}

/** Things by name that tell how often any of them has changed, for what goes by them to be found again. */
export class CountedMap<T> extends Map<string, T> {
  changes = 0;

  override set(name: string, value: T): this {
    this.changes++;
    return super.set(name, value);
  }

  override delete(name: string): boolean {
    this.changes++;
    return super.delete(name);
  }
}

/** A program made by `glShader`, and where the uniforms it is given are. */
export interface CustomShader {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  aPosition: number;
  /** The same for meshes that bend, made when one is first drawn with it. Null where it can't be. */
  bent?: CustomShader | null;
  /** Makes that. */
  makeBent?: () => CustomShader | null;
}

export interface GlCamera {
  /** The size of its picture in pixels, for a camera with a name. Null for the canvas's. */
  size: [number, number] | null;
  x: number;
  y: number;
  zoom: number;
  rotation: number;
  follow: string | null;
  shake: number;
  shakeDuration: number;
  shakeDecay: number;
  shakeElapsed: number;
  shakeX: number;
  shakeY: number;
  shakeAngle: number;
  // Trauma-based shake (Vlambeer-style): offset = maxShake * trauma^2
  trauma: number;
  traumaDecay: number;    // trauma units lost per second (default 1)
  maxShake: number;       // max offset in pixels (default 10)
  maxShakeAngle: number;  // max rotational shake in degrees (default 3)
  // 3D camera fields
  z: number;
  ortho: boolean;
  fov: number;        // degrees, or how tall the view is in ortho
  near: number;
  far: number;
  lookAt: [number, number, number];
  up: [number, number, number];
  // FPS/TPS orbit camera (used with follow)
  pitch: number;
  yaw: number;
  followMode: "fps" | "tps" | null;
  followOffsetZ: number;  // eye-height offset above entity center
  tpsDistance: number;     // distance behind entity in TPS mode
  tpsHeight: number;      // height offset above entity in TPS mode
}

/** The directional lights, and the point and spot lights that reach into the view, as the 3D shaders read them, see `lightCells.ts`. */
export interface SceneLights {
  /** 12 numbers each: where it is and how far it reaches, its color in linear light and the cosine of its cone (-2 without one), which way it points, and 1 more than the tile its shadows are in (0 without one). */
  data: Float32Array;
  count: number;
  /** For each cell of the view, where its lights start in the lists times 512, plus how many it has. The lists follow, a byte for each light. */
  cells: Uint32Array;
  /** How much of `cells` is in use. */
  used: number;
  /** What a distance along the view, or its logarithm, is multiplied by and what is added to give its slice of cells, and 1 in ortho. */
  slices: [number, number, number];
  dataTex: WebGLTexture | null;
  cellsTex: WebGLTexture | null;
  /** How many rows `cellsTex` has. */
  rows: number;
  shadows: LightShadows;
  /** How many directional lights are on. One that casts shadows is the first. */
  suns: number;
  /** The way each of them shines, as a unit vector. The first is straight down where there is none, for shaders that read it to have one. */
  sunDirs: Float32Array;
  /** Their colors in linear light. */
  sunColors: Float32Array;
}

/** The shadows of point and spot lights, each light's in a tile of one picture, see `lightShadows.ts`. */
export interface LightShadows {
  /** The tiles in use, that of the most important light first. */
  used: number[];
  /** How many tiles there are across, and as many up: 0 until a light casts shadows. */
  across: number;
  /** What each tile shows, as a view and projection matrix. */
  views: Float32Array;
  /** 4 numbers each: its corner and its size in the picture, from 0 to 1, and how wide a pixel of it is at a distance of 1 from the light. */
  tiles: Float32Array;
  /** What is in each tile, in use or not. */
  drawn: DrawnPart[];
  tex: WebGLTexture | null;
  /** How many pixels wide `tex` is: 1 until a light casts shadows. */
  size: number;
  fbo: WebGLFramebuffer | null;
}

/** A picture that is loaded. */
export interface TextureInfo {
  tex: WebGLTexture;
  w: number;
  h: number;
  float?: boolean;
  /** Whether it can be seen through anywhere. Only looked at where it matters. */
  clear?: boolean;
  /** Whether its file says that no part of it can be. */
  solid?: boolean;
  /** What `keepCoverage` made its smaller copies for. */
  cutoff?: number;
  /** Whether it is drawn anew in place, as a camera's is. */
  live?: boolean;
  /** Whether it may be compressed once it is known what it is for, and isn't yet. */
  loose?: boolean;
  compressed?: boolean;
  /** How it goes on past its edges, across and down. It is clamped when absent. */
  wrap?: TextureWrap[];
}

/** What a frame is drawn to: the canvas, a snapshot or the picture of a camera. */
export interface FrameTarget {
  /** Null for the canvas. */
  fbo: WebGLFramebuffer | null;
  width: number;
  height: number;
  /** Whether there is nothing behind the scene, neither a color nor a sky. */
  transparent: boolean;
  /** Whether it has the effects of the canvas. */
  effects: boolean;
}

/** A framebuffer with several samples for each pixel, see `createSceneFBO`. */
export interface SceneFBO {
  fbo: WebGLFramebuffer;
  color: WebGLRenderbuffer;
  depth: WebGLRenderbuffer;
}

/** See `outlines.ts`: what marks the entities, and the two passes that make a line of that. */
export interface OutlinePasses {
  mark: DepthPrograms;
  rows: WebGLProgram;
  line: WebGLProgram;
}

/** What a camera with a name draws into: the scene, that with one sample for each pixel, and that the right way up for entities to show. */
export interface CameraPicture {
  width: number;
  height: number;
  scene: SceneFBO;
  flat: { fbo: WebGLFramebuffer; tex: WebGLTexture };
  shown: { fbo: WebGLFramebuffer; tex: WebGLTexture };
}

export interface GlInstance {
  canvas: HTMLCanvasElement;
  target: FrameTarget;
  gl: WebGL2RenderingContext;
  /** How many samples each pixel of the canvas has, 0 without `antialias`. Asking the card has it finish all it was given first. */
  samples: number;
  // Default program (color + optional texture)
  program: WebGLProgram;
  store: EntityStore;
  clearColor: [number, number, number, number];
  rafId: number | null;
  /** Set when it is torn down, for what still finishes later not to draw it over the next one. */
  destroyed: boolean;
  dirty: boolean;
  /** Whether physics has stepped since the last frame. */
  stepped: boolean;
  /** What the clock of the store was once the last frame was drawn, and how far between two steps that was. */
  drawnClock: number;
  drawnAlpha: number;
  /** Whether what was drawn last changes with time: a frame animation, or a shader that reads `u_time`. */
  playing: boolean;
  // Default program uniforms/attribs
  uTransform: WebGLUniformLocation;
  uProjection: WebGLUniformLocation;
  uColor: WebGLUniformLocation;
  uUvRect: WebGLUniformLocation;
  uUseTexture: WebGLUniformLocation;
  uPointSize: WebGLUniformLocation;
  uTexture: WebGLUniformLocation;
  aPosition: number;
  resizeObserver: ResizeObserver | null;
  onFrame: unknown;
  frameContext: Context | null;
  frameLoopContext: Context | null;  // pre-allocated context for onFrame (avoids spread per frame)
  onFrameRunning: boolean;
  onFramePending: boolean;
  onFrameDeferred: boolean;          // waiting for the browser to paint and handle input
  onFrameLatestTime: number;
  onFrameLatestDelta: number;
  onFrameLastDuration: number;
  onFrameBudgetMs: number;
  lastTime: number;
  fit: string;
  vpOffsetX: number;
  vpOffsetY: number;
  vpWidth: number;
  vpHeight: number;
  /** The size of the canvas on the page, in pixels of the screen. */
  pageWidth: number;
  pageHeight: number;
  /** The most lines to draw, or 0 for as many as the page has, and the share of them that is drawn. */
  resolution: number;
  renderScale: number;
  /** What the distances are multiplied by at which entities are left out, and drawn as simpler meshes. */
  distanceScale: number;
  /** How tall the view on the canvas is on the page. Blurs and lines have their size in the pixels of that, whatever is drawn to. */
  canvasViewHeight: number;
  /** The camera the scene is drawn through: the canvas's, except while another draws. */
  camera: GlCamera;
  /** The cameras with a name, and the pictures of those that were drawn. */
  cameras: Map<string, GlCamera>;
  pictures: Map<string, CameraPicture>;
  textures: CountedMap<TextureInfo>;
  loading: Set<string>; // names of the mesh textures on their way
  textCache: Map<string, { tex: WebGLTexture; w: number; h: number }>;
  atlases: Map<string, { texture: string; frames: [number, number, number, number][] }>;
  tilemaps: Map<string, { vbo: WebGLBuffer; tiles: number; textureName: string; z: number; dirty: boolean; data: number[][]; atlas: string; tileW: number; tileH: number }>;
  shaders: CountedMap<CustomShader>;
  /** How often a mesh was put on the card, taken off it or given simpler versions. */
  meshChanges: number;
  /** Registered MSDF fonts (atlas texture + parsed metrics), keyed by glFont name.
   *  glText with `font` matching a key renders via the MSDF path (crisp at any
   *  scale); any other font string falls back to the canvas texture (Tier 1). */
  msdfFonts: CountedMap<{ font: MsdfFont; tex: WebGLTexture; w: number; h: number }>;
  /** Active equirectangular env backdrop: a registered `textures` entry (LDR
   *  panorama OR float HDR) drawn as a skybox sampled by view direction, plus its
   *  draw settings. Null = use the `skyTop`/`skyBottom` gradient sky instead. Set
   *  via the `skybox` field on `glInit`/`glCamera`; the env map is just a
   *  texture, not a separate concept. */
  envSky: { texture: string; intensity: number; rotation: number } | null;
  /** Lazily-built equirect skybox program (view-direction sampled). */
  envSkyProg: EquirectSkyProgram | null;
  // Performance metrics
  metrics: boolean;
  metricsEl: HTMLDivElement | null;
  metricsFrames: number;
  metricsTime: number;
  metricsFps: number;
  metricsDrawCalls: number;
  /** Only with `metrics`. */
  passTimer: PassTimer | null;
  /** Draws flat entities, trails and tilemaps. */
  batch: FlatBatch;
  /** Draws what is flat: a scene in 2D, and MSDF text over one in 3D. */
  flatPass: FlatPass;
  /** Draws the entities of a scene in 3D. Null in 2D, and where its programs couldn't be made. */
  scenePass: ScenePass | null;
  // Post-processing (lazily allocated)
  /** What the scene is drawn into when there are post effects, or for a snapshot, with as many samples for each pixel as the canvas has. */
  fboScene: SceneFBO | null;
  /** What entities with an outline are marked in. Its depth is that of `fboScene`. */
  fboMask: SceneFBO | null;
  /** What the scene is being drawn into: that, or the target itself. */
  drawnTo: WebGLFramebuffer | null;
  fboA: WebGLFramebuffer | null;
  fboTexA: WebGLTexture | null;
  fboB: WebGLFramebuffer | null;
  fboTexB: WebGLTexture | null;
  fboWidth: number;
  fboHeight: number;
  snapshotProg: WebGLProgram | null;
  /** The programs of `drawOutlines`, made when an entity first has one. */
  outlinePasses: OutlinePasses | null;
  postProg: WebGLProgram | null;
  postLocs: { uTexture: WebGLUniformLocation; uOpacity: WebGLUniformLocation; aPosition: number } | null;
  blurProg: WebGLProgram | null;
  blurLocs: { uTexture: WebGLUniformLocation; uDirection: WebGLUniformLocation; uReads: WebGLUniformLocation; aPosition: number } | null;
  postQuadBuf: WebGLBuffer | null;
  blur: { radius: number } | null;
  transition: { type: "fade"; duration: number; elapsed: number } | null;
  tweens: GlTween[];
  // 3D mode
  mode3d: boolean;
  /** The rows of the store on the card. */
  rowTable: RowTable;
  /** What each entity is drawn as in 3D. */
  looks: Looks;
  /** The shapes drawn so far, by their vertices: built-in ones, and those that entities in 3D have of their own. */
  shapes: Map<Float32Array, GpuShape>;
  /** The copies that are drawn next, see `packCopy`. */
  copyBuf: WebGLBuffer;
  /** Draws different meshes with one call, those that `meshPool` has together. Null where the browser can't, and in 2D. */
  multiDraw: MultiDraw | null;
  meshPool: MeshPool | null;
  /** The sphere around each entity: its center and radius, 4 numbers for every slot. A hidden one has a radius of -Infinity. */
  spheres: Float32Array;
  /** How far along the view each slot's entity is in 3D this frame, Infinity when it isn't seen, be it out of view, hidden or only casting a shadow. */
  distances: Float32Array;
  /** Where the bones of meshes that bend have their vertices. */
  bones: BoneTable;
  /** Which version of its mesh would do for each entity, by its place among the `versions` of that. */
  levels: Uint8Array;
  /** How much of each entity is gone for the camera as it is too far away, all of it at 1. */
  gone: Float32Array;
  /** The cameras that the scene is drawn through in this frame. */
  eyes: Eye[];
  ambientColor: [number, number, number];
  ambient: number;
  shininess: number;
  /** The lights in view. */
  lights: SceneLights;
  lightSlots: number[];         // cached slots of entities with type "light"
  lightsDirty: boolean;         // rebuild lightSlots on next frame
  // Skybox gradient
  skyboxProg: WebGLProgram | null;
  skyboxLocs: { aPosition: number; uSkyTop: WebGLUniformLocation; uSkyBottom: WebGLUniformLocation; uSunPos: WebGLUniformLocation; uAspect: WebGLUniformLocation } | null;
  skyboxBuf: WebGLBuffer | null;
  skyTop: [number, number, number] | null;
  skyBottom: [number, number, number] | null;
  // Fog
  fogColor: [number, number, number];
  fogNear: number;
  fogFar: number;
  // FXAA
  fxaa: boolean;
  fxaaProg: WebGLProgram | null;
  fxaaLocs: { uTexture: WebGLUniformLocation; uTexelSize: WebGLUniformLocation; aPosition: number } | null;
  // Bloom
  bloom: { threshold: number; intensity: number; radius: number } | null;
  bloomBrightProg: WebGLProgram | null;
  bloomBrightLocs: { uTexture: WebGLUniformLocation; uTexelSize: WebGLUniformLocation; uThreshold: WebGLUniformLocation; aPosition: number } | null;
  bloomCompProg: WebGLProgram | null;
  bloomCompLocs: { uTexture: WebGLUniformLocation; uBloom: WebGLUniformLocation; uIntensity: WebGLUniformLocation; aPosition: number } | null;
  /** The two that the glow is blurred in, half as wide and tall as the others. There are none until there is bloom. */
  bloomFbos: { fbo: WebGLFramebuffer; tex: WebGLTexture }[];
  // Trails
  trails: Map<string, GlTrail>;
  // GPU Particle emitters
  gpuParticles: Map<string, GpuParticleEmitter>;
  gpuParticleProg: WebGLProgram | null;
  gpuParticleLocs: {
    aCorner: number;
    aPosLife: number;
    aVelSize: number;
    aColorStart: number;
    aColorEnd: number;
    uProjection: WebGLUniformLocation;
    uView: WebGLUniformLocation;
    uEyePos: WebGLUniformLocation;
    uTime: WebGLUniformLocation;
    uGravity: WebGLUniformLocation;
    uLifetime: WebGLUniformLocation;
    uTexture: WebGLUniformLocation;
    uUseTexture: WebGLUniformLocation;
  } | null;
  gpuParticleQuadBuf: WebGLBuffer | null;
  // Shadow mapping (cascaded, 3 cascades)
  /** How the shadows of the first directional light look, null when it casts none. */
  shadow: { resolution: number; bias: number; softness: number; far: number } | null;
  shadowCascadeSplits: Float32Array;
  shadowFbo: WebGLFramebuffer | null;
  shadowTex: WebGLTexture | null;
  /** The resolution it was made for. */
  shadowSize: number;
  /** What is in it, for each cascade. */
  shadowDrawn: DrawnPart[];
  /** What draws them, once there are any, where the card can't clamp depth. */
  clampedPrograms: DepthPrograms | null;
  /** What draws all other depth: for shadows, SSAO and finding what is hidden. */
  depthPrograms: DepthPrograms;
  /** What to enable for the card to clamp depth, or undefined where it can't. */
  shadowClamp?: number;
  /** Light view-projection matrix (computed per frame, used by both shadow pass and main pass). */
  shadowLightVP: Float32Array;
  /** How the occlusion looks, null without any, and what works it out, made when it is first asked for. */
  ssao: { radius: number; bias: number; intensity: number } | null;
  ssaoPass: SsaoPass | null;
  /** Leaves out what is hidden in a scene in 3D, unless told not to. */
  culling: Culling | null;
}

export interface GlTrail {
  entityId: string;
  length: number;        // max points in ring buffer
  width: number;
  color: [number, number, number, number];
  points: Float32Array;  // ring buffer: [x, y] * length
  head: number;          // next write index
  count: number;         // current number of valid points
}

export interface GlTween {
  id: string;
  fields: number[];        // F_X, F_Y, etc.
  starts: number[];        // start values
  ends: number[];          // target values
  /** For one that turns, half the angle in radians between its rotations, which go around at an even speed. Without it each field goes straight to its value. */
  turn?: number;
  duration: number;
  elapsed: number;
  easing: (t: number) => number;
  /** Settles the `glTween` step: on completion, when a newer tween takes over
   *  all of its fields, or when the scene is destroyed. */
  done: () => void;
}

export interface GpuParticleEmitter {
  id: string;
  maxParticles: number;
  lifetime: number;
  gravity: [number, number, number];
  /** Ring buffer write head (next slot to emit into). */
  head: number;
  /** When it last emitted, in seconds, -Infinity before it has. */
  lastEmit: number;
  /** Emitted once, and is removed with its last particle. */
  burst: boolean;
  /** Instance data: 16 floats per particle (posLife, velSize, colorStart, colorEnd). */
  data: Float32Array;
  vbo: WebGLBuffer;
  /** Emitter origin (updated each emit call). */
  x: number; y: number; z: number;
  speed: number;
  spread: number;
  dirX: number; dirY: number; dirZ: number;
  size: number; sizeEnd: number;
  color: [number, number, number, number];
  colorEnd: [number, number, number, number];
  /** Whether to continuously emit. */
  continuous: boolean;
  rate: number;         // particles per second
  accumulator: number;  // fractional particle accumulator
  texture: string | null;
  blend: "additive" | "normal";
}
