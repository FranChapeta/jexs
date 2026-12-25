import { Node, Context, childContext } from "@jexs/core";
import { getResolver, runSteps, toBooleanValue } from "@jexs/core";
import {
  EntityStore,
  STRIDE,
  F_SX, F_SY, F_SZ,
  F_CR, F_CG, F_CB, F_CA,
  F_FLAGS,
  F_U, F_V, F_UW, F_UH, F_OPACITY,
  FLAG_VISIBLE,
  DIRTY_TEXT, DIRTY_VISUAL,
  type EntityMeta,
} from "@jexs/physics";

// ─── Extracted GL modules ────────────────────────────────────────────────────
import type { GlInstance, GpuParticleEmitter } from "../gl/types.js";
export type { GlCamera, GlInstance } from "../gl/types.js";
import { EASINGS, TWEENABLE_KEYS } from "../gl/easing.js";
import { tickTweens, cancelConflictingTweens, settleTweens } from "../gl/tweening.js";
import { setCameraMatrices, updateCameraFollow, updateCameraShake, viewSize } from "../gl/camera.js";
import { PICTURE_SIZE, canvasTarget, createCamera, findPicture, findShown, finishPicture, lookThrough, removePicture } from "../gl/cameras.js";
import { giveUpContext, takeBackContext } from "../gl/context.js";
import { setSceneUniforms, surfaceUniform } from "../gl/lighting.js";
import { collectLights, createLights, uploadLights } from "../gl/lightCells.js";
import { Casters } from "../gl/depthMaps.js";
import { renderLightShadows } from "../gl/lightShadows.js";
import { parseBloom, hasEffects, createFBO, deleteFBOs, ensureFBOs, applyPostProcessing } from "../gl/postProcess.js";
import { deleteOutlinePasses, drawOutlines, findOutlined } from "../gl/outlines.js";
import { PassTimer, type Pass } from "../gl/passTimer.js";
import { SNAPSHOT_FORMATS, encodePicture, findMostPixels, readFrame, sizeSnapshot } from "../gl/snapshot.js";
import { emitGpuParticles, initGpuParticleProgram, renderGpuParticles, hasActiveParticles, removeSpentBursts } from "../gl/particleSystem.js";
import { updateTrails, renderTrails } from "../gl/trails.js";
import { renderShadowPass } from "../gl/shadows.js";
import { initSsao, renderSsaoPass } from "../gl/ssao.js";
import { renderTextTexture } from "../gl/textRendering.js";
import { keepCoverage, smoothFrames, uploadPicture } from "../gl/textures.js";
import { parseMsdfFont, entityTextLayout } from "../gl/msdfText.js";
import { decodeHdr } from "../gl/hdr.js";
import { init3dProgram } from "../gl/setup3d.js";
import {
  upgradeVert, upgradeFrag, readPerCopy,
  VERTEX_ATTRIBS, COPY_ATTRIBS,
  VERT_SRC, FRAG_SRC,
  STRIDE_3D, STRIDE_3D_BYTES,
  INST_STRIDE_BYTES, MESH_STRIDE, MESH_STRIDE_BYTES,
  GPU_PARTICLE_INST_STRIDE,
} from "../gl/shaders.js";
import {
  QUAD_VERTS, TRI_VERTS, CIRCLE_VERTS, CUBE_VERTS, FLAT_SHAPES, flatShape,
} from "../gl/geometry.js";
import { FlatBatch, CORNER } from "../gl/flatBatch.js";
import {
  updateModel, placeModels, entityGeometry, entityDrawMode, isOutline,
  instanceRoom, shapeBuffer, drawCopies, sortNearest, findCutoff,
} from "../gl/entity3d.js";
import {
  mat4Multiply, mat4Invert, unprojectRay,
  bindTex, toScreen,
  _projM, _viewM,
} from "../gl/math.js";
import { initEquirectSky, drawEquirectSky } from "../gl/skybox.js";
import { rayEntity, raycastStore, EntityNode, STORE_SIBLING, MESH_SIBLINGS, buildMeshEntry, type MeshMaterial } from "@jexs/physics";
import type { CameraPicture, CustomShader, FrameTarget, GlCamera, GpuMesh, TextureInfo } from "../gl/types.js";
import { SPACE_DIMS, toVec, type JexsNodeSchema, type JexsPropertySchema } from "@jexs/core";

// ─── Module-level scratch buffers ────────────────────────────────────────────

const _color4 = new Float32Array(4);
const _uv4 = new Float32Array(4);
const WHITE: [number, number, number, number] = [1, 1, 1, 1];
const _xform9 = new Float32Array(9);
/** The geometry of each flat shape in 2D when it is drawn alone. */
const FLAT_VERTS = { circle: CIRCLE_VERTS, triangle: TRI_VERTS, quad: QUAD_VERTS };
const _projCam9 = new Float32Array(9);
const _projBase9 = new Float32Array(9);
// Scratch buffer for non-batchable 3D entity vertex data (grows as needed)
let _singleBuf = new Float32Array(120 * STRIDE_3D); // 120 verts covers circles

// Custom entity vertices (number[]) → Float32Array, keyed by array reference.
// meta.vertices is only ever reassigned wholesale (never mutated in place), so
// reference-keying is a correct invalidation strategy and dedupes shared
// template arrays across entities.
const _customVerts = new WeakMap<number[], Float32Array>();
function customVerts(v: number[]): Float32Array {
  let f = _customVerts.get(v);
  if (!f) { f = new Float32Array(v); _customVerts.set(v, f); }
  return f;
}

/** The canvases `glInit` made itself, for a selector that names a container. */
const _madeCanvases = new WeakSet<HTMLCanvasElement>();

const _pictureNames = new WeakMap<Blob, string>();
let _pictures = 0;

/** What the texture of a mesh's image goes by: its URL, or a name of its own for one that has none. */
function pictureName(picture: string | Blob): string {
  if (typeof picture === "string") return picture;
  let name = _pictureNames.get(picture);
  if (!name) _pictureNames.set(picture, name = `__picture_${_pictures++}`);
  return name;
}

/** Whether an image can be seen through anywhere, looked at 64 by 64 pixels in size. */
function hasClearPart(image: ImageBitmap | HTMLImageElement): boolean {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return false;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, 64, 64);
  const { data } = ctx.getImageData(0, 0, 64, 64);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
}

// Render performance tracing
let _glPerfAccum = { render: 0, onFrame: 0, frames: 0 };
let _glPerfLastLog = 0;

/** Enable verbose GL render logging. */
export let _glDebug = false;

type P = JexsPropertySchema;
/** A 3D position or direction, as the `$v-*` ops take and return one; z is 0 if left out. */
const vec = (description: string): P => ({ $ref: "#/$defs/_point", description });
/** An rgb color, as `$toRgb`, `$lighten` and `$mix` return one. */
const rgb = (description: string): P => ({ $ref: "#/$defs/_color", description });

/** A resolved `_point` as the renderer's `[x, y, z]`, z 0 for a 2D one. */
function vec3(v: unknown): [number, number, number] {
  const [x, y, z] = toVec(v, SPACE_DIMS);
  return [x, y, z ?? 0];
}

/** Ambient light, sky, fog and post-processing: set by `glInit` and changed later by `glCamera`. */
const SCENE_SIBLINGS: Record<string, P> = {
  ambient:      { type: "number", description: "How bright a white surface looks where no other light reaches, from 0 to 1 (default 0.3)." },
  ambientColor: rgb("Ambient light color `[r, g, b]`, each 0 to 1."),
  shininess:    { type: "number", description: "How small and bright the highlights of lit surfaces are (default 32), or 0 for none. An imported model's material says how rough it is instead." },
  skyTop:       rgb("Top color `[r, g, b]` of the procedural sky gradient, drawn when both `skyTop` and `skyBottom` are set."),
  skyBottom:    rgb("Bottom color `[r, g, b]` of the procedural sky gradient."),
  skybox: {
    type: ["string", "object", "boolean"],
    description: "Equirectangular environment sky, drawn in place of the gradient: a texture name loaded with `glTexture`, `{ texture, intensity, rotation }` (defaults 1 and 0), or `false` to remove it.",
  },
  fogColor: rgb("Fog color `[r, g, b]`, each 0 to 1."),
  fogNear:  { type: "number", description: "Distance where fog starts." },
  fogFar:   { type: "number", description: "Distance where fog is total." },
  ortho:    { type: "boolean", description: "Use an orthographic projection instead of a perspective one." },
  fxaa:     { type: "boolean", description: "Apply FXAA, which smooths what is jagged inside surfaces, such as a texture's details, and softens the picture a little. The edges of shapes are smooth without it." },
  bloom: {
    type: ["boolean", "object"],
    description: "Bloom post-processing: `true` for the defaults, or `{ threshold, intensity, radius }` (defaults 0.8, 0.5, 4).",
  },
};


// ─── GlNode ─────────────────────────────────────────────────────────────────

