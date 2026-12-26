/**
 * GL engine type definitions.
 */

import { EntityStore, type Bounds } from "@jexs/physics";
import { Context } from "@jexs/core";
import type { MsdfFont } from "./msdfText.js";
import type { EquirectSkyProgram } from "./skybox.js";
import type { FlatBatch } from "./flatBatch.js";
import type { FlatPass } from "./flatPass.js";
import type { ScenePass } from "./scenePass.js";
import type { DepthPass } from "./depthPass.js";
import type { Casters, DrawnPart } from "./depthMaps.js";
import type { PassTimer } from "./passTimer.js";

// ─── Types ──────────────────────────────────────────────────────────────────

/** Compiles and links a program, or returns null when it can't. */
export type CreateProgram = (gl: WebGL2RenderingContext, vert: string, frag: string) => WebGLProgram | null;

/**
 * GPU-side handle for an imported mesh. Stored on `MeshEntry.gpu` (typed as `unknown`
 * in the env-agnostic physics package) and cast on read here in the GL layer.
 */
export interface GpuMesh {
  vbo: WebGLBuffer;        // interleaved pos3 + normal3 + uv2 (Float32Array layout)
  ibo: WebGLBuffer | null; // index buffer when the mesh is indexed
  vertCount: number;       // for drawArrays
  indexCount: number;      // for drawElements
  indexType: number;       // gl.UNSIGNED_SHORT or gl.UNSIGNED_INT
  hasUvs: boolean;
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
}

/** A program made by `glShader`, and where the uniforms it is given are. */
export interface CustomShader {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  aPosition: number;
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
  pass: DepthPass | null;
}

/** A picture that is loaded. */
export interface TextureInfo {
  tex: WebGLTexture;
  w: number;
  h: number;
  float?: boolean;
  /** Whether it can be seen through anywhere. Only looked at where it matters. */
  clear?: boolean;
  /** What `keepCoverage` made its smaller copies for. */
  cutoff?: number;
  /** Whether it is drawn anew in place, as a camera's is. */
  live?: boolean;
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
  mark: DepthPass;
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
  // Default program (color + optional texture)
  program: WebGLProgram;
  positionBuf: WebGLBuffer;
  store: EntityStore;
  clearColor: [number, number, number, number];
  rafId: number | null;
  /** Set when it is torn down, for what still finishes later not to draw it over the next one. */
  destroyed: boolean;
  dirty: boolean;
  /** Whether physics has stepped since the last frame, which may have moved something. */
  stepped: boolean;
  /** Whether what was drawn last changes with time: a frame animation, or a shader that reads `u_time`. */
  playing: boolean;
  // Default program uniforms/attribs
  uTransform: WebGLUniformLocation;
  uProjection: WebGLUniformLocation;
  uColor: WebGLUniformLocation;
  uUvRect: WebGLUniformLocation;
  uUseTexture: WebGLUniformLocation;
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
  /** How tall the view on the canvas is. A blur has its size in the pixels of that, whatever is drawn to. */
  canvasViewHeight: number;
  /** The camera the scene is drawn through: the canvas's, except while another draws. */
  camera: GlCamera;
  /** The cameras with a name, and the pictures of those that were drawn. */
  cameras: Map<string, GlCamera>;
  pictures: Map<string, CameraPicture>;
  textures: Map<string, TextureInfo>;
  loading: Set<string>; // names of the mesh textures on their way
  textCache: Map<string, { tex: WebGLTexture; w: number; h: number }>;
  atlases: Map<string, { texture: string; frames: [number, number, number, number][] }>;
  tilemaps: Map<string, { vbo: WebGLBuffer; vertCount: number; textureName: string; z: number; dirty: boolean; data: number[][]; atlas: string; tileW: number; tileH: number }>;
  shaders: Map<string, CustomShader>;
  /** Registered MSDF fonts (atlas texture + parsed metrics), keyed by glFont name.
   *  glText with `font` matching a key renders via the MSDF path (crisp at any
   *  scale); any other font string falls back to the canvas texture (Tier 1). */
  msdfFonts: Map<string, { font: MsdfFont; tex: WebGLTexture; w: number; h: number }>;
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
  /** Draw what is flat, and the entities of a scene in 3D. Each is made for the first frame it is in. */
  flatPass: FlatPass | null;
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
  prog3d: WebGLProgram | null;
  prog3dLocs: {
    aPosition: number;
    aNormal: number;
    aColor: number;
    aUv: number;
    aUseTex: number;
    uEmissive: WebGLUniformLocation;
    uProjection: WebGLUniformLocation;
    uView: WebGLUniformLocation;
    uModel: WebGLUniformLocation;
    uTexture: WebGLUniformLocation;
    uAlphaCutoff: WebGLUniformLocation;
    uSuns: WebGLUniformLocation;
    uSunDirs: WebGLUniformLocation;
    uSunColors: WebGLUniformLocation;
    uEyePos: WebGLUniformLocation;
    uBackward: WebGLUniformLocation;
    uSurface: WebGLUniformLocation;
    uSurfaceMap: WebGLUniformLocation;
    uAmbientColor: WebGLUniformLocation;
    uLights: WebGLUniformLocation;
    uLightCells: WebGLUniformLocation;
    uCellSlices: WebGLUniformLocation;
    uLightShadows: WebGLUniformLocation;
    uTileViews: WebGLUniformLocation;
    uTiles: WebGLUniformLocation;
    uViewRect: WebGLUniformLocation;
    uFogColor: WebGLUniformLocation;
    uFogNear: WebGLUniformLocation;
    uFogFar: WebGLUniformLocation;
    // Shadow uniforms (cascaded)
    uShadowMap: WebGLUniformLocation;
    uLightViewProj: WebGLUniformLocation;
    uCascadeSplits: WebGLUniformLocation;
    uShadowEnabled: WebGLUniformLocation;
    uShadowBias: WebGLUniformLocation;
    uShadowTexelSize: WebGLUniformLocation;
    uShadowSoftness: WebGLUniformLocation;
    // Normal mapping uniforms
    uNormalMap: WebGLUniformLocation;
    uGlowMap: WebGLUniformLocation;
    uNormalMapEnabled: WebGLUniformLocation;
    uNormalScale: WebGLUniformLocation;
    // SSAO uniforms
    uSsaoMap: WebGLUniformLocation;
    uSsaoEnabled: WebGLUniformLocation;
  } | null;
  prog3dBuf: WebGLBuffer | null;
  /** Whether a pixel has the samples it takes for what is cut out by its picture to have smooth edges. */
  smoothCuts: boolean;
  // Instanced 3D rendering
  progInst: WebGLProgram | null;
  progInstLocs: {
    aPosition: number;
    aNormal: number;
    aUv: number;
    aModel0: number;
    aModel1: number;
    aModel2: number;
    aModel3: number;
    aColor: number;
    aUvRect: number;
    aExtra: number;
    uProjection: WebGLUniformLocation;
    uView: WebGLUniformLocation;
    uTexture: WebGLUniformLocation;
    uAlphaCutoff: WebGLUniformLocation;
    uSuns: WebGLUniformLocation;
    uSunDirs: WebGLUniformLocation;
    uSunColors: WebGLUniformLocation;
    uEyePos: WebGLUniformLocation;
    uBackward: WebGLUniformLocation;
    uSurface: WebGLUniformLocation;
    uSurfaceMap: WebGLUniformLocation;
    uSurfaceMapEnabled: WebGLUniformLocation;
    uAmbientColor: WebGLUniformLocation;
    uLights: WebGLUniformLocation;
    uLightCells: WebGLUniformLocation;
    uCellSlices: WebGLUniformLocation;
    uLightShadows: WebGLUniformLocation;
    uTileViews: WebGLUniformLocation;
    uTiles: WebGLUniformLocation;
    uViewRect: WebGLUniformLocation;
    uFogColor: WebGLUniformLocation;
    uFogNear: WebGLUniformLocation;
    uFogFar: WebGLUniformLocation;
    // Shadow uniforms (cascaded)
    uShadowMap: WebGLUniformLocation;
    uLightViewProj: WebGLUniformLocation;
    uCascadeSplits: WebGLUniformLocation;
    uShadowEnabled: WebGLUniformLocation;
    uShadowBias: WebGLUniformLocation;
    uShadowTexelSize: WebGLUniformLocation;
    uShadowSoftness: WebGLUniformLocation;
    // Normal mapping uniforms
    uNormalMap: WebGLUniformLocation;
    uGlow: WebGLUniformLocation;
    uGlowMap: WebGLUniformLocation;
    uGlowMapEnabled: WebGLUniformLocation;
    uNormalMapEnabled: WebGLUniformLocation;
    uNormalScale: WebGLUniformLocation;
    // SSAO uniforms
    uSsaoMap: WebGLUniformLocation;
    uSsaoEnabled: WebGLUniformLocation;
  } | null;
  geoVBOs: Map<Float32Array, WebGLBuffer>;
  instanceBuf: WebGLBuffer | null;
  instanceData: Float32Array;
  /** The model matrix of each visible entity in 3D this frame, 16 numbers for every slot. */
  models: Float32Array;
  /** The sphere around each entity: its center and radius, 4 numbers for every slot. A hidden one has a radius of -Infinity. */
  spheres: Float32Array;
  /** How far along the view each slot's entity is in 3D this frame, Infinity when it isn't seen, be it out of view, hidden or only casting a shadow. */
  distances: Float32Array;
  /** What each slot's matrix and sphere were last worked out from, see `hasMoved`. */
  placed: Float64Array;
  /** The bounds of the mesh each slot had then. */
  placedBounds: (Bounds | undefined)[];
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
  /** What casts shadows, to find what of it changes. */
  casters: Casters;
  shadowPass: DepthPass | null;
  /** What to enable for the card to clamp depth, or undefined where it can't. */
  shadowClamp?: number;
  /** Light view-projection matrix (computed per frame, used by both shadow pass and main pass). */
  shadowLightVP: Float32Array;
  // SSAO (half-resolution, depth-only, bilateral blur — engine-standard)
  ssao: { radius: number; bias: number; intensity: number } | null;
  ssaoDepthFbo: WebGLFramebuffer | null;  // full-res depth pass
  ssaoDepthTex: WebGLTexture | null;
  ssaoDepthRb: WebGLRenderbuffer | null;
  ssaoFbo: WebGLFramebuffer | null;       // half-res SSAO result
  ssaoTex: WebGLTexture | null;
  ssaoBlurFbo: WebGLFramebuffer | null;   // half-res blur result
  ssaoBlurTex: WebGLTexture | null;
  ssaoWidth: number;                      // size of the view the buffers were made for
  ssaoHeight: number;
  ssaoDepthPass: DepthPass | null;
  ssaoProg: WebGLProgram | null;
  ssaoLocs: {
    aPosition: number;
    uDepth: WebGLUniformLocation; uTexelSize: WebGLUniformLocation;
    uRadius: WebGLUniformLocation; uBias: WebGLUniformLocation; uIntensity: WebGLUniformLocation;
    uProjection: WebGLUniformLocation; uFar: WebGLUniformLocation;
  } | null;
  ssaoBlurProg: WebGLProgram | null;
  ssaoBlurLocs: { aPosition: number; uTexture: WebGLUniformLocation; uDepth: WebGLUniformLocation; uTexelSize: WebGLUniformLocation } | null;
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