export class GlNode extends Node {
  static schema: JexsNodeSchema = {
      glInit: {
      type: "string",
      output: "null",
      markdownDescription: "Initializes a WebGL canvas, in a browser that supports WebGL2. Pass the CSS selector of a canvas as `glInit`, or of a container to make one in. Once more for the same selector, it starts over with a new scene.\nUse `width`/`height` to set logical size, `clear` for background color, `depth: true` for 3D depth test.\nPass `onFrame` steps to run every animation frame, with `glDelta` (seconds since the last frame) and `glTime` (milliseconds) in context.",
      examples: [
        "{ \"$glInit\": \"#canvas\", \"width\": 800, \"height\": 600, \"clear\": [0, 0, 0, 1], \"onFrame\": [] }",
      ],
      siblings: {
        width: {
          type: "number",
          description: "Logical canvas width in pixels.",
        },
        height: {
          type: "number",
          description: "Logical canvas height in pixels.",
        },
        clear: rgb("Background clear color as `[r, g, b, a]` (default `[0,0,0,1]`)."),
        depth: {
          type: "boolean",
          description: "Enable depth testing for 3D rendering.",
        },
        onFrame: {
          steps: true,
          description: "Steps to run each animation frame, in a scope of their own holding `glTime` (the frame's timestamp, in milliseconds) and `glDelta` (seconds since the last frame). They read the variables of the scope `glInit` ran in as they are each frame; a write that later frames or that scope read needs `$bubble`.",
        },
        virtualWidth:  { type: "number", description: "Width of the coordinate space entities are placed in, scaled to the canvas by `fit` (default: the canvas width)." },
        virtualHeight: { type: "number", description: "Height of the coordinate space entities are placed in (default: the canvas height)." },
        fit: {
          type: "string",
          enum: ["contain", "cover", "stretch"],
          default: "contain",
          description: "How the virtual space scales to the canvas: letterboxed, cropped, or distorted.",
        },
        perspective: { type: "boolean", description: "Render in 3D with a perspective camera." },
        mode3d:      { type: "boolean", description: "Same as `perspective`." },
        cameraZ:     { type: "number", description: "Initial camera Z in 3D (default 5)." },
        fov:         { type: "number", description: "Initial field of view in degrees in 3D (default 60)." },
        budget:      { type: "number", description: "Milliseconds `onFrame` may take; after a frame that ran over, the next run is deferred past rendering and input (default 8)." },
        metrics:     { type: "boolean", description: "Show the frames a second, the entities, the draw calls and how many milliseconds the graphics card takes for a frame and each of its passes, over the canvas. Chrome and Edge tell those times, but not every browser does." },
        resize:      { type: "boolean", default: true, description: "Resize the canvas backing store when its CSS size changes." },
        antialias:   { type: "boolean", default: true, description: "Smooth the edges of shapes. `false` takes less memory and time, for slow devices or hard pixel edges. A `<canvas>` of the page keeps what it was first given until the page is reloaded; one made in a container is new each time." },
        ...SCENE_SIBLINGS,
      },
    },
    glDestroy: {
      output: "null",
      markdownDescription: "Destroys a WebGL instance and releases its GPU resources, textures, and entity store.",
      siblings: { store: STORE_SIBLING },
    },
    glHit: {
      type: "boolean",
      output: "string",
      markdownDescription: "Hit-tests a point against all visible entities (front-to-back). Returns the topmost entity id or `null`.\nTests each entity as the shape it is drawn as, turned as it is, in 2D and in 3D.",
      examples: [
        "{ \"$glHit\": true, \"x\": { \"$var\": \"event.offsetX\" }, \"y\": { \"$var\": \"event.offsetY\" } }",
      ],
      siblings: {
        store: STORE_SIBLING,
        x: {
          type: "number",
          description: "X on the canvas, in CSS pixels from its left edge, as in a pointer event's `offsetX`.",
        },
        y: {
          type: "number",
          description: "Y on the canvas, in CSS pixels from its top edge, as in a pointer event's `offsetY`.",
        },
      },
    },
    glSnapshot: {
      type: "boolean",
      output: { type: "object", $ref: "#/$defs/_blob" },
      outputDescription: "A promise of the picture as a blob: for an `<img>`, a link that saves it, a `$fetch` body or a named store.",
      markdownDescription: "Takes a picture of the scene as it is now, with all the canvas shows, and gives it as a file. It is drawn apart from the canvas, which doesn't change, and no time goes by for what moves. HTML over the canvas isn't in it.\n\nIn a shape other than the canvas's, a 3D scene shows more or less at its sides, and one with a `virtualWidth`, or in 2D, fits in as `fit` says.",
      examples: [
        "{ \"$glSnapshot\": true, \"$as\": \"photo\" }",
        "{ \"$glSnapshot\": true, \"width\": 512, \"height\": 512, \"transparent\": true, \"$as\": \"icon\" }",
        "[{ \"$glSnapshot\": true, \"width\": 1920, \"format\": \"jpeg\", \"$as\": \"photo\" }, { \"$setProp\": [\"#save\", \"href\", { \"$var\": \"photo\" }] }, { \"$setProp\": [\"#save\", \"download\", \"photo.jpg\"] }]",
      ],
      siblings: {
        store: STORE_SIBLING,
        camera: { type: "string", description: "The name of the `$glCamera` to take it with, which needn't be on anything in the scene. By default the canvas's camera." },
        width: { type: "number", description: "Width of the picture in pixels. By default the canvas's or the `camera`'s, or what `height` makes it in the same shape." },
        height: { type: "number", description: "Height of the picture in pixels. By default the canvas's or the `camera`'s, or what `width` makes it in the same shape." },
        transparent: { type: "boolean", description: "Leave out what is behind the scene, its `clear` color and its sky, so only what is in it shows (default `false`). A JPEG can't be." },
        format: { type: "string", enum: [...SNAPSHOT_FORMATS], description: "The kind of file (default `\"png\"`). A browser that can't write WebP, as Safari, gives a PNG, as the blob's `type` says." },
        quality: { type: "number", description: "How close a JPEG or a WebP is to the scene, from 0 to 1: the higher, the bigger the file. By default as the browser has it." },
      },
    },
    glCamera: {
      type: ["boolean", "string"],
      // `shake` and `trauma` select by being present, not by the value.
      variantBy: "sibling",
      output: "null",
      markdownDescription: "Controls the camera, and changes the scene settings `glInit` took. In 2D: `x`, `y`, `zoom`, `rotation`, `follow` (entity id).\nShake: `shake` (intensity), `shakeDuration`, `shakeDecay`. Trauma: `trauma` (0–1 accumulated).\nIn 3D: `z`, `fov`, `near`, `far`, `lookAt` ([x,y,z]), `up` ([x,y,z]), and `followMode` for first or third person.\n\nA name in place of `true` makes another camera, or changes it. What has that name as its `texture` shows what the camera sees, live: a security screen, a rear-view mirror, a map. In 2D its picture shows `width` by `height` of the scene, more with a `zoom` under 1. It is drawn only while something in view shows it, without the canvas's effects, such as bloom and SSAO, or what is pinned to the screen. Each one is about as much work as drawing the scene again at its size.",
      examples: [
        "{ \"$glCamera\": true, \"follow\": \"player\", \"zoom\": 1.5 }",
        "[{ \"$glCamera\": \"gate\", \"width\": 512, \"height\": 288, \"x\": 0, \"y\": 6, \"z\": 10, \"lookAt\": [0, 1, 0] }, { \"$entityAdd\": \"screen\", \"type\": \"quad\", \"texture\": \"gate\", \"emissive\": true, \"scale\": [1.6, 0.9, 0] }]",
      ],
      siblings: {
        store: STORE_SIBLING,
        width:  { type: "number", description: "Width in pixels of the picture of a camera with a name (default 512)." },
        height: { type: "number", description: "Height in pixels of the picture of a camera with a name (default 512)." },
        x: {
          type: "number",
          description: "Camera X position.",
        },
        y: {
          type: "number",
          description: "Camera Y position.",
        },
        zoom: {
          type: "number",
          description: "Camera zoom factor.",
        },
        rotation: { type: "number", description: "2D camera rotation in degrees." },
        follow: {
          type: ["string", "null"],
          description: "Entity ID to follow, or `null` to stop.",
        },
        z:      { type: "number", description: "3D camera Z position." },
        fov:    { type: "number", description: "3D field of view in degrees (default 60)." },
        near:   { type: "number", description: "3D near clipping plane (default 0.1)." },
        far:    { type: "number", description: "3D far clipping plane (default 1000)." },
        lookAt: vec("3D point the camera faces, `[x, y, z]` (default `[0, 0, 0]`)."),
        up:     vec("3D up direction `[x, y, z]` (default `[0, 1, 0]`)."),
        pitch:  { type: "number", description: "Look pitch in degrees, used by `followMode`." },
        yaw:    { type: "number", description: "Look yaw in degrees, used by `followMode`." },
        followMode: {
          type: ["string", "null"],
          enum: ["fps", "tps"],
          description: "Follow the `follow` entity in 3D: `fps` from its eyes, `tps` from behind it, or `null` to stop.",
          variants: {
            fps: { siblings: { followOffsetZ: { type: "number", description: "Eye height above the entity's base (default 0)." } } },
            tps: {
              siblings: {
                tpsDistance: { type: "number", description: "Distance behind the entity (default 8)." },
                tpsHeight:   { type: "number", description: "Height above the entity's base (default 6)." },
              },
            },
          },
        },
        ...SCENE_SIBLINGS,
      },
      variants: {
        shake: {
          type: "number",
          description: "Start a shake of this intensity.",
          siblings: {
            shakeDuration: { type: "number", description: "Shake length in seconds (default 0.3)." },
            shakeDecay:    { type: "number", description: "Falloff exponent over the shake (default 1)." },
          },
        },
        trauma: {
          type: "number",
          description: "Add trauma, capped at 1; the camera shakes by trauma squared as it decays.",
          siblings: {
            traumaDecay:   { type: "number", description: "Trauma lost per second (default 1)." },
            maxShake:      { type: "number", description: "Offset at full trauma (default 10)." },
            maxShakeAngle: { type: "number", description: "Rotation in degrees at full trauma (default 3)." },
          },
        },
      },
    },
    glCameraRemove: {
      type: "string",
      output: "null",
      markdownDescription: "Removes a camera that `$glCamera` made, by its name. What showed its picture is left without a texture.",
      examples: ["{ \"$glCameraRemove\": \"gate\" }"],
      siblings: { store: STORE_SIBLING },
    },
    glTexture: {
      type: "string",
      output: "null",
      markdownDescription: "Loads an image from `src` and registers it as a named texture. Assign to entities via `texture: \"name\"`.",
      examples: [
        "{ \"$glTexture\": \"ship\", \"src\": \"/assets/ship.png\" }",
      ],
      siblings: {
        store: STORE_SIBLING,
        src: {
          type: "string",
          description: "URL of the image to load.",
        },
        linear: {
          type: "boolean",
          description: "Blend the image between its pixels, so it stays smooth larger, smaller or at a slant (default `true`). `false` draws its pixels hard-edged, as for pixel art.",
        },
        hdr: {
          type: "boolean",
          description: "Decode `src` as a Radiance `.hdr` (RGBE) image and upload a float texture (values may exceed 1.0). Use for an equirectangular environment map referenced by a `skybox` setting.",
        },
      },
    },
    glRegisterMesh: {
      type: "string",
      output: "string",
      outputDescription: "The mesh's id.",
      markdownDescription: "Uploads an imported mesh's geometry to the GPU and stores the handle on\n`MeshEntry.gpu` (interleaved layout: pos3 + normal3 + uv2 = 32 bytes/vert).\nIdempotent — re-uploading the same id is a no-op.\n\nAuto-registers in the physics EntityStore if not yet present (so callers\ncan skip the separate `meshRegister` step). If a baseColor texture URI is\npresent on the material, a texture load is also kicked off.",
      examples: [
        "{ \"$foreach\": { \"$values\": { \"$var\": \"scene.meshes\" } }, \"item\": \"m\", \"do\": {\n    \"$glRegisterMesh\": { \"$var\": \"m.id\" },\n    \"bounds\":    { \"$var\": \"m.bounds\" },\n    \"positions\": { \"$var\": \"m.positions\" },\n    \"normals\":   { \"$var\": \"m.normals\" },\n    \"uvs\":       { \"$var\": \"m.uvs\" },\n    \"indices\":   { \"$var\": \"m.indices\" },\n    \"material\":  { \"$var\": \"m.material\" }\n} }",
      ],
      siblings: MESH_SIBLINGS,
    },
    glAtlas: {
      type: "string",
      output: "number",
      markdownDescription: "Loads a spritesheet and pre-computes UV rects for each frame. Pass `cols` and `rows` to define the grid.\nReturns the total frame count. Use frame indices with `glAnimate` or `glFrame`.",
      examples: [
        "{ \"$glAtlas\": \"tiles\", \"src\": \"/assets/tiles.png\", \"cols\": 8, \"rows\": 4 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        src: {
          type: "string",
          description: "URL of the spritesheet image.",
        },
        cols: {
          type: "number",
          description: "Number of columns in the grid.",
        },
        rows: {
          type: "number",
          description: "Number of rows in the grid.",
        },
        linear: {
          type: "boolean",
          description: "Blend each frame between its pixels, so it stays smooth larger or smaller (default `true`). `false` draws its pixels hard-edged, as for pixel art.",
        },
      },
    },
    glAnimate: {
      type: "string",
      output: "null",
      markdownDescription: "Starts a frame animation on an entity from an atlas. Pass `atlas`, `frames` (array of frame indices),\n`fps`, and `loop`. Set `stop: true` to cancel the current animation.",
      examples: [
        "{ \"$glAnimate\": \"player\", \"atlas\": \"sprites\", \"frames\": [0, 1, 2, 3], \"fps\": 12, \"loop\": true }",
      ],
      siblings: {
        store: STORE_SIBLING,
        atlas: {
          type: "string",
          description: "Atlas name (registered via `glAtlas`).",
        },
        frames: {
          type: "array",
          items: {
            type: "number",
          },
          description: "Array of frame indices from the atlas.",
        },
        fps: {
          type: "number",
          description: "Frames per second for the animation.",
        },
        loop: {
          type: "boolean",
          description: "Whether to loop the animation.",
        },
        stop: {
          type: "boolean",
          description: "Pass `true` to stop the current animation.",
        },
      },
    },
    glFrame: {
      type: "string",
      output: "null",
      markdownDescription: "Sets a static atlas frame on an entity (no animation). Pass entity id, `atlas`, and `frame` index.",
      examples: [
        "{ \"$glFrame\": \"player\", \"atlas\": \"sprites\", \"frame\": 5 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        atlas: {
          type: "string",
          description: "Atlas name (registered via `glAtlas`).",
        },
        frame: {
          type: "number",
          description: "Frame index within the atlas.",
        },
      },
    },
    glTilemap: {
      type: "string",
      output: "number",
      markdownDescription: "Builds an efficient GPU tilemap VBO from a 2D array of atlas frame indices.\nPass `atlas`, `data` (rows of frame indices), `tileWidth`, `tileHeight`, and optional `z`.\nReturns the rendered tile count.",
      examples: [
        "{ \"$glTilemap\": \"level1\", \"atlas\": \"tiles\", \"data\": [[1,0,2],[3,1,0]], \"tileWidth\": 32, \"tileHeight\": 32 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        atlas: {
          type: "string",
          description: "Atlas name (registered via `glAtlas`).",
        },
        data: {
          type: "array",
          items: {
            type: "array",
            items: {
              type: "number",
            },
          },
          description: "2D array of atlas frame indices (rows × columns).",
        },
        tileWidth: {
          type: "number",
          description: "Width of each tile in pixels (default `32`).",
        },
        tileHeight: {
          type: "number",
          description: "Height of each tile in pixels (default `32`).",
        },
      },
    },
    glTilemapSet: {
      type: "string",
      output: "null",
      markdownDescription: "Changes one tile of a tilemap built by `glTilemap` and rebuilds its VBO. Out-of-range coordinates and unknown tilemap names are a no-op.",
      examples: [
        "{ \"$glTilemapSet\": \"level1\", \"x\": 3, \"y\": 2, \"tile\": 5 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        x: {
          type: "number",
          required: true,
          description: "Column of the tile to change (0-based).",
        },
        y: {
          type: "number",
          required: true,
          description: "Row of the tile to change (0-based).",
        },
        tile: {
          type: "number",
          required: true,
          description: "Atlas frame index to write. `0` clears the tile.",
        },
      },
    },
    glTrail: {
      type: "string",
      output: "null",
      markdownDescription: "Attaches a motion trail to an entity. The trail follows the entity's position each frame.\nPass entity id, `length` (max trail points), `width`, and `color`.",
      examples: [
        "{ \"$glTrail\": \"player\", \"length\": 20, \"width\": 3, \"color\": [1, 0.5, 0, 0.8] }",
      ],
      siblings: {
        store: STORE_SIBLING,
        length: {
          type: "number",
          description: "Maximum number of trail points (default `20`).",
        },
        width: {
          type: "number",
          description: "Trail line width in pixels (default `2`).",
        },
        color: rgb("Trail color as `[r, g, b, a]`."),
      },
    },
    glTrailRemove: {
      output: "null",
      markdownDescription: "Removes the motion trail from an entity.",
      siblings: { store: STORE_SIBLING },
    },
    glRaycast: {
      type: "boolean",
      output: { type: "array", items: { $ref: "#/$defs/_rayHit" } },
      outputDescription: "The entities hit, nearest first; empty when nothing is hit.",
      markdownDescription: "Casts a ray from `from` in direction `dir` and returns all hit entities sorted by distance. It passes through a `light` or a `pivot`, unless it is a body with `physics`.\nPass `mask` (array of group names) to restrict which entities are tested.",
      examples: [
        "{ \"$glRaycast\": true, \"from\": [0, 0, 0], \"dir\": [1, 0, 0], \"mask\": [\"enemies\"] }",
      ],
      siblings: {
        store: STORE_SIBLING,
        from: {
          $ref: "#/$defs/_point",
          description: "Origin vector `[x, y, z?]`.",
        },
        dir: {
          $ref: "#/$defs/_point",
          description: "Direction vector `[x, y, z?]`.",
        },
        mask: {
          type: "array",
          items: {
            type: "string",
          },
          description: "Group names to test against (default: all groups).",
        },
      },
    },
    glText: {
      type: "string",
      output: "null",
      markdownDescription: "Renders text onto a canvas texture and assigns it to an entity. Creates the entity if it doesn't exist.\nPass entity id, `text`, `font` (CSS font string), `fill` (color), and position `x`, `y`, `z`.",
      examples: [
        "{ \"$glText\": \"score-label\", \"text\": { \"$var\": \"score\" }, \"font\": \"24px Arial\", \"fill\": \"#fff\", \"x\": 10, \"y\": 10 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        text: {
          type: "string",
          description: "Text content to render.",
        },
        font: {
          type: "string",
          description: "CSS font string for the canvas path (e.g. `\"24px Arial\"`). Ignored when `msdf` is set.",
        },
        fill: {
          type: "string",
          description: "CSS color string for the text fill.",
        },
        pinned: {
          type: "boolean",
          description: "Keep the text in place on the screen, whatever the camera does (default `true`). Pass `false` for text that is part of the world. Read when the entity is created.",
        },
      },
      variants: {
        msdf: {
          type: "string",
          description: "Name of a registered `glFont` to render this text via the MSDF path (crisp at any scale, recolorable). When set, `font` is ignored and `size` controls the px size.",
          siblings: {
            size: {
              type: "number",
              description: "Font size in px for the MSDF path. Default `32`.",
            },
          },
        },
      },
    },
    glFont: {
      type: "string",
      output: "string",
      markdownDescription: "Registers an MSDF font from a pre-loaded atlas texture + parsed BMFont metrics, so `glText` with a matching `font` renders crisp at any scale (recolorable, one shared atlas).\nLoad the atlas PNG with `glTexture` and the metrics JSON with a file/fetch node, then pass the texture name as `atlas` and the parsed JSON as `metrics`.",
      examples: [
        "{ \"$glFont\": \"hud\", \"atlas\": \"hud-atlas\", \"metrics\": { \"$file\": \"/fonts/hud.json\" } }",
      ],
      siblings: {
        store: STORE_SIBLING,
        atlas: {
          type: "string",
          description: "Name of a `glTexture` holding the MSDF atlas PNG.",
        },
        metrics: {
          type: ["object", "string"],
          description: "Parsed BMFont-JSON descriptor (from a file/fetch node), or a JSON string.",
        },
      },
    },
    glShader: {
      type: "string",
      output: "null",
      markdownDescription: "Compiles and registers a custom GLSL shader program. Pass `name`, `vert` (vertex source), and `frag` (fragment source).\nAssign to entities with `shader: \"name\"`. Standard uniforms (`u_transform`, `u_texture`, `u_time`, etc.) are auto-bound.\nIn 2D a vertex has `a_position` (vec2), placed by `u_projection` and `u_transform` (mat3). In 3D it has `a_position` (vec3), `a_normal` (vec3), `a_color` (vec4), `a_uv` (vec2) and `a_useTexture` (float), placed by `u_projection`, `u_view` and `u_model` (mat4); declare the ones the shader reads, in any order. Its entity's color is `u_color` (vec4). In 3D, solid entities that share a mesh or shape, a texture and a shader are drawn together.",
      examples: [
        "{ \"$glShader\": \"glow\", \"vert\": \"...\", \"frag\": \"...\" }",
      ],
      siblings: {
        store: STORE_SIBLING,
        vert: {
          type: "string",
          description: "GLSL vertex shader source.",
        },
        frag: {
          type: "string",
          description: "GLSL fragment shader source.",
        },
      },
    },
    glBlur: {
      type: "number",
      output: "null",
      markdownDescription: "Applies a full-screen Gaussian blur post-process effect. Pass the blur radius in pixels; `0` disables it.",
      examples: [
        "{ \"$glBlur\": 4 }",
      ],
      siblings: { store: STORE_SIBLING },
    },
    glTransition: {
      type: "boolean",
      output: "null",
      markdownDescription: "Plays a fade transition overlay. Pass `duration` in seconds (default 0.5).",
      examples: [
        "{ \"$glTransition\": true, \"duration\": 0.8 }",
      ],
      siblings: {
        store: STORE_SIBLING,
        duration: {
          type: "number",
          description: "Transition duration in seconds (default `0.5`).",
        },
      },
    },
    glTween: {
      type: "string",
      output: "null",
      markdownDescription: "Animates numeric entity properties over time. Pass entity id, target values (`tx`, `sy`, `opacity`, `color` and others below),\n`duration` (seconds), and `easing` (e.g. `\"easeOutQuad\"`, `\"linear\"`).\nThe step finishes when the tween does, so a step list waits for it; add `$then` to carry on without waiting and run steps once it finishes. It also finishes early when a newer tween takes over all of its properties, its entity is removed, or the scene is destroyed.",
      outputDescription: "`null`, once the tween finishes.",
      examples: [
        "{ \"$glTween\": \"player\", \"tx\": 400, \"ty\": 300, \"duration\": 0.5, \"easing\": \"easeInOutCubic\" }",
        "{ \"$glTween\": \"door\", \"sy\": 0, \"$then\": [{ \"$entityRemove\": \"door\" }] }",
      ],
      siblings: {
        store: STORE_SIBLING,
        duration: {
          type: "number",
          description: "Animation duration in seconds (default `0.3`).",
        },
        easing: {
          type: "string",
          enum: Object.keys(EASINGS),
          default: "easeOutQuad",
          description: "Easing function name.",
        },
        tx: { type: "number", description: "The x of its `translation`." },
        ty: { type: "number", description: "The y of its `translation`." },
        tz: { type: "number", description: "The z of its `translation`. In 2D, what has a higher one is drawn over the rest." },
        sx: { type: "number", description: "The width in its `scale`." },
        sy: { type: "number", description: "The height in its `scale`." },
        sz: { type: "number", description: "The depth in its `scale`." },
        qx: { type: "number", description: "The x of its rotation as a quaternion. Each of the four goes straight to its value, so give all of them." },
        qy: { type: "number", description: "The y of its rotation as a quaternion." },
        qz: { type: "number", description: "The z of its rotation as a quaternion." },
        qw: { type: "number", description: "The w of its rotation as a quaternion." },
        vx: { type: "number", description: "The x of its `velocity`." },
        vy: { type: "number", description: "The y of its `velocity`." },
        opacity: { type: "number", description: "How solid it is, from 0 to 1." },
        color: rgb("Its color, `[r, g, b]` or `[r, g, b, a]`, each 0 to 1."),
      },
    },
    glSsao: {
      output: "null",
      markdownDescription: "Enables screen-space ambient occlusion (SSAO) for 3D scenes. Pass `radius`, `bias`, and `intensity`.\nSet `glSsao: false` to disable.",
      examples: [
        "{ \"$glSsao\": true, \"radius\": 0.5, \"bias\": 0.025, \"intensity\": 1.5 }",
      ],
      type: "boolean",
      siblings: {
        store: STORE_SIBLING,
        radius:    { type: "number", description: "Sampling radius in world units (default 0.5)." },
        bias:      { type: "number", description: "Depth bias against self-occlusion (default 0.025)." },
        intensity: { type: "number", description: "Darkening strength (default 1.5)." },
      },
    },
    glParticle: {
      output: "null",
      markdownDescription: "GPU-accelerated particle system. Pass `true` for a one-shot burst, or use operations:\n- `\"create\"` — register a named emitter (`id`, `max`, `life`, `speed`, `continuous`, `rate`)\n- `\"emit\"` — burst from a named emitter (`id`, `x`, `y`, `z`, `count`)\n- `\"destroy\"` — remove a named emitter\nAll modes support `color`, `colorEnd`, `size`, `sizeEnd`, `life`, `speed`.",
      examples: [
        "{ \"$glParticle\": true, \"x\": 100, \"y\": 200, \"count\": 30, \"speed\": 5, \"life\": 1, \"color\": [1,0.5,0,1] }",
      ],
      siblings: {
        store: STORE_SIBLING,
        color: rgb("Particle color at birth, `[r, g, b, a]` (default `[1, 1, 1, 1]`)."),
        colorEnd: rgb("Particle color at death, faded to it over its life (default the birth color with alpha 0)."),
      },
    },
  };

  /** This resolver's GL instances, by canvas selector. An instance field, so
   *  another resolver drawing into the same selector never replaces them;
   *  `dispose` stops their render loops and releases their WebGL contexts. */
  private readonly instances = new Map<string, GlInstance>();

  dispose(): void {
    for (const inst of this.instances.values()) GlNode.destroyInstance(inst);
    this.instances.clear();
  }

  // ── glInit ─────────────────────────────────────────────────────────────

  glInit(selector: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const onFrame = r.onFrame ?? null;

    const prev = this.instances.get(selector);
    if (prev) {
      GlNode.destroyInstance(prev);
      this.instances.delete(selector);
    }

    const canvas = GlNode.resolveCanvas(selector);
    if (!canvas) { console.error("[GL] No element found for selector:", selector); return null; }
    const back = takeBackContext(canvas);
    if (back) return back.then(() => this.glInit(selector, r, context));

    const dpr = window.devicePixelRatio || 1;
    canvas.width = r["width"] !== undefined ? Number(r["width"]) * dpr : (canvas.clientWidth || 300) * dpr;
    canvas.height = r["height"] !== undefined ? Number(r["height"]) * dpr : (canvas.clientHeight || 150) * dpr;

    const gl = canvas.getContext("webgl2", { antialias: r["antialias"] == null || toBooleanValue(r["antialias"]) });
    if (!gl) { console.error("[GL] WebGL2 is required, and this browser can't provide it"); return null; }

    const clearColor = (r["clear"] ?? [0, 0, 0, 1]) as [number, number, number, number];

    const program = GlNode.createProgram(gl, VERT_SRC, FRAG_SRC);
    if (!program) return null;
    const batch = FlatBatch.create(gl, GlNode.createProgram);
    if (!batch) return null;
    if (r.depth) gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const store = new EntityStore();
    store.drawn3d = !!(r.perspective || r.mode3d);
    const vw = r["virtualWidth"] ? Number(r["virtualWidth"]) : 0;
    const vh = r["virtualHeight"] ? Number(r["virtualHeight"]) : 0;
    store.width = vw || canvas.width;
    store.height = vh || canvas.height;
    store.virtualWidth = vw;
    store.virtualHeight = vh;

    const fit = r["fit"] ? String(r["fit"]) : "contain";

    const inst: GlInstance = {
      canvas,
      gl,
      program,
      positionBuf: gl.createBuffer()!,
      uTransform: gl.getUniformLocation(program, "u_transform")!,
      uProjection: gl.getUniformLocation(program, "u_projection")!,
      uColor: gl.getUniformLocation(program, "u_color")!,
      uUvRect: gl.getUniformLocation(program, "u_uvRect")!,
      uUseTexture: gl.getUniformLocation(program, "u_useTexture")!,
      uTexture: gl.getUniformLocation(program, "u_texture")!,
      aPosition: gl.getAttribLocation(program, "a_position"),
      batch,
      store,
      clearColor,
      rafId: null,
      destroyed: false,
      dirty: true,
      resizeObserver: null,
      onFrame,
      frameContext: context,
      frameLoopContext: null,
      onFrameRunning: false,
      onFramePending: false,
      onFrameDeferred: false,
      onFrameLatestTime: 0,
      onFrameLatestDelta: 0,
      onFrameLastDuration: 0,
      onFrameBudgetMs: r["budget"] !== undefined ? Number(r["budget"]) : 8,
      lastTime: 0,
      fit,
      vpOffsetX: 0,
      vpOffsetY: 0,
      vpWidth: canvas.width,
      vpHeight: canvas.height,
      canvasViewHeight: canvas.height,
      target: canvasTarget(canvas),
      camera: createCamera(store.drawn3d),
      cameras: new Map(),
      pictures: new Map(),
      textures: new Map(),
      loading: new Set(),
      textCache: new Map(),
      atlases: new Map(),
      tilemaps: new Map(),
      shaders: new Map(),
      msdfFonts: new Map(),
      envSky: null,
      envSkyProg: null,
      metrics: !!r.metrics,
      metricsEl: null,
      metricsFrames: 0,
      metricsTime: 0,
      metricsFps: 0,
      metricsDrawCalls: 0,
      passTimer: r.metrics ? new PassTimer(gl) : null,
      fboScene: null, fboMask: null, outlinePasses: null, drawnTo: null,
      fboA: null, fboTexA: null,
      fboB: null, fboTexB: null,
      fboWidth: 0, fboHeight: 0, snapshotProg: null,
      postProg: null, postLocs: null, blurProg: null, blurLocs: null, postQuadBuf: null,
      blur: null, transition: null,
      tweens: [],
      mode3d: !!(r.perspective || r.mode3d),
      prog3d: null, prog3dLocs: null, prog3dBuf: null,
      progInst: null, progInstLocs: null, smoothCuts: false,
      geoVBOs: new Map(), instanceBuf: null,
      instanceData: new Float32Array(0),
      models: new Float32Array(0), spheres: new Float32Array(0), distances: new Float32Array(0),
      placed: new Float64Array(0), placedBounds: [],
      ambientColor: [1, 1, 1],
      ambient: 0.3,
      shininess: 32,
      lights: createLights(),
      lightSlots: [],
      lightsDirty: true,
      skyboxProg: null, skyboxLocs: null, skyboxBuf: null,
      skyTop: null, skyBottom: null,
      fogColor: [0.7, 0.75, 0.85],
      fogNear: 0,
      fogFar: 0,
      fxaa: false,
      fxaaProg: null, fxaaLocs: null,
      bloom: null,
      bloomBrightProg: null, bloomBrightLocs: null,
      bloomCompProg: null, bloomCompLocs: null,
      bloomFbos: [],
      trails: new Map(),
      // GPU Particles (lazily initialized)
      gpuParticles: new Map(),
      gpuParticleProg: null,
      gpuParticleLocs: null,
      gpuParticleQuadBuf: null,
      // Shadow mapping (cascaded, lazily initialized)
      shadow: null,
      shadowCascadeSplits: new Float32Array(3),
      shadowFbo: null, shadowTex: null, shadowSize: 0, shadowDrawn: [], casters: new Casters(),
      shadowPass: null,
      shadowLightVP: new Float32Array(48),
      // SSAO (lazily initialized)
      ssao: null,
      ssaoDepthFbo: null, ssaoDepthTex: null, ssaoDepthRb: null,
      ssaoFbo: null, ssaoTex: null,
      ssaoBlurFbo: null, ssaoBlurTex: null,
      ssaoWidth: 0, ssaoHeight: 0,
      ssaoDepthPass: null,
      ssaoProg: null, ssaoLocs: null,
      ssaoBlurProg: null, ssaoBlurLocs: null,
      ssaoCompProg: null, ssaoCompLocs: null,
    };

    if (inst.mode3d) {
      gl.enable(gl.DEPTH_TEST);
      init3dProgram(inst, GlNode.createProgram);
      if (r["cameraZ"] !== undefined) inst.camera.z = Number(r["cameraZ"]);
      if (r["fov"] !== undefined) inst.camera.fov = Number(r["fov"]);
    }

    if (r["ambient"] !== undefined) inst.ambient = Number(r["ambient"]);
    if (r["shininess"] !== undefined) inst.shininess = Number(r["shininess"]);
    if (r["ambientColor"] !== undefined) inst.ambientColor = r["ambientColor"] as [number, number, number];
    if (r["skyTop"] !== undefined) inst.skyTop = r["skyTop"] as [number, number, number];
    if (r["skyBottom"] !== undefined) inst.skyBottom = r["skyBottom"] as [number, number, number];
    if (r["skybox"] !== undefined) inst.envSky = GlNode.parseSkybox(r);
    if (r["fogColor"] !== undefined) inst.fogColor = r["fogColor"] as [number, number, number];
    if (r["fogNear"] !== undefined) inst.fogNear = Number(r["fogNear"]);
    if (r["fogFar"] !== undefined) inst.fogFar = Number(r["fogFar"]);
    if (r["ortho"] !== undefined) inst.camera.ortho = !!r["ortho"];
    if (r["fxaa"] !== undefined) inst.fxaa = !!r["fxaa"];
    if (r["bloom"] !== undefined) { const bloom = parseBloom(r["bloom"]); if (bloom) inst.bloom = bloom; }

    if (r.resize !== false) {
      const ro = new ResizeObserver(() => {
        const d = window.devicePixelRatio || 1;
        const pw = Math.round(canvas.clientWidth * d);
        const ph = Math.round(canvas.clientHeight * d);
        if (pw !== canvas.width || ph !== canvas.height) {
          canvas.width = pw;
          canvas.height = ph;
          store.width = vw || pw;
          store.height = vh || ph;
          inst.dirty = true;
          GlNode.scheduleRender(inst);
        }
      });
      ro.observe(canvas);
      inst.resizeObserver = ro;
    }

    this.instances.set(selector, inst);

    if (inst.metrics) {
      const el = document.createElement("div");
      el.style.cssText = "position:absolute;top:4px;left:4px;background:rgba(0,0,0,.7);color:#0f0;font:11px/1.4 monospace;padding:4px 6px;pointer-events:none;z-index:999;border-radius:3px;white-space:pre";
      canvas.parentElement?.style.setProperty("position", "relative");
      canvas.parentElement?.appendChild(el);
      inst.metricsEl = el;
    }

    // The store is named by the canvas selector.
    EntityNode.addStore(context, selector, store);

    // Entity mutations (via EntityNode) and physics steps trigger rendering
    store.onChange = () => {
      inst.dirty = true;
      inst.lightsDirty = true;
      GlNode.scheduleRender(inst);
    };
    store.onStep = () => {
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    };

    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glDestroy ──────────────────────────────────────────────────────────

  glDestroy(_value: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, store);
    GlNode.destroyInstance(inst);
    this.instances.delete(inst.store.name);
    EntityNode.removeStore(context, inst.store.name);
    return null;
  }

  // ── glHit ──────────────────────────────────────────────────────────────

  glHit(_value: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const { canvas, store, camera: cam } = inst;
    const d = store.data;

    // From CSS pixels on the canvas to the space entities are placed in.
    const perX = canvas.width / (canvas.clientWidth || canvas.width);
    const perY = canvas.height / (canvas.clientHeight || canvas.height);
    const px = (Number(r["x"]) * perX - inst.vpOffsetX) / inst.vpWidth * store.width;
    const py = (Number(r["y"]) * perY - inst.vpOffsetY) / inst.vpHeight * store.height;
    // Nothing is drawn in the bars `fit` leaves.
    if (px < 0 || py < 0 || px > store.width || py > store.height) return null;

    // Nothing is drawn for a pivot or a light, and too little of a line
    const canHit = (slot: number, { type }: EntityMeta) => (d[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) !== 0
      && type !== "pivot" && type !== "light" && type !== "line" && type !== "line-strip"
      && !(type === "points" && inst.mode3d);

    // ── 3D ray-cast hit testing ──────────────────────────────────────────
    if (inst.mode3d && inst.prog3dLocs) {
      setCameraMatrices(inst);
      const ray = unprojectRay(px, py, store.width, store.height, _projM, _viewM);
      if (!ray) return null;
      const [ox, oy, oz] = ray.origin;
      const [rdx, rdy, rdz] = ray.dir;

      // The nearest of all it hits, or of those drawn over the scene when it hits any
      let bestDist = Infinity, bestOver = false;
      let bestId: string | null = null;
      for (let i = store.order.length - 1; i >= 0; i--) {
        const slot = store.order[i], meta = store.meta[slot]!;
        if (!canHit(slot, meta)) continue;
        const over = meta.depthTest === false;
        if (bestOver && !over) continue;
        const t = rayEntity(store, slot, ox, oy, oz, rdx, rdy, rdz);
        if (t >= 0 && (t < bestDist || over !== bestOver)) {
          bestDist = t;
          bestOver = over;
          bestId = meta.id;
        }
      }
      return bestId;
    }

    // ── 2D hit testing ───────────────────────────────────────────────────
    // Undo the camera, as render applies it: it zooms and turns about the middle.
    const turn = (cam.rotation + cam.shakeAngle) * Math.PI / 180, zoom = cam.zoom || 1;
    const cos = Math.cos(turn) / zoom, sin = Math.sin(turn) / zoom;
    const mx = px - store.width / 2, my = py - store.height / 2;
    const wx = mx * cos - my * sin + cam.x - cam.shakeX + store.width / 2;
    const wy = mx * sin + my * cos + cam.y - cam.shakeY + store.height / 2;

    for (let i = store.order.length - 1; i >= 0; i--) {
      const slot = store.order[i], meta = store.meta[slot]!;
      if (!canHit(slot, meta)) continue;
      // Straight down on it, from above anything there is
      const pinned = store.isPinned(slot);
      if (rayEntity(store, slot, pinned ? px : wx, pinned ? py : wy, 1e6, 0, 0, -1) >= 0) return meta.id;
    }
    return null;
  }

  // ── glSnapshot ─────────────────────────────────────────────────────────

  glSnapshot(_value: unknown, r: Readonly<Record<string, unknown>>, context: Context): Promise<Blob> {
    const inst = GlNode.getInstance(context, r.store);
    const format = SNAPSHOT_FORMATS.find(name => name === r.format) ?? "png";
    const transparent = r.transparent != null && toBooleanValue(r.transparent);
    if (transparent && format === "jpeg") throw new Error("$glSnapshot: a JPEG can't be transparent, but a PNG or a WebP can");
    const camera = r.camera == null ? inst.camera : inst.cameras.get(String(r.camera));
    if (!camera) throw new Error(`$glSnapshot: there is no camera "${r.camera}": $glCamera makes one`);

    const [width, height] = sizeSnapshot(
      camera.size ?? [inst.canvas.width, inst.canvas.height], r.width == null ? undefined : Number(r.width), r.height == null ? undefined : Number(r.height),
    );
    GlNode.checkPicture("$glSnapshot", inst, width, height);
    return encodePicture(GlNode.drawSnapshot(inst, camera, width, height, transparent), format, r.quality == null ? undefined : Number(r.quality));
  }

  /** Refuse to draw a picture that is bigger than the device can. */
  private static checkPicture(op: string, { gl }: GlInstance, width: number, height: number): void {
    const most = findMostPixels(gl);
    if (width <= most && height <= most) return;
    throw new Error(`${op}: a picture is up to ${most} pixels a side on this device, not ${width} by ${height}`);
  }

  // ── glCamera ───────────────────────────────────────────────────────────
  // { "$glCamera": true, "follow": "player" }, or one with a picture: { "$glCamera": "gate", "width": 512, "height": 256 }

  glCamera(which: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    let cam = inst.camera;
    if (typeof which === "string") {
      cam = inst.cameras.get(which) ?? createCamera(inst.mode3d);
      const old = cam.size ?? PICTURE_SIZE;
      const [width, height] = [r.width ?? old[0], r.height ?? old[1]].map(side => Math.max(1, Math.round(Number(side))));
      GlNode.checkPicture("$glCamera", inst, width, height);
      cam.size = [width, height];
      inst.cameras.set(which, cam);
    }
    if (r["x"] !== undefined) cam.x = Number(r["x"]);
    if (r["y"] !== undefined) cam.y = Number(r["y"]);
    if (r["zoom"] !== undefined) cam.zoom = Number(r["zoom"]);
    if (r["rotation"] !== undefined) cam.rotation = Number(r["rotation"]);
    if (r["follow"] !== undefined) cam.follow = r["follow"] ? String(r["follow"]) : null;

    if (r["shake"] !== undefined) {
      cam.shake = Number(r["shake"]);
      cam.shakeElapsed = 0;
      if (r["shakeDuration"] !== undefined) cam.shakeDuration = Number(r["shakeDuration"]);
      if (r["shakeDecay"] !== undefined) cam.shakeDecay = Number(r["shakeDecay"]);
    }
    if (r["trauma"] !== undefined) {
      cam.trauma = Math.min(1, cam.trauma + Number(r["trauma"]));
      if (r["traumaDecay"] !== undefined) cam.traumaDecay = Number(r["traumaDecay"]);
      if (r["maxShake"] !== undefined) cam.maxShake = Number(r["maxShake"]);
      if (r["maxShakeAngle"] !== undefined) cam.maxShakeAngle = Number(r["maxShakeAngle"]);
    }

    if (r["z"] !== undefined) cam.z = Number(r["z"]);
    if (r["fov"] !== undefined) cam.fov = Number(r["fov"]);
    if (r["near"] !== undefined) cam.near = Number(r["near"]);
    if (r["far"] !== undefined) cam.far = Number(r["far"]);
    if (r["lookAt"] !== undefined) cam.lookAt = vec3(r["lookAt"]);
    if (r["up"] !== undefined) cam.up = vec3(r["up"]);

    if (r["pitch"] !== undefined) cam.pitch = Number(r["pitch"]);
    if (r["yaw"] !== undefined) cam.yaw = Number(r["yaw"]);
    if (r["followMode"] !== undefined) cam.followMode = r["followMode"] as "fps" | "tps" | null;
    if (r["followOffsetZ"] !== undefined) cam.followOffsetZ = Number(r["followOffsetZ"]);
    if (r["tpsDistance"] !== undefined) cam.tpsDistance = Number(r["tpsDistance"]);
    if (r["tpsHeight"] !== undefined) cam.tpsHeight = Number(r["tpsHeight"]);

    if (r["ambient"] !== undefined) inst.ambient = Number(r["ambient"]);
    if (r["shininess"] !== undefined) inst.shininess = Number(r["shininess"]);
    if (r["ambientColor"] !== undefined) inst.ambientColor = r["ambientColor"] as [number, number, number];
    if (r["skyTop"] !== undefined) inst.skyTop = r["skyTop"] as [number, number, number];
    if (r["skyBottom"] !== undefined) inst.skyBottom = r["skyBottom"] as [number, number, number];
    if (r["skybox"] !== undefined) inst.envSky = GlNode.parseSkybox(r);
    if (r["fogColor"] !== undefined) inst.fogColor = r["fogColor"] as [number, number, number];
    if (r["fogNear"] !== undefined) inst.fogNear = Number(r["fogNear"]);
    if (r["fogFar"] !== undefined) inst.fogFar = Number(r["fogFar"]);
    if (r["ortho"] !== undefined) cam.ortho = !!r["ortho"];
    if (r["fxaa"] !== undefined) inst.fxaa = !!r["fxaa"];
    if (r["bloom"] !== undefined) inst.bloom = parseBloom(r["bloom"]);

    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // { "$glCameraRemove": "gate" }
  glCameraRemove(name: string, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, store);
    removePicture(inst, name);
    inst.cameras.delete(name);
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glTexture ──────────────────────────────────────────────────────────

  glTexture(name: string, { src: srcV, linear, hdr, store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, store);
    const src = String(srcV);
    // HDR path: fetch bytes, decode Radiance .hdr to float pixels, upload an
    // equirect texture whose values can exceed 1.0. Else the LDR image path.
    if (hdr === true) {
      return fetch(src, { mode: "cors" })
        .then((r) => r.arrayBuffer())
        .then((buf) => {
          const img = decodeHdr(new Uint8Array(buf));
          const tex = GlNode.createFloatTexture(inst.gl, img.width, img.height, img.data);
          if (tex) inst.textures.set(name, { tex, w: img.width, h: img.height, float: true });
          inst.dirty = true;
          GlNode.scheduleRender(inst);
          return null;
        })
        .catch((e) => { console.error("[GL] Failed to load HDR texture:", src, e); return null; });
    }
    return GlNode.loadTextureSource(src).then((source) => {
      if (!source) { console.error("[GL] Failed to load texture:", src); return null; }
      const tex = GlNode.createTexture(inst.gl, source, linear == null || toBooleanValue(linear));
      if (tex) inst.textures.set(name, { tex, w: source.width, h: source.height, clear: !!inst.mode3d && hasClearPart(source) });
      if ("close" in source) source.close(); // free the ImageBitmap after upload
      inst.dirty = true;
      GlNode.scheduleRender(inst);
      return null;
    });
  }

  /**
   * Load an image to a GPU-uploadable source. Prefers `fetch` + `createImageBitmap`
   * so the DECODE happens off the main thread (the browser threads it internally);
   * only the `texImage2D` upload is main-thread (GL is thread-affine). Falls back
   * to `new Image()` where `createImageBitmap` is unavailable.
   */
  private static loadTextureSource(src: string | Blob, options?: ImageBitmapOptions): Promise<ImageBitmap | HTMLImageElement | null> {
    if (typeof createImageBitmap === "function" && typeof fetch === "function") {
      const blob = src instanceof Blob ? Promise.resolve(src) : fetch(src, { mode: "cors" })
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))));
      return blob
        // Colors as they are in the file: blending is what applies alpha to them
        .then((blob) => createImageBitmap(blob, { premultiplyAlpha: "none", ...options }))
        .catch(() => GlNode.loadImageElement(src));
    }
    return GlNode.loadImageElement(src);
  }

  private static loadImageElement(src: string | Blob): Promise<HTMLImageElement | null> {
    const url = src instanceof Blob ? URL.createObjectURL(src) : src;
    return new Promise<HTMLImageElement | null>((res) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => res(img);
      img.onerror = () => res(null);
      img.src = url;
    }).finally(() => { if (src instanceof Blob) URL.revokeObjectURL(url); });
  }

  // ── glFont (register an MSDF font: atlas texture + parsed metrics) ───────

  glFont(name: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const atlasName = String(r["atlas"]);     // a registered glTexture name
    const metricsRaw = r["metrics"];          // parsed BMFont JSON (from a file/fetch node) or a JSON string

    const texInfo = inst.textures.get(atlasName);
    if (!texInfo) { console.error(`[GL] glFont '${name}': no texture '${atlasName}' (register it with glTexture first)`); return null; }
    if (metricsRaw == null) { console.error(`[GL] glFont '${name}': missing 'metrics'`); return null; }

    const font = parseMsdfFont(metricsRaw as string | Record<string, unknown>);

    // An MSDF atlas holds distances, not colors: they are blended between its pixels,
    // but mean nothing in smaller copies of it.
    const gl = inst.gl;
    gl.bindTexture(gl.TEXTURE_2D, texInfo.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);

    inst.msdfFonts.set(name, { font, tex: texInfo.tex, w: texInfo.w, h: texInfo.h });
    return name;
  }

  // ── glRegisterMesh ───────────────────────────────────────────────────

  glRegisterMesh(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const known = inst.store.meshes.get(id);
    if (known?.gpu) return id; // already uploaded

    const entry = known ?? buildMeshEntry(r);
    inst.store.meshes.set(id, entry);

    const gl = inst.gl;
    const positions = entry.positions;
    const normals = entry.normals;
    const uvs = entry.uvs;
    const vertexCount = positions.length / 3;

    const interleaved = new Float32Array(vertexCount * 8); // pos3 + normal3 + uv2
    const hasUvs = !!uvs && uvs.length === vertexCount * 2;
    const hasNormals = !!normals && normals.length === vertexCount * 3;
    for (let i = 0; i < vertexCount; i++) {
      const o = i * 8;
      interleaved[o]     = positions[i * 3];
      interleaved[o + 1] = positions[i * 3 + 1];
      interleaved[o + 2] = positions[i * 3 + 2];
      if (hasNormals) {
        interleaved[o + 3] = normals![i * 3];
        interleaved[o + 4] = normals![i * 3 + 1];
        interleaved[o + 5] = normals![i * 3 + 2];
      } else {
        interleaved[o + 3] = 0; interleaved[o + 4] = 1; interleaved[o + 5] = 0;
      }
      if (hasUvs) {
        interleaved[o + 6] = uvs![i * 2];
        interleaved[o + 7] = uvs![i * 2 + 1];
      } else {
        interleaved[o + 6] = 0; interleaved[o + 7] = 0;
      }
    }

    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, interleaved, gl.STATIC_DRAW);

    let ibo: WebGLBuffer | null = null;
    let indexCount = 0;
    let indexType: number = gl.UNSIGNED_SHORT;
    if (entry.indices) {
      ibo = gl.createBuffer()!;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, entry.indices, gl.STATIC_DRAW);
      indexCount = entry.indices.length;
      indexType = entry.indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    }

    // An entity's color is as the screen shows it, and a material's in linear light
    const [cr, cg, cb, ca] = entry.material?.baseColorFactor ?? WHITE;
    const {
      baseColorUri, normalUri, normalScale, emissiveUri, emissiveFactor, metallicRoughnessUri, alphaCutoff,
      roughnessFactor = metallicRoughnessUri ? 1 : undefined, metallicFactor = metallicRoughnessUri ? 1 : 0,
    } = entry.material ?? {};
    const gpu: GpuMesh = {
      vbo, ibo, vertCount: vertexCount, indexCount, indexType, hasUvs, color: [toScreen(cr), toScreen(cg), toScreen(cb), ca],
      roughness: roughnessFactor, metalness: metallicFactor, alphaCutoff,
    };
    entry.gpu = gpu;

    if (baseColorUri) gpu.texture = GlNode.loadMeshTexture(inst, baseColorUri, entry.material);
    if (normalUri && hasUvs) gpu.normalMap = GlNode.loadMeshTexture(inst, normalUri, entry.material);
    gpu.normalScale = normalScale;
    if (metallicRoughnessUri && hasUvs) gpu.surfaceMap = GlNode.loadMeshTexture(inst, metallicRoughnessUri, entry.material);
    gpu.glow = emissiveFactor ?? (emissiveUri ? [1, 1, 1] : undefined);
    if (emissiveUri && hasUvs && gpu.glow?.some(c => c > 0)) gpu.glowMap = GlNode.loadMeshTexture(inst, emissiveUri, entry.material);

    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return id;
  }

  /** Load a texture of a mesh's material, once however many meshes share it. Gives the name it will have. */
  private static loadMeshTexture(inst: GlInstance, picture: string | Blob, { wrap, linear, baseColorUri, alphaCutoff }: MeshMaterial = {}): string {
    const { gl } = inst;
    const blended = picture === baseColorUri && alphaCutoff === undefined;
    // Meshes may read one picture in different ways
    const name = [pictureName(picture), ...wrap ?? [], ...linear === false ? ["hard"] : [], ...blended ? ["blended"] : []].join(" ");
    if (inst.textures.has(name) || inst.loading.has(name)) return name;
    inst.loading.add(name);
    // A glTF image is its numbers, whatever color profile it carries
    GlNode.loadTextureSource(picture, { colorSpaceConversion: "none" }).then((source) => {
      inst.loading.delete(name);
      if (!source) { console.error("[GL] Failed to load mesh texture:", name); return; }
      const tex = GlNode.createTexture(gl, source, linear !== false);
      if (tex) {
        const [across, down] = wrap ?? ["repeat", "repeat"];
        const wraps = { repeat: gl.REPEAT, clamp: gl.CLAMP_TO_EDGE, mirror: gl.MIRRORED_REPEAT };
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wraps[across]);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wraps[down]);
        gl.bindTexture(gl.TEXTURE_2D, null);
        inst.textures.set(name, { tex, w: source.width, h: source.height, clear: blended && hasClearPart(source) });
      }
      if ("close" in source) source.close(); // free the ImageBitmap after upload
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    });
    return name;
  }

  // ── glAtlas ───────────────────────────────────────────────────────────
  // Pre-compute UV rects for a spritesheet: { "$glAtlas": "name", "src": "sheet.png", "cols": 8, "rows": 4 }

  glAtlas(name: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const src = String(r["src"]);
    const cols = Number(r["cols"]) || 1;
    const rows = Number(r["rows"]) || 1;
    const img = new Image();
    img.crossOrigin = "anonymous";
    return new Promise<unknown>((res) => {
      img.onload = () => {
        const smooth = r["linear"] == null || toBooleanValue(r["linear"]), clear = !!inst.mode3d && hasClearPart(img);
        const sheet = GlNode.createTexture(inst.gl, img, false);
        const smoothed = sheet && smooth && cols * rows > 1 ? smoothFrames(inst.gl, sheet, img.width, img.height, cols, rows, GlNode.createProgram) : null;
        // The sheet itself is drawn by a `uv` of one's own
        const tex = smooth ? GlNode.createTexture(inst.gl, img) : sheet;
        if (smooth && sheet) inst.gl.deleteTexture(sheet);
        if (tex) inst.textures.set(name, { tex, w: img.width, h: img.height, clear });
        if (smoothed) {
          const texture = `__frames_${name}`, { frames, ...info } = smoothed;
          inst.textures.set(texture, { ...info, clear });
          inst.atlases.set(name, { texture, frames });
          inst.dirty = true;
          GlNode.scheduleRender(inst);
          res(frames.length);
          return;
        }
        const frames: [number, number, number, number][] = [];
        const uW = 1 / cols, vH = 1 / rows;
        for (let ri = 0; ri < rows; ri++) {
          for (let ci = 0; ci < cols; ci++) {
            frames.push([ci * uW, ri * vH, uW, vH]);
          }
        }
        inst.atlases.set(name, { texture: name, frames });
        inst.dirty = true;
        GlNode.scheduleRender(inst);
        res(frames.length);
      };
      img.onerror = () => {
        console.error("[GL] Failed to load atlas texture:", src);
        res(null);
      };
      img.src = src;
    });
  }

  // ── glAnimate ──────────────────────────────────────────────────────────

  glAnimate(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const slot = inst.store.slot(id);
    if (slot === -1) return null;
    const meta = inst.store.meta[slot]!;
    if (r["stop"]) { meta.anim = undefined; return null; }
    let frames: [number, number, number, number][];
    if (r["atlas"] !== undefined) {
      const atlasName = String(r["atlas"]);
      const atlas = inst.atlases.get(atlasName);
      if (!atlas) { console.error("[GL] Atlas not found:", atlasName); return null; }
      const indices = r["frames"] as number[];
      frames = indices.map(i => atlas.frames[i] ?? atlas.frames[0]);
      meta.textureName = atlas.texture;
    } else {
      frames = r["frames"] as [number, number, number, number][];
    }
    const fps = r["fps"] !== undefined ? Number(r["fps"]) : 12;
    const loop = r["loop"] !== undefined ? toBooleanValue(r["loop"]) : true;
    meta.anim = { frames, fps, loop, current: 0, elapsed: 0 };
    if (frames.length > 0) {
      const d = inst.store.data;
      const b = slot * STRIDE;
      d[b + F_U] = frames[0][0]; d[b + F_V] = frames[0][1];
      d[b + F_UW] = frames[0][2]; d[b + F_UH] = frames[0][3];
    }
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glFrame — set entity UV from atlas frame index ─────────────────────
  // { "$glFrame": "entityId", "atlas": "name", "frame": 5 }

  glFrame(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const slot = inst.store.slot(id);
    if (slot === -1) return null;
    const atlasName = String(r["atlas"]);
    const atlas = inst.atlases.get(atlasName);
    if (!atlas) { console.error("[GL] Atlas not found:", atlasName); return null; }
    const frame = Number(r["frame"]) | 0;
    const uv = atlas.frames[frame];
    if (!uv) return null;
    const d = inst.store.data;
    const b = slot * STRIDE;
    d[b + F_U] = uv[0]; d[b + F_V] = uv[1];
    d[b + F_UW] = uv[2]; d[b + F_UH] = uv[3];
    const meta = inst.store.meta[slot]!;
    meta.textureName = atlas.texture;
    meta.dirty |= DIRTY_VISUAL;
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glTilemap — efficient grid rendering using atlas ──────────────────
  // { "$glTilemap": "level1", "atlas": "tiles", "data": [[1,0,2],[3,1,0]], "tileWidth": 32, "tileHeight": 32 }

  glTilemap(name: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const atlasName = String(r["atlas"]);
    const atlas = inst.atlases.get(atlasName);
    if (!atlas) { console.error("[GL] Atlas not found for tilemap:", atlasName); return null; }
    const data = r["data"] as number[][];
    const tileW = Number(r["tileWidth"]) || 32;
    const tileH = Number(r["tileHeight"]) || 32;
    const z = r["z"] !== undefined ? Number(r["z"]) : -1;
    const existing = inst.tilemaps.get(name);
    const vbo = existing?.vbo ?? inst.gl.createBuffer();
    if (!vbo) return null;
    const { vertData, vertCount } = GlNode.buildTilemapVBO(data, tileW, tileH, atlas.frames);
    const gl = inst.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, vertData, gl.STATIC_DRAW);
    inst.tilemaps.set(name, { vbo, vertCount, textureName: atlas.texture, z, dirty: false, data, atlas: atlasName, tileW, tileH });
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return vertCount / 6;
  }

  // { "$glTilemapSet": "level1", "x": 3, "y": 2, "tile": 5 }
  glTilemapSet(name: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const tm = inst.tilemaps.get(name);
    if (!tm) return null;
    const tx = Number(r["x"]) | 0;
    const ty = Number(r["y"]) | 0;
    const tile = Number(r["tile"]) | 0;
    if (ty >= 0 && ty < tm.data.length && tx >= 0 && tx < (tm.data[0]?.length ?? 0)) {
      tm.data[ty][tx] = tile;
      const atlas = inst.atlases.get(tm.atlas);
      if (atlas) {
        const { vertData, vertCount } = GlNode.buildTilemapVBO(tm.data, tm.tileW, tm.tileH, atlas.frames);
        const gl = inst.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, tm.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, vertData, gl.STATIC_DRAW);
        tm.vertCount = vertCount;
      }
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    }
    return null;
  }

  private static buildTilemapVBO(data: number[][], tileW: number, tileH: number, frames: [number, number, number, number][]): { vertData: Float32Array; vertCount: number } {
    // Count non-empty tiles
    let count = 0;
    for (let r = 0; r < data.length; r++) {
      for (let c = 0; c < data[r].length; c++) {
        if (data[r][c] > 0) count++;
      }
    }
    const vertData = new Float32Array(count * 6 * CORNER); // 6 corners per tile
    let offset = 0;

    const emitVert = (x: number, y: number, u: number, v: number) => {
      vertData[offset++] = x;   // position x
      vertData[offset++] = y;   // position y
      vertData[offset++] = 1;   // r
      vertData[offset++] = 1;   // g
      vertData[offset++] = 1;   // b
      vertData[offset++] = 1;   // a
      vertData[offset++] = u;   // tex u
      vertData[offset++] = v;   // tex v
      vertData[offset++] = 1;   // useTex
    };

    for (let r = 0; r < data.length; r++) {
      for (let c = 0; c < data[r].length; c++) {
        const tileIdx = data[r][c];
        if (tileIdx <= 0) continue;
        const frame = frames[tileIdx] ?? frames[0];
        if (!frame) continue;
        const x0 = c * tileW, y0 = r * tileH;
        const x1 = x0 + tileW, y1 = y0 + tileH;
        const [fu, fv, fuW, fvH] = frame;
        const u1 = fu + fuW, v1 = fv + fvH;
        // Triangle 1: top-left, top-right, bottom-left
        emitVert(x0, y0, fu, fv);
        emitVert(x1, y0, u1, fv);
        emitVert(x0, y1, fu, v1);
        // Triangle 2: top-right, bottom-right, bottom-left
        emitVert(x1, y0, u1, fv);
        emitVert(x1, y1, u1, v1);
        emitVert(x0, y1, fu, v1);
      }
    }
    return { vertData: vertData.subarray(0, offset), vertCount: count * 6 };
  }

  // ── glTrail — attach a trail to an entity ─────────────────────────────
  // { "$glTrail": "player", "length": 20, "width": 2, "color": [1,0,0,1] }

  glTrail(entityId: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const length = r["length"] !== undefined ? Number(r["length"]) : 20;
    const width = r["width"] !== undefined ? Number(r["width"]) : 2;
    const rawColor = (r["color"] ?? [1, 1, 1, 1]) as number[];
    const color: [number, number, number, number] = [rawColor[0] ?? 1, rawColor[1] ?? 1, rawColor[2] ?? 1, rawColor[3] ?? 1];
    inst.trails.set(entityId, { entityId, length, width, color, points: new Float32Array(length * 2), head: 0, count: 0 });
    return null;
  }

  // { "$glTrailRemove": "player" }
  glTrailRemove(entityId: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    GlNode.getInstance(context, store).trails.delete(String(entityId));
    return null;
  }

  // ── glRaycast — cast a ray and return sorted hits ─────────────────────
  // { "$glRaycast": true, "from": [0, 0, 0], "dir": [1, 0, 0], "mask": ["enemy"] }

  glRaycast(_value: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    if (r["from"] == null || r["dir"] == null) return [];
    const from = toVec(r["from"], SPACE_DIMS), dir = toVec(r["dir"], SPACE_DIMS);
    const maskArr = r["mask"] !== undefined ? r["mask"] as string[] : null;
    const maskSet = maskArr ? new Set(maskArr) : null;
    return raycastStore(inst.store, from[0], from[1], from[2] ?? 0, dir[0], dir[1], dir[2] ?? 0, maskSet);
  }

  // ── glText ─────────────────────────────────────────────────────────────

  glText(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const text = String(r["text"]);
    const font = r["font"] ? String(r["font"]) : "16px sans-serif";
    const fill = r["fill"] ? String(r["fill"]) : "#ffffff";
    let slot = inst.store.slot(id);
    if (slot === -1) {
      const x = r["x"] !== undefined ? Number(r["x"]) : 0;
      const y = r["y"] !== undefined ? Number(r["y"]) : 0;
      const z = r["z"] !== undefined ? Number(r["z"]) : 0;
      const pinned = r["pinned"] !== undefined ? toBooleanValue(r["pinned"]) : true;
      slot = inst.store.add(id, "quad", "default", ["default"], undefined, {
        translation: [x, y, z], scale: [1, 1, 0], color: [1, 1, 1, 1], visible: true, pinned,
      });
      if (z !== 0) { inst.store.zDirty = true; inst.store.zDirtyCount++; }
    }
    const meta = inst.store.meta[slot]!;
    const d = inst.store.data;
    const b = slot * STRIDE;

    // MSDF path: explicit `msdf: "<glFont name>"` → letters from the font's atlas
    // (crisp at any scale), no canvas texture. Else the canvas Tier-1 path (`font` is a
    // CSS font string). The two selectors are separate so there's no ambiguity.
    const msdfName = r["msdf"] !== undefined ? String(r["msdf"]) : null;
    const msdfFont = msdfName ? inst.msdfFonts.get(msdfName) : undefined;
    if (msdfName && msdfFont) {
      const size = r["size"] !== undefined ? Number(r["size"]) : 32;
      meta.text = { content: text, font, fill, msdf: { font: msdfName, size } };
      meta.textureName = undefined;
      const layout = entityTextLayout(meta.text, msdfFont.font, size);
      d[b + F_SX] = r["w"] !== undefined ? Number(r["w"]) : layout.width;
      d[b + F_SY] = r["h"] !== undefined ? Number(r["h"]) : layout.height;
    } else {
      if (msdfName) console.error(`[GL] glText '${id}': no MSDF font '${msdfName}' (register it with glFont)`);
      meta.text = { content: text, font, fill };
      meta.textureName = `__text_${id}`;
      renderTextTexture(inst, id, meta, GlNode.createTexture);
      const texInfo = inst.textures.get(meta.textureName);
      if (texInfo) {
        d[b + F_SX] = r["w"] !== undefined ? Number(r["w"]) : texInfo.w;
        d[b + F_SY] = r["h"] !== undefined ? Number(r["h"]) : texInfo.h;
      }
    }
    inst.store.invalidateWorldTransform(slot);
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glShader ───────────────────────────────────────────────────────────

  glShader(name: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    let vert = r["vert"] ? String(r["vert"]) : VERT_SRC;
    let frag = r["frag"] ? String(r["frag"]) : FRAG_SRC;
    if (inst.mode3d) ({ vert, frag } = readPerCopy(vert, frag));
    const program = GlNode.createProgram(inst.gl, vert, frag);
    if (!program) { console.error("[GL] Failed to compile shader:", name); return null; }
    const gl = inst.gl;
    const uniforms: Record<string, WebGLUniformLocation | null> = {
      u_transform: gl.getUniformLocation(program, "u_transform"),
      u_projection: gl.getUniformLocation(program, "u_projection"),
      u_color: gl.getUniformLocation(program, "u_color"),
      u_uvRect: gl.getUniformLocation(program, "u_uvRect"),
      u_useTexture: gl.getUniformLocation(program, "u_useTexture"),
      u_texture: gl.getUniformLocation(program, "u_texture"),
      u_time: gl.getUniformLocation(program, "u_time"),
      u_resolution: gl.getUniformLocation(program, "u_resolution"),
      u_view: gl.getUniformLocation(program, "u_view"),
      u_lightDir: gl.getUniformLocation(program, "u_lightDir"),
      u_ambient: gl.getUniformLocation(program, "u_ambient"),
    };
    // Cache the a_position attrib location once (mirrors the default program
    // at setup) instead of querying it per entity per frame in drawSingleEntity.
    const aPosition = gl.getAttribLocation(program, "a_position");
    inst.shaders.set(name, { program, uniforms, aPosition });
    return null;
  }

  // ── glBlur ─────────────────────────────────────────────────────────────

  glBlur(radius: number, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, store);
    inst.blur = radius > 0 ? { radius } : null;
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glTransition ──────────────────────────────────────────────────────

  glTransition(_value: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const duration = r["duration"] !== undefined ? Number(r["duration"]) : 0.5;
    inst.transition = { type: "fade", duration, elapsed: 0 };
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glTween ────────────────────────────────────────────────────────────

  glTween(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const slot = inst.store.slot(id);
    if (slot === -1) return null;
    const duration = r["duration"] !== undefined ? Number(r["duration"]) : 0.3;
    const easingName = r["easing"] ? String(r["easing"]) : "easeOutQuad";
    const easing = EASINGS[easingName] ?? EASINGS.linear;
    const d = inst.store.data;
    const b = slot * STRIDE;
    const fields: number[] = [];
    const starts: number[] = [];
    const ends: number[] = [];
    for (const [key, offset] of Object.entries(TWEENABLE_KEYS)) {
      if (r[key] !== undefined) {
        fields.push(offset);
        starts.push(d[b + offset]);
        ends.push(Number(r[key]));
      }
    }
    if (r["color"] !== undefined) {
      const c = r["color"] as number[];
      const colorFields = [F_CR, F_CG, F_CB, F_CA];
      for (let i = 0; i < Math.min(4, c.length); i++) {
        fields.push(colorFields[i]);
        starts.push(d[b + colorFields[i]]);
        ends.push(c[i]);
      }
    }
    if (fields.length === 0) {
      console.error(`[GL] glTween '${id}': nothing to animate, it takes ${Object.keys(TWEENABLE_KEYS).join(", ")} and color`);
      return null;
    }
    cancelConflictingTweens(inst.tweens, id, fields);
    // Settles when the tween does, which is what the resolver's global `$then`
    // waits on; without `$then`, a step list waits here.
    return new Promise<null>(done => {
      inst.tweens.push({ id, fields, starts, ends, duration, elapsed: 0, easing, done: () => done(null) });
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    });
  }

  // ── glSsao (screen-space ambient occlusion) ────────────────────────────
  // Usage: { "$glSsao": true, "radius": 0.5, "bias": 0.025, "intensity": 1.5 }
  //        { "$glSsao": false } to disable
  glSsao(enabled: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    if (!enabled || enabled === "false") { inst.ssao = null; return null; }
    inst.ssao = {
      radius: Number(r["radius"] ?? 0.5),
      bias: Number(r["bias"] ?? 0.025),
      intensity: Number(r["intensity"] ?? 1.5),
    };
    if (!inst.ssaoProg) initSsao(inst, GlNode.createProgram);
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glParticle (GPU-accelerated stateless particle emitter) ─────────────
  // Simple burst: { "$glParticle": true, "x": 10, "y": 5, "z": 0, "count": 20,
  //                 "speed": 5, "life": 1, "size": 0.3, "sizeEnd": 0,
  //                 "color": [1,0.5,0,1], "colorEnd": [1,0,0,0] }
  // Create named emitter: { "$glParticle": "create", "id": "fire", "max": 5000,
  //                         "life": 1.5, "speed": 3, "continuous": true, "rate": 500 }
  // Emit burst: { "$glParticle": "emit", "id": "fire", "x": 0, "y": 0, "z": 0, "count": 100 }
  // Destroy: { "$glParticle": "destroy", "id": "fire" }
  glParticle(action: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    if (!inst.gpuParticleProg) initGpuParticleProgram(inst, GlNode.createProgram);
    const gl = inst.gl;
    const actionStr = String(action);

    if (actionStr === "destroy") {
      const id = String(r["id"] ?? "default");
      const em = inst.gpuParticles.get(id);
      if (em) { gl.deleteBuffer(em.vbo); inst.gpuParticles.delete(id); }
      return null;
    }

    if (actionStr === "emit") {
      const id = String(r["id"] ?? "default");
      const emitter = inst.gpuParticles.get(id);
      if (!emitter) return null;
      const count = Number(r["count"] ?? 10);
      const x = r["x"] !== undefined ? Number(r["x"]) : emitter.x;
      const y = r["y"] !== undefined ? Number(r["y"]) : emitter.y;
      const z = r["z"] !== undefined ? Number(r["z"]) : emitter.z;
      emitGpuParticles(inst, emitter, x, y, z, count);
      inst.dirty = true;
      GlNode.scheduleRender(inst);
      return null;
    }

    const isCreate = actionStr === "create";
    const id = isCreate ? String(r["id"] ?? "default") : "__burst_" + (++GlNode._burstId);
    const count = Number(r["count"] ?? (isCreate ? 5000 : 10));
    const maxP = Number(r["max"] ?? (isCreate ? Math.max(count, 5000) : Math.max(count * 4, 200)));
    const life = Number(r["life"] ?? 1.0);
    const grav = (r["gravity"] ?? [0, 0, 0]) as number[];
    const color = (r["color"] ?? [1, 1, 1, 1]) as number[];
    const colorEnd = (r["colorEnd"] ?? [color[0], color[1], color[2], 0]) as number[];

    const old = inst.gpuParticles.get(id);
    if (old) gl.deleteBuffer(old.vbo);

    const vbo = gl.createBuffer()!;
    const data = new Float32Array(maxP * GPU_PARTICLE_INST_STRIDE);
    for (let i = 0; i < maxP; i++) data[i * GPU_PARTICLE_INST_STRIDE + 3] = -1e6;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);

    const emitter: GpuParticleEmitter = {
      id, maxParticles: maxP, lifetime: life,
      gravity: [grav[0] ?? 0, grav[1] ?? 0, grav[2] ?? 0],
      head: 0, lastEmit: -Infinity, burst: !isCreate, data, vbo,
      x: 0, y: 0, z: 0,
      speed: Number(r["speed"] ?? 3),
      spread: Number(r["spread"] ?? Math.PI * 2),
      dirX: Number(r["dirX"] ?? 0),
      dirY: Number(r["dirY"] ?? -1),
      dirZ: Number(r["dirZ"] ?? 0),
      size: Number(r["size"] ?? 0.3),
      sizeEnd: r["sizeEnd"] !== undefined ? Number(r["sizeEnd"]) : 0,
      color: [color[0], color[1], color[2], color[3] ?? 1],
      colorEnd: [colorEnd[0], colorEnd[1], colorEnd[2], colorEnd[3] ?? 0],
      continuous: !!r["continuous"],
      rate: Number(r["rate"] ?? 100),
      accumulator: 0,
      texture: r["texture"] ? String(r["texture"]) : null,
      blend: (r["blend"] ?? "additive") as "additive" | "normal",
    };

    inst.gpuParticles.set(id, emitter);

    if (!emitter.continuous || !isCreate) {
      const x = r["x"] !== undefined ? Number(r["x"]) : 0;
      const y = r["y"] !== undefined ? Number(r["y"]) : 0;
      const z = r["z"] !== undefined ? Number(r["z"]) : 0;
      emitGpuParticles(inst, emitter, x, y, z, count);
    }

    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  private static _burstId = 0;



  // ── Internal helpers ────────────────────────────────────────────────────

  /** The instance drawing the store a step names in `store` (or the only store),
   *  from the resolver's own GlNode. */
  private static getInstance(context: Context, name: unknown): GlInstance {
    const store = EntityNode.getStore(context, name);
    const node = getResolver(context).getNode("glInit");
    const inst = node instanceof GlNode ? node.instances.get(store.name) : undefined;
    if (!inst) throw new Error(`The entity store "${store.name}" has no gl canvas: glInit draws one`);
    return inst;
  }

  private static resolveCanvas(selector: string): HTMLCanvasElement | null {
    let el = document.querySelector(selector) as HTMLElement | null;
    if (!el) el = document.getElementById(selector);
    if (!el) return null;
    if (el instanceof HTMLCanvasElement) return el;
    const canvas = document.createElement("canvas");
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    el.appendChild(canvas);
    _madeCanvases.add(canvas);
    return canvas;
  }

  private static destroyInstance(inst: GlInstance): void {
    inst.destroyed = true;
    settleTweens(inst.tweens);
    if (inst.rafId !== null) { cancelAnimationFrame(inst.rafId); inst.rafId = null; }
    if (inst.resizeObserver) inst.resizeObserver.disconnect();
    // Clean up textures
    for (const name of [...inst.pictures.keys()]) removePicture(inst, name);
    for (const { tex } of inst.textures.values()) inst.gl.deleteTexture(tex);
    for (const { tex } of inst.textCache.values()) inst.gl.deleteTexture(tex);
    for (const { program } of inst.shaders.values()) inst.gl.deleteProgram(program);
    inst.batch.destroy();
    // Post-processing cleanup
    const gl = inst.gl;
    deleteFBOs(inst);
    deleteOutlinePasses(inst);
    gl.deleteProgram(inst.snapshotProg);
    if (inst.postProg) gl.deleteProgram(inst.postProg);
    if (inst.blurProg) gl.deleteProgram(inst.blurProg);
    if (inst.postQuadBuf) gl.deleteBuffer(inst.postQuadBuf);
    // Skybox cleanup
    if (inst.skyboxProg) gl.deleteProgram(inst.skyboxProg);
    if (inst.skyboxBuf) gl.deleteBuffer(inst.skyboxBuf);
    // Light cleanup
    gl.deleteTexture(inst.lights.dataTex);
    gl.deleteTexture(inst.lights.cellsTex);
    gl.deleteTexture(inst.lights.shadows.tex);
    gl.deleteFramebuffer(inst.lights.shadows.fbo);
    inst.lights.shadows.pass?.delete();
    // Shadow cleanup
    if (inst.shadowFbo) gl.deleteFramebuffer(inst.shadowFbo);
    if (inst.shadowTex) gl.deleteTexture(inst.shadowTex);
    inst.shadowPass?.delete();
    inst.ssaoDepthPass?.delete();
    // 3D cleanup
    if (inst.prog3d) gl.deleteProgram(inst.prog3d);
    if (inst.prog3dBuf) gl.deleteBuffer(inst.prog3dBuf);
    if (inst.progInst) gl.deleteProgram(inst.progInst);
    if (inst.instanceBuf) gl.deleteBuffer(inst.instanceBuf);
    for (const buf of inst.geoVBOs.values()) gl.deleteBuffer(buf);
    if (inst.metricsEl) inst.metricsEl.remove();
    giveUpContext(inst.canvas, gl);
    // One made for a container goes, and the next `glInit` makes another
    if (_madeCanvases.has(inst.canvas)) inst.canvas.remove();
  }

  // ── 3D program init ───────────────────────────────────────────────────

  // ── FBO helpers ────────────────────────────────────────────────────────

  // ── Texture helpers ─────────────────────────────────────────────────────

  private static createTexture(gl: WebGL2RenderingContext, source: ImageBitmap | HTMLImageElement | HTMLCanvasElement, linear = true): WebGLTexture | null {
    return uploadPicture(gl, source, linear, GlNode.createProgram);
  }

  /** Parse a `skybox` setting: a texture name string, a `{texture, intensity,
   *  rotation}` object, or false/null to disable. The named texture (LDR or HDR)
   *  is drawn as an equirectangular backdrop. */
  private static parseSkybox(r: Record<string, unknown>): GlInstance["envSky"] {
    const v = r["skybox"];
    if (v == null || v === false) return null;
    if (typeof v === "string") return { texture: v, intensity: 1, rotation: 0 };
    if (typeof v === "object") {
      const o = v as Record<string, unknown>;
      return {
        texture: String(o.texture ?? ""),
        intensity: o.intensity !== undefined ? Number(o.intensity) : 1,
        rotation: o.rotation !== undefined ? Number(o.rotation) : 0,
      };
    }
    return null;
  }

  /** Upload RGB float pixels (e.g. a decoded HDR equirect) as a texture. Its three
   *  channels share an exponent, as an .hdr file's do, a format WebGL2 can filter;
   *  it can't filter 32-bit floats without an extension, and samples them as black. */
  private static createFloatTexture(
    gl: WebGL2RenderingContext, w: number, h: number, rgb: Float32Array,
  ): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB9_E5, w, h, 0, gl.RGB, gl.FLOAT, rgb);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }


  // ── Render loop ─────────────────────────────────────────────────────────

  private static dispatchOnFrame(inst: GlInstance, time: number, delta: number): void {
    if (!inst.onFrame || !inst.frameContext) return;

    inst.onFrameLatestTime = time;
    // The run that is waiting makes up for this frame too
    inst.onFrameLatestDelta = inst.onFrameDeferred ? inst.onFrameLatestDelta + delta : delta;

    if (inst.onFrameRunning) inst.onFramePending = true;
    else if (!inst.onFrameDeferred) GlNode.startOnFrame(inst);
  }

  /** Run `onFrame` now, or after the browser has painted and handled input when the last run went over budget. */
  private static startOnFrame(inst: GlInstance): void {
    if (inst.onFrameLastDuration <= inst.onFrameBudgetMs) {
      GlNode.runOnFrameOnce(inst);
      return;
    }
    // Only a task lets the browser do those first: a microtask runs before them
    inst.onFrameDeferred = true;
    setTimeout(() => {
      inst.onFrameDeferred = false;
      GlNode.runOnFrameOnce(inst);
    });
  }

  private static runOnFrameOnce(inst: GlInstance): void {
    if (!inst.onFrame || !inst.frameContext || inst.destroyed) return;

    inst.onFrameRunning = true;
    const frameCtx = childContext(inst.frameContext, {
      glTime: inst.onFrameLatestTime,
      glDelta: inst.onFrameLatestDelta,
    });

    const _t0 = performance.now();
    const drain = (): void => {
      inst.onFrameLastDuration = performance.now() - _t0;
      inst.onFrameRunning = false;
      if (inst.onFramePending) {
        inst.onFramePending = false;
        GlNode.startOnFrame(inst);
      }
    };

    let r: unknown;
    try {
      r = runSteps(inst.onFrame, frameCtx);
    } catch (err) {
      console.error("[GL] Error in onFrame steps:", err);
      drain();
      return;
    }

    if (r instanceof Promise) {
      r.catch(err => console.error("[GL] Error in onFrame steps:", err)).finally(drain);
    } else {
      drain();
    }
  }

  static scheduleRender(inst: GlInstance): void {
    if (inst.rafId !== null || inst.destroyed) return;
    inst.rafId = requestAnimationFrame((time) => {
      inst.rafId = null;
      const delta = inst.lastTime ? (time - inst.lastTime) / 1000 : 0;
      inst.lastTime = time;

      // In 2D too, where particles aren't drawn
      removeSpentBursts(inst);

      // Update tweens (animations are ticked inline during render)
      GlNode.tickTweensAndSchedule(inst, delta);

      // Update trail positions (auto-remove if entity gone)
      if (updateTrails(inst)) inst.dirty = true;

      // Camera follow + shake
      if (updateCameraFollow(inst)) inst.dirty = true;
      for (const camera of [inst.camera, ...inst.cameras.values()]) {
        if (!updateCameraShake(camera, delta)) continue;
        inst.dirty = true;
        GlNode.scheduleRender(inst);
      }

      // Transition tick
      if (inst.transition) {
        inst.transition.elapsed += delta;
        if (inst.transition.elapsed >= inst.transition.duration) {
          inst.transition = null;
        }
        inst.dirty = true;
        GlNode.scheduleRender(inst);
      }

      // Keep rendering while blur is active (in case scene changes underneath)
      if (inst.blur) {
        inst.dirty = true;
      }

      // Apply fixed-timestep interpolation for smooth rendering.
      // Skip interpolation entirely when not rendering this frame — the apply/restore
      // round trip is O(N) and pointless if no draw call follows. Skip for the
      // camera-follow entity so camera and rendered position use the same raw
      // physics position (prevents jitter).
      const store = inst.store;
      const willRender = inst.dirty;
      // Compute interpolated RENDER positions into store.renderPos (read-only over
      // the physics state — safe while a worker writes store.data). The renderer
      // reads visible transforms from renderPos; data stays physics-truth. The
      // camera-follow entity is rendered raw so it doesn't jitter vs the camera.
      const followSlot = (willRender && inst.camera.follow) ? store.slot(inst.camera.follow) : -1;
      if (willRender) store.computeRenderPositions(followSlot);

      const _rt0 = performance.now();
      if (willRender) {
        const draw = () => GlNode.draw(inst, delta, inst.camera, canvasTarget(inst.canvas));
        if (inst.passTimer) inst.passTimer.measure(draw);
        else draw();
      }
      const _rt1 = performance.now();

      if (inst.onFrame && inst.frameContext) {
        GlNode.dispatchOnFrame(inst, time, delta);
        GlNode.scheduleRender(inst);
      }

      const _rt2 = performance.now();

      // Performance metrics
      if (inst.metrics && inst.metricsEl) {
        inst.passTimer?.collect();
        inst.metricsFrames++;
        inst.metricsTime += delta;
        if (inst.metricsTime >= 0.5) {
          inst.metricsFps = Math.round(inst.metricsFrames / inst.metricsTime);
          inst.metricsFrames = 0;
          inst.metricsTime = 0;
          inst.metricsEl.textContent =
            `FPS: ${inst.metricsFps}\n` +
            `Entities: ${inst.store.count}\n` +
            `Draw calls: ${inst.metricsDrawCalls}\n` +
            (inst.passTimer?.describe() ?? "");
        }
      }

      // Render perf trace
      _glPerfAccum.render += _rt1 - _rt0;
      _glPerfAccum.onFrame += _rt2 - _rt1;
      _glPerfAccum.frames++;
      if (_glDebug && time - _glPerfLastLog > 2000) {
        const n = _glPerfAccum.frames || 1;
        console.log(
          `[GL] ${n} frames/2s | render: ${(_glPerfAccum.render / n).toFixed(2)}ms | ` +
          `onFrame: ${(_glPerfAccum.onFrame / n).toFixed(2)}ms`
        );
        _glPerfAccum = { render: 0, onFrame: 0, frames: 0 };
        _glPerfLastLog = time;
      }
    });
  }

  private static tickTweensAndSchedule(inst: GlInstance, dt: number): void {
    // A finished tween settles its step, whose continuation may change the scene
    // again, so one more frame is scheduled after the last tween ends.
    const finished = tickTweens(inst, dt);
    if (inst.tweens.length > 0 || finished) GlNode.scheduleRender(inst);
  }

  /** Draw the scene as a camera sees it now, without any time going by, into a picture of its own. */
  private static drawSnapshot(inst: GlInstance, camera: GlCamera, width: number, height: number, transparent: boolean): ImageData {
    const { gl, store } = inst;
    const frame = createFBO(gl, width, height);
    if (!frame) throw new Error("$glSnapshot could not draw the picture");
    try {
      updateCameraFollow(inst);
      store.computeRenderPositions(inst.camera.follow ? store.slot(inst.camera.follow) : -1);
      GlNode.draw(inst, 0, camera, { fbo: frame.fbo, width, height, transparent, effects: true });
      return readFrame(inst, frame.tex, width, height, GlNode.createProgram);
    } finally {
      gl.deleteFramebuffer(frame.fbo);
      gl.deleteTexture(frame.tex);
      if (!hasEffects(inst)) deleteFBOs(inst);
      // The next frame has the shadows and buffers fit the canvas again
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    }
  }

  /** Draw what a camera sees, after the pictures of others that are on something in it. */
  private static draw(inst: GlInstance, delta: number, camera: GlCamera, target: FrameTarget): void {
    const main = inst.camera;
    inst.metricsDrawCalls = 0;
    try {
      lookThrough(inst, camera, target);
      if (inst.cameras.size > 0 && GlNode.drawPictures(inst)) lookThrough(inst, camera, target);
      GlNode.render(inst, delta);
    } finally {
      // `glHit` goes by where the view is on the canvas
      lookThrough(inst, main, canvasTarget(inst.canvas));
    }
  }

  /** Draw the pictures that are in view, on something or in one another. Gives whether there are any. */
  private static drawPictures(inst: GlInstance): boolean {
    const { gl, cameras } = inst;
    const views = new Map<string, FrameTarget & { camera: GlCamera; picture: CameraPicture }>();
    // It goes on through those that are added along the way
    const shown = new Set(findShown(inst));
    for (const name of shown) {
      const camera = cameras.get(name), picture = camera?.size && findPicture(inst, name, camera.size);
      if (!camera || !picture) continue;
      const { width, height, scene: { fbo } } = picture, view = { camera, picture, fbo, width, height, transparent: false, effects: false };
      views.set(name, view);
      lookThrough(inst, camera, view);
      for (const other of findShown(inst)) shown.add(other);
    }
    // One in a picture was found after it, and is drawn before it
    for (const view of [...views.values()].reverse()) {
      lookThrough(inst, view.camera, view);
      GlNode.render(inst, 0);
      finishPicture(gl, view.picture);
    }
    return views.size > 0;
  }

  private static render(inst: GlInstance, delta: number): void {
    const { gl, program, positionBuf, store, target } = inst;
    inst.dirty = false;

    /** Have the time the card takes from here on count for a pass, when that is measured. */
    const time = (pass: Pass) => inst.passTimer?.start(inst.camera.size ? "Cameras" : pass);
    time("Scene");

    const { width: cw, height: ch, transparent } = target;
    const [red, green, blue, alpha] = inst.clearColor;
    // Nothing is behind the picture of a camera to be seen through it
    const clearColor: GlInstance["clearColor"] = transparent ? [0, 0, 0, 0] : [red, green, blue, target.effects ? alpha : 1];
    const [vw, vh] = viewSize(inst);

    const outlined = inst.mode3d && target.effects ? findOutlined(store) : [];
    const needsPost = target.effects && (target.fbo !== null || hasEffects(inst) || outlined.length > 0) && ensureFBOs(inst, GlNode.createProgram);
    inst.drawnTo = needsPost && inst.fboScene ? inst.fboScene.fbo : target.fbo;
    gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);

    // Clear entire canvas (or FBO)
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(...clearColor);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Sort by z if needed — delegates to EntityStore so slotToOrderIdx is rebuilt atomically
    if (store.zDirty) store.sortByZ();

    // Build camera matrix
    const cam = inst.camera;
    const totalRotation = cam.rotation + cam.shakeAngle;
    const cosR = Math.cos(-totalRotation * Math.PI / 180);
    const sinR = Math.sin(-totalRotation * Math.PI / 180);
    const z = cam.zoom || 1;

    // Projection: virtual coords → NDC, with camera transform
    // Camera: translate(-cam.x, -cam.y) then scale(zoom) around center
    const cx = vw / 2, cy = vh / 2;
    // Combined: projection * cameraCenter * zoom * rotate * cameraUncenter * translate
    // For simplicity, build as: T(cx,cy) * S(z) * R * T(-cx,-cy) * T(-camX,-camY) * projection
    // But we can fold it all into one mat3:
    const tx = -cam.x + cam.shakeX;
    const ty = -cam.y + cam.shakeY;
    // Step 1: translate by (-camX, -camY)
    // Step 2: translate by (-cx, -cy) to center
    // Step 3: scale by zoom, rotate
    // Step 4: translate back by (cx, cy)
    // Step 5: project to NDC
    // Combined offset after step 1+2: (tx - cx, ty - cy)
    const ox = tx - cx, oy = ty - cy;
    // After rotate+scale: (ox*cosR*z - oy*sinR*z, ox*sinR*z + oy*cosR*z)
    // After step 4: add (cx, cy)
    const fx = z * cosR * ox - z * sinR * oy + cx;
    const fy = z * sinR * ox + z * cosR * oy + cy;

    // P * V in column-major order
    // P = [2/vw, 0, -1; 0, -2/vh, 1; 0, 0, 1]
    // V = T(cx,cy) * S(z) * R * T(-cx-camX, -cy-camY)
    const projCam = _projCam9;
    projCam[0] = 2 * z * cosR / vw; projCam[1] = -2 * z * sinR / vh; projCam[2] = 0;
    projCam[3] = -2 * z * sinR / vw; projCam[4] = -2 * z * cosR / vh; projCam[5] = 0;
    projCam[6] = 2 * fx / vw - 1; projCam[7] = -2 * fy / vh + 1; projCam[8] = 1;

    // Base projection (no camera) for pinned entities
    const projBase = _projBase9;
    projBase[0] = 2 / vw; projBase[1] = 0; projBase[2] = 0;
    projBase[3] = 0; projBase[4] = -2 / vh; projBase[5] = 0;
    projBase[6] = -1; projBase[7] = 1; projBase[8] = 1;

    const d = store.data;
    const rp = store.renderPos; // interpolated render positions (3/slot: x,y,z)
    const rq = store.renderRot; // and rotations (4/slot: a quaternion)
    let drawCalls = 0;
    let currentTexture: WebGLTexture | null = null;

    if (inst.mode3d) placeModels(inst);
    const { models, distances } = inst;

    // ── Lights, and what each that casts shadows sees ──────────────────────
    if (inst.mode3d) {
      collectLights(inst);
      inst.casters.known = undefined;
      if (inst.shadow || inst.lights.shadows.used.length > 0) time("Shadows");
      renderShadowPass(inst, GlNode.createProgram);
      renderLightShadows(inst, GlNode.createProgram);
    }

    // ── SSAO depth + sampling + blur passes (before main 3D render) ──────
    if (inst.mode3d && inst.ssao && target.effects) {
      time("SSAO");
      renderSsaoPass(inst, clearColor);
    }
    time("Scene");

    // The passes above draw to viewports of their own.
    gl.viewport(inst.vpOffsetX, ch - inst.vpOffsetY - inst.vpHeight, inst.vpWidth, inst.vpHeight);

    // ── 3D mode setup ───────────────────────────────────────────────────────
    const is3d = inst.mode3d && inst.prog3d && inst.prog3dLocs && inst.progInst && inst.progInstLocs;
    if (is3d) {
      gl.enable(gl.DEPTH_TEST);
      uploadLights(inst);
      const locs3d = inst.prog3dLocs!;
      gl.useProgram(inst.prog3d);
      setCameraMatrices(inst);
      gl.uniformMatrix4fv(locs3d.uProjection, false, _projM);
      gl.uniformMatrix4fv(locs3d.uView, false, _viewM);
      setSceneUniforms(gl, inst, locs3d, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z);

      // Set up instanced program uniforms (shared view/projection/light)
      const il = inst.progInstLocs!;
      gl.useProgram(inst.progInst);
      gl.uniformMatrix4fv(il.uProjection, false, _projM);
      gl.uniformMatrix4fv(il.uView, false, _viewM);
      setSceneUniforms(gl, inst, il, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z);
      gl.useProgram(inst.prog3d); // restore for non-batchable entities

      // ── Equirect env skybox (LDR panorama / HDR) — takes priority over the
      //    procedural gradient when an env texture is set ──────────────────────
      const envSky = transparent ? null : inst.envSky;
      const envTex = envSky ? inst.textures.get(envSky.texture) : undefined;
      if (envSky && envTex) {
        if (!inst.envSkyProg) inst.envSkyProg = initEquirectSky(gl, GlNode.createProgram);
        const invVP = mat4Invert(mat4Multiply(_projM, _viewM));
        if (inst.envSkyProg && invVP) {
          drawEquirectSky(gl, inst.envSkyProg, envTex.tex, invVP, envSky.intensity, envSky.rotation, !!envTex.float);
          drawCalls++;
          gl.useProgram(inst.prog3d); // restore
        }
      } else if (!transparent && inst.skyTop && inst.skyBottom && inst.skyboxProg && inst.skyboxLocs && inst.skyboxBuf) {
      // ── Procedural gradient skybox (fallback) ──────────────────────────────
        // Where the sun is on the screen: project a point far toward the first directional light
        const ld = inst.lights.sunDirs;
        const sx = cam.x + cam.shakeX - ld[0] * 1000;
        const sy = cam.y + cam.shakeY - ld[1] * 1000;
        const sz = cam.z - ld[2] * 1000;
        // Multiply by view matrix
        const v = _viewM;
        const vx = v[0] * sx + v[4] * sy + v[8] * sz + v[12];
        const vy = v[1] * sx + v[5] * sy + v[9] * sz + v[13];
        const vz = v[2] * sx + v[6] * sy + v[10] * sz + v[14];
        const vw = v[3] * sx + v[7] * sy + v[11] * sz + v[15];
        // Multiply by projection matrix
        const p = _projM;
        const cx2 = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw;
        const cy2 = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw;
        const cw2 = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw;
        // Far off the screen when it is behind the camera, or there is none
        const ahead = inst.lights.suns > 0 && vz < 0;
        const sunNdcX = ahead ? cx2 / cw2 : 100;
        const sunNdcY = ahead ? cy2 / cw2 : 100;

        gl.depthMask(false);
        gl.disable(gl.DEPTH_TEST);
        const sl = inst.skyboxLocs;
        gl.useProgram(inst.skyboxProg);
        gl.uniform3fv(sl.uSkyTop, inst.skyTop);
        gl.uniform3fv(sl.uSkyBottom, inst.skyBottom);
        gl.uniform2f(sl.uSunPos, sunNdcX, sunNdcY);
        gl.uniform1f(sl.uAspect, inst.vpWidth / inst.vpHeight);
        gl.bindBuffer(gl.ARRAY_BUFFER, inst.skyboxBuf);
        gl.enableVertexAttribArray(sl.aPosition);
        gl.vertexAttribPointer(sl.aPosition, 2, gl.FLOAT, false, 0, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disableVertexAttribArray(sl.aPosition);
        drawCalls++;
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        gl.useProgram(inst.prog3d); // restore
      }
    }

    // ── Culling bounds (2D only) ────────────────────────────────────────────
    // What the camera sees in world coords, as the box around it when it is turned
    const halfW = (vw * Math.abs(cosR) + vh * Math.abs(sinR)) / (2 * z);
    const halfH = (vw * Math.abs(sinR) + vh * Math.abs(cosR)) / (2 * z);
    const camCX = cx - tx, camCY = cy - ty;
    const cullL = camCX - halfW, cullR = camCX + halfW;
    const cullT = camCY - halfH, cullB = camCY + halfH;
    // Pinned entities use virtual viewport bounds
    const pinnedL = 0, pinnedR = vw, pinnedT = 0, pinnedB = vh;

    // ── Batch state ──────────────────────────────────────────────────────────
    const { batch } = inst;
    batch.open();
    let batchPinned = false;
    let batchBlend: string | undefined;
    /** Whether the program of entities drawn alone in 2D is in use. */
    let single = false;

    const applyBlendMode = (mode: string | undefined) => {
      switch (mode) {
        case "additive": gl.blendFunc(gl.SRC_ALPHA, gl.ONE); break;
        case "multiply": gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
        case "screen": gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
        default: gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
      }
    };

    // ── Helpers ──────────────────────────────────────────────────────────────

    const switchToSingleProg = () => {
      batch.release();
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, positionBuf);
      gl.enableVertexAttribArray(inst.aPosition);
      gl.vertexAttribPointer(inst.aPosition, 2, gl.FLOAT, false, 0, 0);
      gl.uniform1i(inst.uTexture, 0);
      single = true;
    };

    const flushBatch = () => {
      applyBlendMode(batchBlend);
      const draws = batch.flush(batchPinned ? projBase : projCam);
      if (batchBlend) applyBlendMode(undefined); // restore normal
      if (draws === 0) return;
      drawCalls += draws;
      single = false;
      currentTexture = null; // the batch binds its own
    };

    /** Set `_xform9` to put an entity's geometry, made at `w` by `h` to the unit, where the entity is in 2D. */
    const placeEntity = (slot: number, meta: EntityMeta, w: number, h: number) => {
      const b = slot * STRIDE, wt = meta.parent ? store.getWorldTransform(slot, true) : null;
      const qz = wt ? wt[8] : store.renderRot[slot * 4 + 2], qw = wt ? wt[9] : store.renderRot[slot * 4 + 3];
      const cos = qw * qw - qz * qz, sin = 2 * qz * qw;
      const ew = d[b + F_SX], eh = d[b + F_SY], inPlace = store.turnsInPlace(slot) ? 0.5 : 0;
      _xform9[0] = w * cos; _xform9[1] = w * sin; _xform9[2] = 0;
      _xform9[3] = -h * sin; _xform9[4] = h * cos; _xform9[5] = 0;
      _xform9[6] = (wt ? wt[0] : rp[slot * 3]) + (ew - ew * cos + eh * sin) * inPlace;
      _xform9[7] = (wt ? wt[1] : rp[slot * 3 + 1]) + (eh - ew * sin - eh * cos) * inPlace;
      _xform9[8] = 1;
    };

    const drawSingleEntity = (slot: number) => {
      if (!single) switchToSingleProg();

      const b = slot * STRIDE;
      const meta = store.meta[slot];
      if (!meta) return;
      const isPinned = store.isPinned(slot);
      const activeProj = isPinned ? projBase : projCam;

      // One shader lookup for the whole entity (reused for every uniform below).
      const shaderInfo = meta.shader ? inst.shaders.get(meta.shader) : undefined;

      // Handle custom shader or default program
      let currentProg = program;
      if (shaderInfo) {
        currentProg = shaderInfo.program;
        gl.useProgram(currentProg);
        if (shaderInfo.uniforms.u_projection) gl.uniformMatrix3fv(shaderInfo.uniforms.u_projection, false, activeProj);
        if (shaderInfo.uniforms.u_time) gl.uniform1f(shaderInfo.uniforms.u_time, inst.lastTime / 1000);
        if (shaderInfo.uniforms.u_resolution) gl.uniform2f(shaderInfo.uniforms.u_resolution, vw, vh);
        if (shaderInfo.uniforms.u_texture) gl.uniform1i(shaderInfo.uniforms.u_texture, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuf);
        gl.enableVertexAttribArray(shaderInfo.aPosition);
        gl.vertexAttribPointer(shaderInfo.aPosition, 2, gl.FLOAT, false, 0, 0);
      } else {
        gl.uniformMatrix3fv(inst.uProjection, false, activeProj);
      }

      // Geometry
      const verts = meta.vertices
        ? customVerts(meta.vertices)
        : FLAT_VERTS[flatShape(meta.type)];
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);

      // Color
      const colorLoc = shaderInfo ? shaderInfo.uniforms.u_color : inst.uColor;
      const opacity = d[b + F_OPACITY];
      _color4[0] = d[b + F_CR]; _color4[1] = d[b + F_CG]; _color4[2] = d[b + F_CB]; _color4[3] = d[b + F_CA] * opacity;
      gl.uniform4fv(colorLoc, _color4);

      // UV rect
      const uvLoc = shaderInfo ? shaderInfo.uniforms.u_uvRect : inst.uUvRect;
      _uv4[0] = d[b + F_U]; _uv4[1] = d[b + F_V]; _uv4[2] = d[b + F_UW]; _uv4[3] = d[b + F_UH];
      gl.uniform4fv(uvLoc, _uv4);

      // Texture
      const texInfo = meta.textureName ? inst.textures.get(meta.textureName) : null;
      const useTexLoc = shaderInfo ? shaderInfo.uniforms.u_useTexture : inst.uUseTexture;
      if (texInfo) {
        if (currentTexture !== texInfo.tex) {
          currentTexture = bindTex(gl, texInfo.tex, currentTexture);
        }
        gl.uniform1i(useTexLoc, 1);
      } else {
        gl.uniform1i(useTexLoc, 0);
      }

      // Transform (with parent chain if parented)
      const transformLoc = shaderInfo ? shaderInfo.uniforms.u_transform : inst.uTransform;
      placeEntity(slot, meta, d[b + F_SX], d[b + F_SY]);
      gl.uniformMatrix3fv(transformLoc, false, _xform9);

      // Line width
      if ((meta.type === "line" || meta.type === "line-strip") && meta.lineWidth) {
        gl.lineWidth(meta.lineWidth);
      }

      const mode = meta.type === "points" ? gl.POINTS
        : (meta.vertices ? meta.type : flatShape(meta.type)) === "circle" ? gl.TRIANGLE_FAN
          : meta.type === "line" ? gl.LINES
            : meta.type === "line-strip" ? gl.LINE_STRIP
              : gl.TRIANGLES;
      applyBlendMode(meta.blend);
      gl.drawArrays(mode, 0, verts.length / 2);
      drawCalls++;
      if (meta.blend) applyBlendMode(undefined); // restore normal

      // Restore the plain program's state after a custom shader
      if (shaderInfo) {
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuf);
        gl.enableVertexAttribArray(inst.aPosition);
        gl.vertexAttribPointer(inst.aPosition, 2, gl.FLOAT, false, 0, 0);
      }
    };

    // ── 3D batch state: entities of one shape and look, drawn together ───────
    let b3dShape: Float32Array | GpuMesh = CUBE_VERTS;
    let b3dShader: CustomShader | undefined;
    let b3dTex: WebGLTexture | null = null;
    let b3dBlend: string | undefined;
    let b3dNormalTex: WebGLTexture | null = null;
    let b3dNormalScale = 1.0;
    let b3dCutoff = -1;        // as the shader has it, under 0 for none
    let b3dSmoothCut = false;  // whether it is cut out with smooth edges
    let instOffset = 0;        // write position in instance data (floats)
    let instCount = 0;         // instances in current batch
    let depthBias = 0;
    const instData = is3d ? instanceRoom(inst) : inst.instanceData;

    const setup3dAttribs = () => {
      const locs3d = inst.prog3dLocs!;
      gl.enableVertexAttribArray(locs3d.aPosition);
      gl.vertexAttribPointer(locs3d.aPosition, 3, gl.FLOAT, false, STRIDE_3D_BYTES, 0);
      gl.enableVertexAttribArray(locs3d.aNormal);
      gl.vertexAttribPointer(locs3d.aNormal, 3, gl.FLOAT, false, STRIDE_3D_BYTES, 12);
      gl.enableVertexAttribArray(locs3d.aColor);
      gl.vertexAttribPointer(locs3d.aColor, 4, gl.FLOAT, false, STRIDE_3D_BYTES, 24);
      gl.enableVertexAttribArray(locs3d.aUv);
      gl.vertexAttribPointer(locs3d.aUv, 2, gl.FLOAT, false, STRIDE_3D_BYTES, 40);
      gl.enableVertexAttribArray(locs3d.aUseTex);
      gl.vertexAttribPointer(locs3d.aUseTex, 1, gl.FLOAT, false, STRIDE_3D_BYTES, 48);
    };

    /** The shader a 3D entity names, if there is one of that name. */
    const findShader = (meta: EntityMeta) => meta.shader ? inst.shaders.get(meta.shader) : undefined;

    /** Use a custom shader in 3D. A uniform it doesn't have is null, which these calls ignore. */
    const useShader = ({ program, uniforms: u }: CustomShader) => {
      gl.useProgram(program);
      gl.uniformMatrix4fv(u.u_projection, false, _projM);
      gl.uniformMatrix4fv(u.u_view, false, _viewM);
      gl.uniform3fv(u.u_lightDir, inst.lights.sunDirs, 0, 3);
      gl.uniform1f(u.u_ambient, inst.ambient);
      gl.uniform1f(u.u_time, inst.lastTime / 1000);
      gl.uniform2f(u.u_resolution, vw, vh);
      gl.uniform1i(u.u_texture, 0);
    };

    /** Set the maps of the default look for what is batched. */
    const useMaps = (mesh: GpuMesh | undefined) => {
      const il = inst.progInstLocs!;
      if (b3dNormalTex) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, b3dNormalTex);
        gl.uniform1f(il.uNormalMapEnabled, 1.0);
        gl.uniform1f(il.uNormalScale, b3dNormalScale);
        gl.activeTexture(gl.TEXTURE0);
      } else {
        gl.uniform1f(il.uNormalMapEnabled, 0.0);
      }
      // A mesh with a picture of its glow has none until that is loaded, or it would light up all over
      const glowTex = mesh?.glowMap ? inst.textures.get(mesh.glowMap)?.tex : null;
      const [r, g, b] = mesh?.glow && (glowTex || !mesh.glowMap) ? mesh.glow : [0, 0, 0];
      gl.uniform3f(il.uGlow, r, g, b);
      gl.uniform1f(il.uGlowMapEnabled, glowTex ? 1.0 : 0.0);
      if (glowTex) {
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, glowTex);
        gl.activeTexture(gl.TEXTURE0);
      }
      // Nor is one metal until the picture of where is loaded
      const surfaceTex = mesh?.surfaceMap ? inst.textures.get(mesh.surfaceMap)?.tex : null;
      gl.uniform3fv(il.uSurface, surfaceUniform(inst, mesh?.roughness, mesh?.surfaceMap && !surfaceTex ? 0 : mesh?.metalness));
      gl.uniform1f(il.uSurfaceMapEnabled, surfaceTex ? 1.0 : 0.0);
      if (surfaceTex) {
        gl.activeTexture(gl.TEXTURE5);
        gl.bindTexture(gl.TEXTURE_2D, surfaceTex);
        gl.activeTexture(gl.TEXTURE0);
      }
    };

    /** Whether an entity is cut out by its picture with smooth edges. One that fades is blended instead. */
    const isSmoothCut = (meta: EntityMeta, cutoff: number, picture: TextureInfo | undefined, alpha: number) => {
      if (!picture || !(cutoff > 0)) return false;
      keepCoverage(gl, picture, cutoff);
      return inst.smoothCuts && alpha >= 1 && (meta.blend ?? "normal") === "normal";
    };

    /**
     * Draw in a blend mode. A smooth cut has its edges cover as many of a pixel's samples as it is of the pixel, in its own
     * color, so what is behind it shows through the others whether it was drawn before or not.
     */
    const drawBlended = (mode: string | undefined, smoothCut: boolean, draw: () => void) => {
      applyBlendMode(mode);
      if (smoothCut) {
        gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
      draw();
      drawCalls++;
      if (smoothCut) gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      if (mode || smoothCut) applyBlendMode(undefined);
    };

    const flush3dBatch = () => {
      if (instCount === 0) return;
      // Every program has what a vertex carries at the same places
      const il = inst.progInstLocs!;
      const mesh = b3dShape instanceof Float32Array ? undefined : b3dShape;
      if (b3dShader) {
        useShader(b3dShader);
        gl.disableVertexAttribArray(inst.prog3dLocs!.aUseTex);
        gl.vertexAttrib1f(inst.prog3dLocs!.aUseTex, b3dTex ? 1.0 : 0.0);
      } else {
        gl.useProgram(inst.progInst);
        gl.uniform1f(il.uAlphaCutoff, b3dCutoff);
        useMaps(mesh);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, b3dShape instanceof Float32Array ? shapeBuffer(inst, b3dShape) : b3dShape.vbo);
      gl.enableVertexAttribArray(il.aPosition);
      gl.vertexAttribPointer(il.aPosition, 3, gl.FLOAT, false, MESH_STRIDE_BYTES, 0);
      gl.enableVertexAttribArray(il.aNormal);
      gl.vertexAttribPointer(il.aNormal, 3, gl.FLOAT, false, MESH_STRIDE_BYTES, 12);
      if (!mesh || mesh.hasUvs) {
        gl.enableVertexAttribArray(il.aUv);
        gl.vertexAttribPointer(il.aUv, 2, gl.FLOAT, false, MESH_STRIDE_BYTES, 24);
      } else {
        gl.disableVertexAttribArray(il.aUv);
        gl.vertexAttrib2f(il.aUv, 0, 0);
      }

      // Upload instance data
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
      gl.bufferData(gl.ARRAY_BUFFER, instData.subarray(0, instOffset), gl.DYNAMIC_DRAW);

      // Set up per-instance attributes (divisor = 1), each by where its 4 floats start in an instance
      const { u_model: aModel, u_color: aColor } = COPY_ATTRIBS;
      const attrs = b3dShader
        ? [[aModel, 0], [aModel + 1, 4], [aModel + 2, 8], [aModel + 3, 12], [aColor, 16], [il.aColor, 16]]
        : [[il.aModel0, 0], [il.aModel1, 4], [il.aModel2, 8], [il.aModel3, 12], [il.aColor, 16], [il.aUvRect, 20], [il.aExtra, 24]];
      for (const [at, from] of attrs) {
        gl.enableVertexAttribArray(at);
        gl.vertexAttribPointer(at, 4, gl.FLOAT, false, INST_STRIDE_BYTES, from * 4);
        gl.vertexAttribDivisor(at, 1);
      }

      if (b3dTex) currentTexture = bindTex(gl, b3dTex, currentTexture);
      drawBlended(b3dBlend, b3dSmoothCut, () => drawCopies(gl, b3dShape, gl.TRIANGLES, instCount));

      // Reset divisors
      for (const [at] of attrs) gl.vertexAttribDivisor(at, 0);

      instOffset = 0;
      instCount = 0;
    };

    /**
     * Whether a 3D entity is drawn on its own, once whatever is batched is flushed. A shape with a custom
     * shader is when it shows part of its picture, since the shader is given where in the picture a corner is.
     */
    const drawnAlone = (slot: number, meta: EntityMeta) => {
      if (meta.meshId) return false;
      const b = slot * STRIDE;
      return !!meta.vertices || isOutline(meta)
        || (!!findShader(meta) && !(d[b + F_U] === 0 && d[b + F_V] === 0 && d[b + F_UW] === 1 && d[b + F_UH] === 1));
    };

    const meshOf = (meta: EntityMeta) => meta.meshId ? store.meshes.get(meta.meshId)?.gpu as GpuMesh | undefined : undefined;

    /** The picture on an entity: its own, or else its mesh's. */
    const pictureOf = (meta: EntityMeta, mesh: GpuMesh | undefined) => {
      const name = meta.textureName ?? mesh?.texture;
      return name ? inst.textures.get(name) : undefined;
    };

    /** An entity's color, over its mesh's own. The next call writes over it. */
    const entityColor = (slot: number, meta: EntityMeta): Float32Array => {
      const b = slot * STRIDE;
      const own = meshOf(meta)?.color ?? WHITE;
      for (let i = 0; i < 4; i++) _color4[i] = d[b + F_CR + i] * own[i];
      _color4[3] *= d[b + F_OPACITY];
      return _color4;
    };

    /** Use the shader a 3D entity drawn on its own names, or the default one. */
    const useEntityProgram = (slot: number, meta: EntityMeta) => {
      const shader = findShader(meta);
      if (shader) {
        useShader(shader);
        const { u_model: aModel, u_color: aColor } = COPY_ATTRIBS;
        for (let i = 0; i < 4; i++) {
          gl.disableVertexAttribArray(aModel + i);
          gl.vertexAttrib4fv(aModel + i, models.subarray((slot * 4 + i) * 4, (slot * 4 + i + 1) * 4));
        }
        gl.disableVertexAttribArray(aColor);
        gl.vertexAttrib4fv(aColor, entityColor(slot, meta));
        return;
      }
      const normalTex = meta.normalMap ? inst.textures.get(meta.normalMap)?.tex : null;
      const locs3d = inst.prog3dLocs!;
      gl.useProgram(inst.prog3d);
      gl.uniformMatrix4fv(locs3d.uModel, false, models, slot * 16, 16);
      gl.uniform1f(locs3d.uEmissive, meta.emissive ? 1.0 : 0.0);
      if (normalTex) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, normalTex);
        gl.uniform1f(locs3d.uNormalMapEnabled, 1.0);
        gl.uniform1f(locs3d.uNormalScale, meta.normalScale ?? 1.0);
        gl.activeTexture(gl.TEXTURE0);
      } else {
        gl.uniform1f(locs3d.uNormalMapEnabled, 0.0);
      }
    };

    /** Draw a 3D entity that has no mesh on its own. */
    const drawShape = (slot: number, meta: EntityMeta) => {
      const b = slot * STRIDE;
      const verts = entityGeometry(meta, d[b + F_SZ]);
      const vertCount = verts.length / MESH_STRIDE;
      if (vertCount * STRIDE_3D > _singleBuf.length) _singleBuf = new Float32Array(vertCount * STRIDE_3D * 2);
      const picture = meta.textureName ? inst.textures.get(meta.textureName) : undefined, tex = picture?.tex;
      const color = entityColor(slot, meta), shader = findShader(meta);
      const cutoff = shader ? -1 : meta.alphaCutoff ?? -1, smoothCut = isSmoothCut(meta, cutoff, picture, color[3]);
      for (let i = 0; i < vertCount; i++) {
        const from = i * MESH_STRIDE, to = i * STRIDE_3D;
        for (let j = 0; j < 6; j++) _singleBuf[to + j] = verts[from + j]; // position and normal
        _singleBuf.set(color, to + 6);
        _singleBuf[to + 10] = d[b + F_U] + verts[from + 6] * d[b + F_UW];
        _singleBuf[to + 11] = d[b + F_V] + verts[from + 7] * d[b + F_UH];
        _singleBuf[to + 12] = tex ? 1.0 : 0.0;
      }
      useEntityProgram(slot, meta);
      if (!shader) gl.uniform1f(inst.prog3dLocs!.uAlphaCutoff, cutoff);
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.prog3dBuf);
      gl.bufferData(gl.ARRAY_BUFFER, _singleBuf.subarray(0, vertCount * STRIDE_3D), gl.DYNAMIC_DRAW);
      setup3dAttribs();
      if (tex) currentTexture = bindTex(gl, tex, currentTexture);
      if (isOutline(meta) && meta.lineWidth) gl.lineWidth(meta.lineWidth);
      drawBlended(meta.blend, smoothCut, () => gl.drawArrays(entityDrawMode(gl, meta), 0, vertCount));
    };

    /** Draw what follows as if it were this much farther from the camera, or nearer when it is under 0. */
    const useDepthBias = (bias: number) => {
      if (bias === depthBias) return;
      flush3dBatch();
      depthBias = bias;
      if (bias === 0) gl.disable(gl.POLYGON_OFFSET_FILL);
      else gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(bias, bias);
    };

    /** Draw a 3D entity after those before it: on its own, or along with the ones that share its shape and look. */
    const draw3d = (slot: number, meta: EntityMeta) => {
      const b = slot * STRIDE;
      const mesh = meshOf(meta);
      if (meta.meshId && !mesh) return;
      useDepthBias(meta.depthBias ?? 0);
      if (drawnAlone(slot, meta)) {
        flush3dBatch();
        drawShape(slot, meta);
        return;
      }

      const shape = mesh ?? entityGeometry(meta, d[b + F_SZ]);
      const shader = findShader(meta);
      const picture = pictureOf(meta, mesh), tex = picture?.tex ?? null, color = entityColor(slot, meta);
      const cutoff = shader ? -1 : findCutoff(meta, mesh) ?? -1, smoothCut = isSmoothCut(meta, cutoff, picture, color[3]);
      // A custom shader isn't given a normal map
      const normalName = shader ? undefined : meta.normalMap ?? mesh?.normalMap;
      const normalTex = (normalName && inst.textures.get(normalName)?.tex) || null;
      const normalScale = normalTex ? meta.normalScale ?? mesh?.normalScale ?? 1.0 : 1.0;
      // The default shader is told per copy whether to show the picture, a custom one per draw
      if (shape !== b3dShape || shader !== b3dShader || ((tex || shader) && tex !== b3dTex) || meta.blend !== b3dBlend
        || (tex && (cutoff !== b3dCutoff || smoothCut !== b3dSmoothCut)) || normalTex !== b3dNormalTex || normalScale !== b3dNormalScale) {
        flush3dBatch();
      }
      if (instCount === 0) {
        b3dShape = shape;
        b3dShader = shader;
        b3dTex = tex;
        b3dBlend = meta.blend;
        b3dNormalTex = normalTex;
        b3dNormalScale = normalScale;
        b3dCutoff = cutoff;
        b3dSmoothCut = smoothCut;
      }
      // Inverse squared scale for normal matrix in shader: 1/w², 1/h², 1/d², a parent's scale included
      const m = slot * 16;
      const invSq = (col: number) => 1 / (models[m + col] ** 2 + models[m + col + 1] ** 2 + models[m + col + 2] ** 2 || 1);
      // model matrix (column-major, 16 floats)
      for (let i = 0; i < 16; i++) instData[instOffset++] = models[m + i];
      // color (4 floats)
      instData[instOffset++] = color[0]; instData[instOffset++] = color[1];
      instData[instOffset++] = color[2]; instData[instOffset++] = color[3];
      // uvRect (4 floats): the part of its picture a shape shows. A mesh has its own laid out
      instData[instOffset++] = mesh ? 0 : d[b + F_U]; instData[instOffset++] = mesh ? 0 : d[b + F_V];
      instData[instOffset++] = mesh ? 1 : d[b + F_UW]; instData[instOffset++] = mesh ? 1 : d[b + F_UH];
      // extra (4 floats): invScale² for normal matrix + packed(useTex + emissive*2)
      instData[instOffset++] = invSq(0); instData[instOffset++] = invSq(4);
      instData[instOffset++] = invSq(8); instData[instOffset++] = (tex ? 1 : 0) + (meta.emissive ? 2 : 0);
      instCount++;
    };

    const makeLayer = () => ({
      // Solid shapes and meshes
      solids: [] as number[],
      // What keeps its place in the order: flat shapes, outlines, and all that has a custom shader, which
      // may let what is behind it show. Solid copies with one shader and picture are drawn along with the first of them
      inOrder: [] as number[][],
      shaded: new Map<Float32Array | GpuMesh, { shader: CustomShader; picture?: string; slots: number[] }[]>(),
      // What can be seen through is drawn after the rest, the farthest first
      seeThrough: [] as { slot: number; solid: boolean }[],
    });
    // The scene in 3D, and what nothing in it hides
    const scene = makeLayer(), over = makeLayer();
    // MSDF text is over the whole scene
    const texts: number[] = [];

    /** Draw the entities of a layer, those that are nearer over the others. */
    const drawLayer = ({ solids, inOrder, seeThrough }: ReturnType<typeof makeLayer>) => {
      for (const slots of inOrder) for (const slot of slots) draw3d(slot, store.meta[slot]!);

      // The nearest solids first, for the pixels they cover not to be worked out for what is behind them,
      // and the copies of a shape or mesh that show the same picture together
      const copies = new Map<Float32Array | GpuMesh, Map<string | undefined, number[]>>();
      for (const slot of sortNearest(solids, distances)) {
        const meta = store.meta[slot]!;
        const shape = meta.meshId ? meshOf(meta) : entityGeometry(meta, d[slot * STRIDE + F_SZ]);
        if (!shape) continue;
        let looks = copies.get(shape);
        if (!looks) copies.set(shape, looks = new Map());
        const slots = looks.get(meta.textureName);
        if (slots) slots.push(slot);
        else looks.set(meta.textureName, [slot]);
      }
      for (const looks of copies.values()) {
        for (const slots of looks.values()) for (const slot of slots) draw3d(slot, store.meta[slot]!);
      }

      let writes = true;
      for (const { slot, solid } of seeThrough.sort((a, b) => distances[b.slot] - distances[a.slot])) {
        if (solid !== writes) {
          flush3dBatch();
          gl.depthMask(solid);
          writes = solid;
        }
        draw3d(slot, store.meta[slot]!);
      }
      flush3dBatch();
      gl.depthMask(true);
      useDepthBias(0);
    };

    /** Get the batch ready for an entity, by drawing what is in it first if the two can't be drawn together. */
    const joinBatch = (pinned: boolean, mode: string | undefined, picture: WebGLTexture | null) => {
      const blend = mode === "normal" ? undefined : mode;
      if (pinned === batchPinned && blend === batchBlend && (!picture || batch.hasRoom(picture))) return;
      flushBatch();
      batchPinned = pinned;
      batchBlend = blend;
    };

    const addText = (slot: number, meta: EntityMeta) => {
      const msdf = meta.text?.msdf, font = msdf && inst.msdfFonts.get(msdf.font);
      if (!meta.text || !font) return;
      joinBatch(store.isPinned(slot), meta.blend, font.tex);
      placeEntity(slot, meta, 1, 1);
      batch.addText(entityTextLayout(meta.text, font.font, msdf.size), _xform9, entityColor(slot, meta), font.font, font.tex);
    };

    // ── Tilemap rendering (before entities, typically z < 0) ─────────────────
    if (!is3d) {
      for (const tm of inst.tilemaps.values()) {
        if (tm.vertCount === 0) continue;
        batch.drawBuffer(tm.vbo, tm.vertCount, inst.textures.get(tm.textureName)?.tex ?? null, projCam);
        drawCalls++;
      }
      drawCalls += renderTrails(inst, projCam, projBase);
    }

    // ── Main pass over store.order ───────────────────────────────────────────

    for (const slot of store.order) {
      const b = slot * STRIDE;
      if (is3d ? distances[slot] === Infinity : !(d[b + F_FLAGS] & FLAG_VISIBLE)) continue;
      const meta = store.meta[slot];
      if (!meta || meta.type === "pivot") continue;
      const isPinned = !is3d && store.isPinned(slot);
      // What is on the screen isn't in the scene that another camera sees
      if (cam.size && (isPinned || (is3d && meta.text?.msdf))) continue;

      // New text has another size, which may bring it into view
      if (meta.dirty & DIRTY_TEXT && meta.text) {
        const { msdf } = meta.text, font = msdf && inst.msdfFonts.get(msdf.font);
        if (font) {
          const { width, height } = entityTextLayout(meta.text, font.font, msdf.size);
          d[b + F_SX] = width;
          d[b + F_SY] = height;
        } else {
          renderTextTexture(inst, meta.id, meta, GlNode.createTexture);
          const texInfo = inst.textures.get(meta.textureName!);
          if (texInfo) {
            d[b + F_SX] = texInfo.w;
            d[b + F_SY] = texInfo.h;
          }
        }
        meta.dirty &= ~DIRTY_TEXT;
        store.invalidateWorldTransform(slot);
        if (is3d) updateModel(inst, slot);
      }

      // Skip what is out of view in 2D. Vertices of its own can put an entity anywhere, so it is drawn
      if (!is3d && !meta.vertices) {
        const wt = meta.parent ? store.getWorldTransform(slot, true) : null;
        const ew = d[b + F_SX], eh = d[b + F_SY];
        // Turned, it reaches half its diagonal from its center
        const midX = (wt ? wt[0] : rp[slot * 3]) + ew / 2, midY = (wt ? wt[1] : rp[slot * 3 + 1]) + eh / 2;
        const turned = (wt ? wt[8] : rq[slot * 4 + 2]) !== 0 ? Math.hypot(ew, eh) / 2 : 0;
        const reachX = turned || Math.abs(ew) / 2, reachY = turned || Math.abs(eh) / 2;
        const [left, right, top, bottom] = isPinned ? [pinnedL, pinnedR, pinnedT, pinnedB] : [cullL, cullR, cullT, cullB];
        if (midX + reachX < left || midX - reachX > right || midY + reachY < top || midY - reachY > bottom) continue;
      }

      // Light entities are data-only, not rendered as geometry
      if (meta.type === "light") continue;

      // Tick animation inline
      if (meta.anim) {
        const anim = meta.anim;
        if (anim.frames.length > 0) {
          anim.elapsed += delta;
          const frameDur = 1 / anim.fps;
          if (anim.elapsed >= frameDur) {
            anim.elapsed -= frameDur;
            anim.current++;
            if (anim.current >= anim.frames.length) {
              if (anim.loop) anim.current = 0;
              else { anim.current = anim.frames.length - 1; meta.anim = undefined; }
            }
            if (meta.anim) {
              const f = anim.frames[anim.current];
              d[b + F_U] = f[0]; d[b + F_V] = f[1];
              d[b + F_UW] = f[2]; d[b + F_UH] = f[3];
            }
          }
        }
      }

      meta.dirty = 0;

      if (meta.text?.msdf) {
        if (is3d) texts.push(slot);
        else addText(slot, meta);
        continue;
      }

      // ── 3D path ─────────────────────────────────────────────────────────────
      if (is3d) {
        const { solids, inOrder, shaded, seeThrough } = meta.depthTest === false ? over : scene;
        // One that is see-through all over hides nothing, and a picture only where it is solid
        const mesh = meshOf(meta), opacity = d[b + F_CA] * d[b + F_OPACITY] * (mesh?.color[3] ?? 1);
        const solid = opacity >= 1 && (meta.blend ?? "normal") === "normal";
        if (!solid || (findCutoff(meta, mesh) === undefined && pictureOf(meta, mesh)?.clear)) {
          seeThrough.push({ slot, solid });
          continue;
        }
        // The first of the flat shapes in one plane is the one that is seen
        if ((!meta.meshId && !(d[b + F_SZ] > 0)) || drawnAlone(slot, meta)) {
          inOrder.push([slot]);
          continue;
        }
        const shader = findShader(meta);
        if (!shader) {
          solids.push(slot);
          continue;
        }
        const shape = meta.meshId ? meshOf(meta) : entityGeometry(meta, d[b + F_SZ]);
        if (!shape) continue;
        let looks = shaded.get(shape);
        if (!looks) shaded.set(shape, looks = []);
        const same = looks.find(look => look.shader === shader && look.picture === meta.textureName);
        if (same) {
          same.slots.push(slot);
          continue;
        }
        const slots = [slot];
        looks.push({ shader, picture: meta.textureName, slots });
        inOrder.push(slots);
        continue;
      }

      // ── 2D path (existing) ─────────────────────────────────────────────────

      // Can this entity be batched?
      const isBatchable = !meta.shader && !meta.vertices
        && (meta.type === "quad" || meta.type === "triangle" || meta.type === "circle"
          || meta.type === "sphere" || meta.type === "cylinder" || meta.type === "cone" || meta.type === "ramp" || !meta.type);

      if (!isBatchable) {
        flushBatch();
        drawSingleEntity(slot);
        continue;
      }

      const picture = (meta.textureName && inst.textures.get(meta.textureName)?.tex) || null;
      joinBatch(isPinned, meta.blend, picture);
      placeEntity(slot, meta, d[b + F_SX], d[b + F_SY]);
      for (let i = 0; i < 4; i++) {
        _color4[i] = d[b + F_CR + i];
        _uv4[i] = d[b + F_U + i];
      }
      _color4[3] *= d[b + F_OPACITY];
      batch.add(FLAT_SHAPES[flatShape(meta.type)], _xform9, _color4, _uv4, picture);
    }

    // Flush remaining batches
    flushBatch();

    if (is3d) {
      drawLayer(scene);

      // ── GPU Particles (instanced, stateless) ──────────────────────────────
      if (inst.gpuParticles.size > 0) time("Particles");
      drawCalls += renderGpuParticles(inst, gl, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z, delta);
      if (hasActiveParticles(inst)) {
        inst.dirty = true;
        GlNode.scheduleRender(inst);
      }
      drawCalls += drawOutlines(inst, outlined.filter(({ over }) => !over), GlNode.createProgram);
      currentTexture = null; // the lines are drawn from textures of their own
      time("Scene");

      // With no depth left, nothing drawn so far hides what is over it
      if (over.solids.length + over.inOrder.length + over.seeThrough.length > 0) {
        gl.clear(gl.DEPTH_BUFFER_BIT);
        // The occlusion at a pixel is that of what is behind it
        for (const [prog, locs] of [[inst.progInst, inst.progInstLocs], [inst.prog3d, inst.prog3dLocs]] as const) {
          gl.useProgram(prog);
          gl.uniform1f(locs!.uSsaoEnabled, 0.0);
        }
        drawLayer(over);
        drawCalls += drawOutlines(inst, outlined.filter(({ over }) => over), GlNode.createProgram);
        time("Scene");
      }

      gl.disable(gl.DEPTH_TEST);
      for (const slot of texts) addText(slot, store.meta[slot]!);
      flushBatch();
      gl.enable(gl.DEPTH_TEST);
    }

    // ── Post-processing ─────────────────────────────────────────────────────
    if (needsPost) {
      time("Effects");
      gl.viewport(0, 0, cw, ch);
      gl.disable(gl.DEPTH_TEST);

      drawCalls += applyPostProcessing(inst, cw, ch);
    }

    inst.metricsDrawCalls += drawCalls;
  }

  private static createProgram(
    gl: WebGL2RenderingContext,
    vertSrc: string,
    fragSrc: string,
  ): WebGLProgram | null {
    const vs = vertSrc.includes("#version") ? vertSrc : upgradeVert(vertSrc);
    const fs = fragSrc.includes("#version") ? fragSrc : upgradeFrag(fragSrc);
    const vert = GlNode.compileShader(gl, gl.VERTEX_SHADER, vs);
    const frag = GlNode.compileShader(gl, gl.FRAGMENT_SHADER, fs);
    if (!vert || !frag) return null;

    const prog = gl.createProgram()!;
    gl.attachShader(prog, vert);
    gl.attachShader(prog, frag);
    VERTEX_ATTRIBS.forEach((name, location) => gl.bindAttribLocation(prog, location, name));
    for (const [name, location] of Object.entries(COPY_ATTRIBS)) gl.bindAttribLocation(prog, location, name);
    gl.linkProgram(prog);

    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error("[GL] Program link error:", gl.getProgramInfoLog(prog));
      return null;
    }

    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return prog;
  }

  private static compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    src: string,
  ): WebGLShader | null {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, src);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error("[GL] Shader compile error:", gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

}
