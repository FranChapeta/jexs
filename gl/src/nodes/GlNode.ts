import { Node, Context, childContext } from "@jexs/core";
import { getResolver, runSteps, toBooleanValue } from "@jexs/core";
import { EntityStore, STRIDE, F_SX, F_SY, F_QX, F_CR, F_CG, F_CB, F_CA, F_FLAGS, F_U, F_V, F_UW, F_UH, FLAG_VISIBLE, DIRTY_VISUAL, type EntityMeta } from "@jexs/physics";

import type { GlInstance, GpuParticleEmitter } from "../gl/types.js";
export type { GlCamera, GlInstance } from "../gl/types.js";
import { EASINGS, TWEENABLE_KEYS } from "../gl/easing.js";
import { tickTweens, cancelConflictingTweens, settleTweens } from "../gl/tweening.js";
import { setCameraMatrices, updateCameraFollow, updateCameraShake } from "../gl/camera.js";
import { PICTURE_SIZE, canvasTarget, createCamera, findPicture, findShown, finishPicture, lookThrough, removePicture } from "../gl/cameras.js";
import { giveUpContext, takeBackContext } from "../gl/context.js";
import { createLights } from "../gl/lightCells.js";
import { PICTURE_UNITS, bindScene } from "../gl/lighting.js";
import { BoneTable, packFollows, unpackFollows } from "../gl/boneTable.js";
import { Casters } from "../gl/depthMaps.js";
import { hasEffects, createFBO, deleteFBOs } from "../gl/postProcess.js";
import { deleteOutlinePasses } from "../gl/outlines.js";
import { PassTimer } from "../gl/passTimer.js";
import { SNAPSHOT_FORMATS, encodePicture, findMostPixels, readFrame, sizeSnapshot } from "../gl/snapshot.js";
import { emitGpuParticles, initGpuParticleProgram, hasActiveParticles, removeSpentBursts } from "../gl/particleSystem.js";
import { updateTrails } from "../gl/trails.js";
import { renderTextTexture } from "../gl/textRendering.js";
import { compressPicture, createTexture, keepCoverage, setTexture, setWrap, smoothDistances, smoothFrames } from "../gl/textures.js";
import { parseMsdfFont, entityTextLayout } from "../gl/msdfText.js";
import { decodeHdr } from "../gl/hdr.js";
import { isSolidPicture } from "../gl/pictureFile.js";
import { takeTurn } from "../gl/uploads.js";
import { Culling } from "../gl/culling.js";
import { eyeOf, makeVersions, simplify } from "../gl/levels.js";
import type { Geometry } from "../gl/simplify.js";
import { init3dProgram } from "../gl/setup3d.js";
import { drawFrame } from "../gl/frame.js";
import { fitCanvas } from "../gl/resolution.js";
import { readSettings } from "../gl/settings.js";
import { createProgram } from "../gl/program.js";
import { bend, readPerCopy, readScene, VERT_SRC, FRAG_SRC, GPU_PARTICLE_INST_STRIDE } from "../gl/shaders.js";
import { FlatBatch, RECORD, writeTile } from "../gl/flatBatch.js";
import { unprojectRay, toScreen, _projM, _viewM } from "../gl/math.js";
import { playAnimations, rayEntity, raycastStore, EntityNode, STORE_SIBLING, SHARED_SIBLING, MESH_INPUTS, registerMesh, releaseMesh, resolveRotation, type MeshEntry, type MeshMaterial, type TextureWrap, type Triangles } from "@jexs/physics";
import type { CameraPicture, CustomShader, FrameTarget, GlCamera, GpuMesh, TextureInfo } from "../gl/types.js";
import { SPACE_DIMS, toVec, type JexsNodeSchema, type JexsPropertySchema } from "@jexs/core";

/** How long without a frame has a scene count as at rest, in ms. */
const REST_MS = 100;

const REPEATED: TextureWrap[] = ["repeat", "repeat"];
const WHITE: [number, number, number, number] = [1, 1, 1, 1];

/** The canvases `glInit` made itself, for a selector that names a container. */
const _madeCanvases = new WeakSet<HTMLCanvasElement>();

/** What the names of pictures without a URL start with. */
const OWN_PICTURE = "__picture_";
const _pictureNames = new WeakMap<Blob, string>();
let _pictures = 0;

/** What the texture of a mesh's image goes by: its URL, or a name of its own for one that has none. */
function pictureName(picture: string | Blob): string {
  if (typeof picture === "string") return picture;
  let name = _pictureNames.get(picture);
  if (!name) _pictureNames.set(picture, name = `${OWN_PICTURE}${_pictures++}`);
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
const ORTHO_SIBLING: P = { type: "boolean", description: "Use an orthographic projection instead of a perspective one." };

/** What `$glInit` and `$glSettings` take. With a `default`, one that isn't named would be set back to it. */
const SETTING_SIBLINGS: Record<string, P> = {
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
  fxaa:     { type: "boolean", description: "Apply FXAA, which smooths what is jagged inside surfaces, such as a texture's details, and softens the picture a little. The edges of shapes are smooth without it." },
  bloom: {
    type: ["boolean", "object"],
    description: "Bloom post-processing: `true` for the defaults, or `{ threshold, intensity, radius }` (defaults 0.8, 0.5, 4).",
  },
  blur: { type: "number", description: "Blur the whole picture by this many pixels, or `0` for none." },
  ssao: {
    type: ["boolean", "object"],
    description: "Darken creases and where things meet in 3D: `true` for the defaults, or `{ radius, bias, intensity }`: how far it looks, in world units (0.5), how much nearer than a surface something has to be to darken it (0.025), and how dark it gets (1.5).",
  },
  resolution:  { type: "number", description: "The most lines to draw the scene with, such as 1080 or 720, which are then stretched over the canvas. `0`, the default, is as many as the screen has there, which is also the most it can be. Where things are and how big they look stays the same." },
  renderScale: { type: "number", description: "The share of the `resolution` to draw the scene with on each side, from 0.1 to 2 (default 1). Under 1 it is faster and less sharp, and over 1 it is smoother and slower." },
  distanceScale: { type: "number", description: "How far away things keep their detail in 3D, from 0.1 to 10 (default 1): the `drawDistance` of every entity is multiplied by it, and so is how far away meshes with `lod` get simpler. At 0.5 that is half as far, which is faster. It doesn't change the `far` of the camera, nor the fog." },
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
        metrics:     { type: "boolean", description: "Show the frames a second, the pixels that are drawn, the entities, the draw calls and how many milliseconds the graphics card takes for a frame and each of its passes, over the canvas. Chrome and Edge tell those times, but not every browser does." },
        resize:      { type: "boolean", default: true, description: "Resize the canvas backing store when its CSS size changes." },
        antialias:   { type: "boolean", default: true, description: "Smooth the edges of shapes. `false` takes less memory and time, for slow devices or hard pixel edges. A `<canvas>` of the page keeps what it was first given until the page is reloaded; one made in a container is new each time." },
        occlusionCulling: { type: "boolean", default: true, description: "In 3D, don't draw what is hidden behind something else, such as what is outside of a room. It is found by itself, where there is enough to draw for it to be worth it, and what is hidden still casts its shadow. `false` draws all that is in view." },
        shared: SHARED_SIBLING,
        ortho: ORTHO_SIBLING,
        ...SETTING_SIBLINGS,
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
        width: { type: "number", description: "Width of the picture in pixels. By default the canvas's, whatever its `resolution`, or the `camera`'s, or what `height` makes it in the same shape." },
        height: { type: "number", description: "Height of the picture in pixels. By default the canvas's, whatever its `resolution`, or the `camera`'s, or what `width` makes it in the same shape." },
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
      markdownDescription: "Controls the camera, and leaves what isn't given as it is. In 2D: `x`, `y`, `zoom`, `rotation`, `follow` (entity id).\nShake: `shake` (intensity), `shakeDuration`, `shakeDecay`. Trauma: `trauma` (0–1 accumulated).\nIn 3D: `z`, `fov`, `near`, `far`, `lookAt` ([x,y,z]), `up` ([x,y,z]), and `followMode` for first or third person.\n\nA name in place of `true` makes another camera, or changes it. What has that name as its `texture` shows what the camera sees, live: a security screen, a rear-view mirror, a map. In 2D its picture shows `width` by `height` of the scene, more with a `zoom` under 1. It is drawn only while something in view shows it, without the canvas's effects, such as bloom and SSAO, or what is pinned to the screen. Each one is about as much work as drawing the scene again at its size.",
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
        ortho: ORTHO_SIBLING,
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
    glSettings: {
      type: "boolean",
      output: "null",
      markdownDescription: "Changes how the scene is drawn while it runs: its resolution, how far things keep their detail, ambient light, sky, fog and effects. `$glInit` takes the same settings to start with. What isn't given stays as it is, and it is the same for all cameras.",
      examples: [
        "{ \"$glSettings\": true, \"renderScale\": 0.75, \"bloom\": false }",
        "{ \"$glSettings\": true, \"fogColor\": [0.5, 0.5, 0.6], \"fogNear\": 20, \"fogFar\": 80, \"ssao\": { \"radius\": 0.7 } }",
      ],
      siblings: { store: STORE_SIBLING, ...SETTING_SIBLINGS },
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
        wrap: {
          type: "array",
          items: { type: "string", enum: ["repeat", "clamp", "mirror"] },
          tuple: 2,
          description: "How the image goes on past its edges, across and down: `clamp` to its last pixel (the default), `repeat` or `mirror`. For an entity whose `uv` is larger than the image, or a shader that reads past it.",
        },
        compress: {
          type: "boolean",
          description: "Have the graphics card keep the image compressed, in a quarter of the memory or less, once a 3D entity has it (default `true`). `false` keeps it exact, as for one that is both shown and a `normalMap`. One with a side under 64 pixels or not a multiple of 4 always is.",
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
      markdownDescription: "Uploads an imported mesh's geometry to the GPU and stores the handle on\n`MeshEntry.gpu` (interleaved layout: pos3 + normal3 + uv2 = 32 bytes/vert).\nIt replaces the mesh with the same id, for the entities that use it too, and frees what that one had\non the GPU. Uploading the same data again does nothing.\n\nRegisters it in the physics EntityStore as well, so the separate `meshRegister` step can be skipped. If a baseColor texture URI is\npresent on the material, a texture load is also kicked off.\n\nWith `lod`, simpler versions of it are drawn where it is small, made in the background or given.\n\nWith a `scene`, everything in a file is registered at once, and `entityAdd` with that mesh adds all of it.",
      examples: [
        "{ \"$glRegisterMesh\": \"boat\", \"scene\": { \"$parseGLB\": { \"$fetch\": \"/models/boat.glb\" } } }",
        "{ \"$foreach\": { \"$values\": { \"$var\": \"scene.meshes\" } }, \"item\": \"m\", \"do\": {\n    \"$glRegisterMesh\": { \"$var\": \"m.id\" },\n    \"bounds\":    { \"$var\": \"m.bounds\" },\n    \"positions\": { \"$var\": \"m.positions\" },\n    \"normals\":   { \"$var\": \"m.normals\" },\n    \"uvs\":       { \"$var\": \"m.uvs\" },\n    \"indices\":   { \"$var\": \"m.indices\" },\n    \"material\":  { \"$var\": \"m.material\" }\n} }",
      ],
      ...MESH_INPUTS,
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
      markdownDescription: "Compiles and registers a custom GLSL shader program. Pass `name`, `vert` (vertex source), and `frag` (fragment source).\nAssign to entities with `shader: \"name\"`. Standard uniforms (`u_transform`, `u_texture`, `u_time`, etc.) are auto-bound.\nIn 2D a vertex has `a_position` (vec2), placed by `u_projection` and `u_transform` (mat3). In 3D it has `a_position` (vec3), `a_normal` (vec3), `a_color` (vec4), `a_uv` (vec2) and `a_useTexture` (float), placed by `u_projection`, `u_view` and `u_model` (mat4); declare the ones the shader reads, in any order. Its entity's color is `u_color` (vec4). In 3D, solid entities that share a mesh or shape, a texture and a shader are drawn together.\nWith `scene: true` a 3D shader also reads the lights and the fog of the scene, as the built-in one does.",
      examples: [
        "{ \"$glShader\": \"glow\", \"vert\": \"...\", \"frag\": \"...\" }",
        "{ \"$glShader\": \"leaf\", \"scene\": true, \"vert\": \"...\", \"frag\": \"...\" }",
      ],
      siblings: {
        store: STORE_SIBLING,
        vert: {
          type: "string",
          description: "GLSL vertex shader source. In 3D it should keep the vertices about where the entity is: one that is out of view or hidden there isn't drawn, wherever the shader would put it.",
        },
        frag: {
          type: "string",
          description: "GLSL fragment shader source.",
        },
        scene: {
          type: "boolean",
          default: false,
          markdownDescription: "Give both sources of a 3D shader what the built-in one reads of the scene, without declaring it: `u_projection` and `u_view` (mat4), `u_eyePos` (vec3), `u_suns` (int, how many directional lights are on), `u_sunDirs` and `u_sunColors` (vec3[8], the way each shines and its color, the one that casts shadows first), `u_ambientColor` and `u_fogColor` (vec3), `u_fogNear` and `u_fogFar` (float, 0 without fog). The colors are in linear light. The shadows, and point and spot lights, are not among it.",
        },
      },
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
      markdownDescription: "Animates numeric entity properties over time. Pass entity id, target values (`tx`, `sy`, `ry`, `opacity`, `color` and others below),\n`duration` (seconds), and `easing` (e.g. `\"easeOutQuad\"`, `\"linear\"`).\nThe step finishes when the tween does, so a step list waits for it; add `$then` to carry on without waiting and run steps once it finishes. It also finishes early when a newer tween takes over all of its properties, its entity is removed, or the scene is destroyed.",
      outputDescription: "`null`, once the tween finishes.",
      examples: [
        "{ \"$glTween\": \"player\", \"tx\": 400, \"ty\": 300, \"duration\": 0.5, \"easing\": \"easeInOutCubic\" }",
        "{ \"$glTween\": \"door\", \"ry\": 90, \"duration\": 0.8 }",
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
        rotation: { type: "array", items: { type: "number" }, tuple: 4, description: "Its rotation as a quaternion, `[qx, qy, qz, qw]`. It turns there the short way, at an even speed but for the `easing`. For more than half a turn, tween it in parts." },
        angle: { type: "number", description: "Its rotation as degrees around z, in place of `rotation`." },
        rx: { type: "number", description: "Its rotation as degrees around x, in place of `rotation`." },
        ry: { type: "number", description: "Its rotation as degrees around y, in place of `rotation`, as for a door." },
        qx: { type: "number", description: "The x of its rotation as a quaternion. Each of the four goes straight to its value, which is uneven for a wide turn: `rotation` isn't." },
        qy: { type: "number", description: "The y of its rotation as a quaternion." },
        qz: { type: "number", description: "The z of its rotation as a quaternion." },
        qw: { type: "number", description: "The w of its rotation as a quaternion." },
        vx: { type: "number", description: "The x of its `velocity`." },
        vy: { type: "number", description: "The y of its `velocity`." },
        opacity: { type: "number", description: "How solid it is, from 0 to 1." },
        color: rgb("Its color, `[r, g, b]` or `[r, g, b, a]`, each 0 to 1."),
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
    const pageWidth = Math.round((r["width"] !== undefined ? Number(r["width"]) : canvas.clientWidth || 300) * dpr);
    const pageHeight = Math.round((r["height"] !== undefined ? Number(r["height"]) : canvas.clientHeight || 150) * dpr);

    const gl = canvas.getContext("webgl2", { antialias: r["antialias"] == null || toBooleanValue(r["antialias"]) });
    if (!gl) { console.error("[GL] WebGL2 is required, and this browser can't provide it"); return null; }

    const clearColor = (r["clear"] ?? [0, 0, 0, 1]) as [number, number, number, number];

    const program = createProgram(gl, VERT_SRC, FRAG_SRC);
    if (!program) return null;
    const batch = FlatBatch.create(gl, createProgram);
    if (!batch) return null;
    if (r.depth) gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const store = new EntityStore();
    store.threaded = r.shared === true;
    store.drawn3d = !!(r.perspective || r.mode3d);
    const vw = r["virtualWidth"] ? Number(r["virtualWidth"]) : 0;
    const vh = r["virtualHeight"] ? Number(r["virtualHeight"]) : 0;
    store.width = vw || pageWidth;
    store.height = vh || pageHeight;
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
      uPointSize: gl.getUniformLocation(program, "u_pointSize")!,
      uTexture: gl.getUniformLocation(program, "u_texture")!,
      aPosition: gl.getAttribLocation(program, "a_position"),
      batch,
      flatPass: null,
      scenePass: null,
      store,
      clearColor,
      rafId: null,
      destroyed: false,
      dirty: true,
      stepped: false,
      playing: false,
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
      vpWidth: pageWidth,
      vpHeight: pageHeight,
      pageWidth,
      pageHeight,
      resolution: 0,
      renderScale: 1,
      distanceScale: 1,
      canvasViewHeight: pageHeight,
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
      prog3dBuf: null, geoVBOs: new Map(), instanceBuf: null,
      instanceData: new Float32Array(0),
      models: new Float32Array(0), spheres: new Float32Array(0), distances: new Float32Array(0),
      placed: new Float64Array(0), placedBounds: [], levels: new Uint8Array(0), gone: new Float32Array(0), beyond: new Uint8Array(0), eyes: [],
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
      shadowFbo: null, shadowTex: null, shadowSize: 0, shadowDrawn: [], casters: new Casters(), bones: new BoneTable(gl),
      shadowPass: null,
      shadowLightVP: new Float32Array(48),
      ssao: null, ssaoPass: null, culling: null,
    };

    if (inst.mode3d) {
      gl.enable(gl.DEPTH_TEST);
      init3dProgram(inst, createProgram);
      if (r["occlusionCulling"] !== false) inst.culling = new Culling(inst);
      if (r["cameraZ"] !== undefined) inst.camera.z = Number(r["cameraZ"]);
      if (r["fov"] !== undefined) inst.camera.fov = Number(r["fov"]);
    }

    if (r["ortho"] !== undefined) inst.camera.ortho = !!r["ortho"];
    readSettings(inst, r);
    fitCanvas(inst);
    lookThrough(inst, inst.camera, canvasTarget(canvas));

    if (r.resize !== false) {
      const ro = new ResizeObserver(() => {
        // One that isn't shown has no size, and keeps the one it had
        if (!canvas.clientWidth || !canvas.clientHeight) return;
        const d = window.devicePixelRatio || 1;
        inst.pageWidth = Math.round(canvas.clientWidth * d);
        inst.pageHeight = Math.round(canvas.clientHeight * d);
        store.width = vw || inst.pageWidth;
        store.height = vh || inst.pageHeight;
        inst.dirty = true;
        GlNode.scheduleRender(inst);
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
    store.onMeshReplaced = (entry, old) => {
      if (!old.gpu) return;
      if (entry) GlNode.uploadMesh(inst, entry);
      GlNode.freeMesh(inst, old.gpu as GpuMesh);
      GlNode.linkVersions(inst);
    };
    store.onStep = () => {
      inst.stepped = true;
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
    const canHit = (slot: number, { type, model }: EntityMeta) => (d[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) !== 0 && !model
      && type !== "pivot" && type !== "light" && type !== "line" && type !== "line-strip"
      && !(type === "points" && inst.mode3d);

    // ── 3D ray-cast hit testing ──────────────────────────────────────────
    if (inst.scenePass) {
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
          bestId = meta.owner ?? meta.id;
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
      if (rayEntity(store, slot, pinned ? px : wx, pinned ? py : wy, 1e6, 0, 0, -1) >= 0) return meta.owner ?? meta.id;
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
      camera.size ?? [inst.pageWidth, inst.pageHeight], r.width == null ? undefined : Number(r.width), r.height == null ? undefined : Number(r.height),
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

    if (r["ortho"] !== undefined) cam.ortho = !!r["ortho"];

    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return null;
  }

  // ── glSettings ─────────────────────────────────────────────────────────

  glSettings(_value: unknown, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    readSettings(inst, r);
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

  glTexture(name: string, { src: srcV, linear, hdr, wrap, compress, store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, store);
    const src = String(srcV);
    const put = (info: TextureInfo) => {
      if (wrap) setWrap(inst.gl, info.tex, info.wrap = wrap as TextureWrap[]);
      if (compress != null && !toBooleanValue(compress)) info.loose = false;
      setTexture(inst, name, info);
    };
    // HDR path: fetch bytes, decode Radiance .hdr to float pixels, upload an
    // equirect texture whose values can exceed 1.0. Else the LDR image path.
    if (hdr === true) {
      return fetch(src, { mode: "cors" })
        .then((r) => r.arrayBuffer())
        .then((buf) => {
          const img = decodeHdr(new Uint8Array(buf));
          const tex = GlNode.createFloatTexture(inst.gl, img.width, img.height, img.data);
          if (tex) put({ tex, w: img.width, h: img.height, float: true });
          inst.dirty = true;
          GlNode.scheduleRender(inst);
          return null;
        })
        .catch((e) => { console.error("[GL] Failed to load HDR texture:", src, e); return null; });
    }
    return GlNode.loadPicture(inst, src, linear == null || toBooleanValue(linear), inst.mode3d, put).then((loaded) => {
      if (!loaded) console.error("[GL] Failed to load texture:", src);
      return null;
    });
  }

  /**
   * Load a picture and make a texture of it for `put`, unless it isn't needed anymore when its turn comes. It is decoded
   * off the main thread where the browser can. With `findClear` the texture tells whether it can be seen through.
   * Gives whether there was a picture.
   */
  private static async loadPicture(
    inst: GlInstance, src: string | Blob, smooth: boolean, findClear: boolean, put: (info: TextureInfo) => void | Promise<void>,
    isNeeded = () => true, options?: ImageBitmapOptions,
  ): Promise<boolean> {
    let file = src instanceof Blob ? src : null, solid = false;
    if (typeof createImageBitmap === "function" && typeof fetch === "function") {
      try {
        if (typeof src === "string") {
          const response = await fetch(src, { mode: "cors" });
          file = response.ok ? await response.blob() : null;
        }
        solid = !!file && await isSolidPicture(file);
      } catch {
        file = null;
      }
    }
    const decode = () => file && typeof createImageBitmap === "function"
      // Colors as they are in the file: blending is what applies alpha to them
      ? createImageBitmap(file, { premultiplyAlpha: "none", ...options }).catch(() => GlNode.loadImageElement(src))
      : GlNode.loadImageElement(src);
    return takeTurn(decode, async source => {
      if (source && !inst.destroyed && isNeeded()) {
        const { width: w, height: h } = source, tex = createTexture(inst.gl, source, smooth, solid);
        const work = tex && put({ tex, w, h, solid, clear: findClear && !solid && hasClearPart(source), loose: smooth && inst.mode3d });
        inst.dirty = true;
        GlNode.scheduleRender(inst);
        // The browser frees it only some time later
        if ("close" in source) source.close();
        await work;
      } else if (source && "close" in source) source.close();
      return !!source;
    });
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

    smoothDistances(inst.gl, texInfo.tex);
    inst.msdfFonts.set(name, { font, tex: texInfo.tex, w: texInfo.w, h: texInfo.h });
    return name;
  }

  // ── glRegisterMesh ───────────────────────────────────────────────────

  glRegisterMesh(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    const inst = GlNode.getInstance(context, r.store);
    const entry = registerMesh(inst.store, id, r), waiting = [entry, ...entry.meshes?.values() ?? []].filter(({ gpu }) => !gpu);
    for (const mesh of waiting) GlNode.uploadMesh(inst, mesh);
    if (waiting.length > 0) GlNode.linkVersions(inst);
    return id;
  }

  /** Have the meshes that are drawn as others where they are small find those that are on the card now. */
  private static linkVersions({ store: { meshes } }: GlInstance): void {
    const gpuOf = (entry: MeshEntry | undefined) => entry?.gpu as GpuMesh | undefined;
    for (const entry of meshes.values()) {
      const gpu = gpuOf(entry);
      if (!gpu || !Array.isArray(entry.lod)) continue;
      const found = entry.lod.flatMap(({ mesh, below }) => {
        const simpler = gpuOf(meshes.get(mesh));
        return simpler ? [{ simpler, from: 1 / below }] : [];
      });
      gpu.versions = makeVersions([gpu, ...found.map(({ simpler }) => simpler)], [0, ...found.map(({ from }) => from)], true);
    }
  }

  /** Free what a mesh has on the card, and those of its pictures that only it used. */
  private static freeMesh(inst: GlInstance, mesh: GpuMesh): void {
    const { gl, store, textures, loading } = inst;
    // Its buffers are kept for as long as a layout reads them
    for (const { vaos, ibo } of mesh.versions && !mesh.versions.given ? mesh.versions.meshes : [mesh]) {
      for (const vao of vaos) gl.deleteVertexArray(vao);
      if (ibo) gl.deleteBuffer(ibo);
    }
    gl.deleteBuffer(mesh.vbo);
    if (mesh.follows) gl.deleteBuffer(mesh.follows);

    const namesOf = ({ texture, normalMap, surfaceMap, glowMap }: Partial<GpuMesh>) => [texture, normalMap, surfaceMap, glowMap];
    const used = new Set([...store.meshes.values()].flatMap(({ gpu }) => gpu ? namesOf(gpu as GpuMesh) : []));
    for (const name of namesOf(mesh)) {
      // An entity may use one that goes by its URL
      if (!name?.startsWith(OWN_PICTURE) || used.has(name)) continue;
      loading.delete(name);
      gl.deleteTexture(textures.get(name)?.tex ?? null);
      textures.delete(name);
    }
  }

  /** Put a mesh on the card, and load its pictures. Its vertices and indices are only kept there. */
  private static uploadMesh(inst: GlInstance, entry: MeshEntry): void {
    const gl = inst.gl, { positions, normals, uvs } = entry;
    if (!positions) return;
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

    // An entity's color is as the screen shows it, and a material's in linear light
    const [cr, cg, cb, ca] = entry.material?.baseColorFactor ?? WHITE;
    const {
      baseColorUri, normalUri, normalScale, emissiveUri, emissiveFactor, metallicRoughnessUri, alphaCutoff,
      roughnessFactor = metallicRoughnessUri ? 1 : undefined, metallicFactor = metallicRoughnessUri ? 1 : 0,
    } = entry.material ?? {};
    const load = (picture: string | Blob | undefined, shown = hasUvs) =>
      picture && shown ? GlNode.loadMeshTexture(inst, picture, entry.material) : undefined;
    const glow = emissiveFactor ?? (emissiveUri ? [1, 1, 1] : undefined);
    // Every one has all of the fields, as they are read for each entity in each frame, which is slower for objects that differ in those
    const gpu: GpuMesh = {
      vbo, vertCount: vertexCount, ...GlNode.uploadIndices(gl, entry.indices), color: [toScreen(cr), toScreen(cg), toScreen(cb), ca],
      roughness: roughnessFactor, metalness: metallicFactor, alphaCutoff,
      texture: load(baseColorUri, true), normalMap: load(normalUri), normalScale, surfaceMap: load(metallicRoughnessUri),
      glow, glowMap: load(emissiveUri, hasUvs && glow?.some(c => c > 0)), versions: undefined,
      follows: undefined, skin: entry.skin,
    };
    if (entry.skin?.follows) {
      gpu.follows = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.follows);
      gl.bufferData(gl.ARRAY_BUFFER, packFollows(entry.skin.follows), gl.STATIC_DRAW);
      inst.scenePass?.startBent();
    }
    entry.gpu = gpu;

    inst.dirty = true;
    GlNode.scheduleRender(inst);
    const release = () => releaseMesh(entry, () => GlNode.readBack(inst, gpu));
    if (entry.lod === true) void GlNode.addLevels(inst, entry, { ...entry, positions }, gpu).then(release);
    else release();
  }

  /** Put the indices of a mesh or of a version of one on the card, if it has any, not read by any pass yet. */
  private static uploadIndices(gl: WebGL2RenderingContext, indices?: Uint16Array | Uint32Array): Pick<GpuMesh, "ibo" | "vaos" | "indexCount" | "indexType"> {
    const ibo = indices ? gl.createBuffer() : null;
    if (indices) {
      // They would become those of the layout that is bound
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    }
    return { ibo, vaos: [], indexCount: indices?.length ?? 0, indexType: indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT };
  }

  /** The triangles of a mesh from the card, which has to finish what it is doing first. */
  private static readBack({ gl, destroyed }: GlInstance, { vbo, vertCount, ibo, indexCount, indexType, follows }: GpuMesh): Triangles | null {
    if (destroyed || gl.isContextLost()) return null;
    const read = <T extends Float32Array | Uint16Array | Uint32Array>(from: WebGLBuffer, to: T): T => {
      gl.bindBuffer(gl.COPY_READ_BUFFER, from);
      gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, to);
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      return to;
    };
    const vertices = read(vbo, new Float32Array(vertCount * 8)), positions = new Float32Array(vertCount * 3);
    for (let i = 0; i < vertCount; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = vertices[i * 8 + k];
    return {
      positions, indices: ibo && read(ibo, indexType === gl.UNSIGNED_INT ? new Uint32Array(indexCount) : new Uint16Array(indexCount)),
      follows: follows && unpackFollows(read(follows, new Uint16Array(vertCount * 8))),
    };
  }

  /** Have a mesh drawn as simpler versions of itself where it is small, once they are made. */
  private static async addLevels(inst: GlInstance, entry: MeshEntry, geometry: Geometry, gpu: GpuMesh): Promise<void> {
    const isKept = () => !inst.destroyed && [...inst.store.meshes.values()].includes(entry);
    try {
      const levels = await simplify(geometry, isKept);
      if (!levels?.length || !isKept()) return;
      const simpler = levels.map(({ indices }) => ({ ...gpu, ...GlNode.uploadIndices(inst.gl, indices) }));
      gpu.versions = makeVersions([gpu, ...simpler], [0, ...levels.map(({ error }) => error)]);
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    } catch (error) {
      console.error("[GL] A mesh could not be simplified, and is drawn as it is:", error);
    }
  }

  /** Load a texture of a mesh's material, once however many meshes share it. Gives the name it will have. */
  private static loadMeshTexture(inst: GlInstance, picture: string | Blob, { wrap, linear, baseColorUri, normalUri, alphaCutoff }: MeshMaterial = {}): string {
    const blended = picture === baseColorUri && alphaCutoff === undefined;
    // Meshes may read one picture in different ways
    const name = [pictureName(picture), ...wrap ?? [], ...linear === false ? ["hard"] : [], ...blended ? ["blended"] : []].join(" ");
    if (inst.textures.has(name) || inst.loading.has(name)) return name;
    inst.loading.add(name);
    const put = (info: TextureInfo) => {
      setWrap(inst.gl, info.tex, info.wrap = wrap ?? REPEATED);
      inst.textures.set(name, info);
      if (alphaCutoff) keepCoverage(inst, info, alphaCutoff);
      return compressPicture(inst, info, picture === normalUri ? "normals" : picture === baseColorUri && !info.solid ? "clear" : "solid");
    };
    // Its mesh may be replaced meanwhile. A glTF image is its numbers, whatever color profile it carries
    void GlNode.loadPicture(inst, picture, linear !== false, blended, put, () => inst.loading.delete(name), { colorSpaceConversion: "none" }).then((loaded) => {
      if (!loaded && inst.loading.delete(name)) console.error("[GL] Failed to load mesh texture:", name);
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
        const sheet = createTexture(inst.gl, img, false);
        const smoothed = sheet && smooth && cols * rows > 1 ? smoothFrames(inst.gl, sheet, img.width, img.height, cols, rows, createProgram) : null;
        // The sheet itself is drawn by a `uv` of one's own
        const tex = smooth ? createTexture(inst.gl, img) : sheet;
        if (smooth && sheet) inst.gl.deleteTexture(sheet);
        if (tex) setTexture(inst, name, { tex, w: img.width, h: img.height, clear });
        const texture = `__frames_${name}`;
        if (smoothed) {
          const { frames, ...info } = smoothed;
          setTexture(inst, texture, { ...info, clear });
          inst.atlases.set(name, { texture, frames });
          inst.dirty = true;
          GlNode.scheduleRender(inst);
          res(frames.length);
          return;
        }
        setTexture(inst, texture, null);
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
    const records = GlNode.buildTiles(data, tileW, tileH, atlas.frames), tiles = records.length / RECORD;
    const gl = inst.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, records, gl.STATIC_DRAW);
    inst.tilemaps.set(name, { vbo, tiles, textureName: atlas.texture, z, dirty: false, data, atlas: atlasName, tileW, tileH });
    inst.dirty = true;
    GlNode.scheduleRender(inst);
    return tiles;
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
        const records = GlNode.buildTiles(tm.data, tm.tileW, tm.tileH, atlas.frames);
        const gl = inst.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, tm.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, records, gl.STATIC_DRAW);
        tm.tiles = records.length / RECORD;
      }
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    }
    return null;
  }

  /** The tiles of a map that aren't empty, as records of the batch. */
  private static buildTiles(data: number[][], tileW: number, tileH: number, frames: [number, number, number, number][]): Float32Array {
    const placed = data.flatMap((row, y) => row.flatMap((tile, x) => tile > 0 ? [{ x, y, frame: frames[tile] ?? frames[0] }] : [])).filter(({ frame }) => frame);
    const records = new Float32Array(placed.length * RECORD);
    placed.forEach(({ x, y, frame }, i) => writeTile(records, i, x * tileW, y * tileH, tileW, tileH, frame));
    return records;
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
      renderTextTexture(inst, id, meta, createTexture);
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
    if (inst.mode3d) {
      ({ vert, frag } = readPerCopy(vert, frag));
      if (r["scene"] === true) ({ vert, frag } = readScene(vert, frag));
    }
    const scene = r["scene"] === true && !!inst.mode3d, made = GlNode.makeShader(inst.gl, vert, frag, scene);
    if (!made) { console.error("[GL] Failed to compile shader:", name); return null; }
    // For meshes that bend, once one is drawn with it
    if (inst.mode3d) made.makeBent = () => GlNode.makeShader(inst.gl, bend(vert), frag, scene);
    const old = inst.shaders.get(name);
    inst.shaders.set(name, made);
    if (old) GlNode.deleteShader(inst.gl, old);
    return null;
  }

  private static deleteShader(gl: WebGL2RenderingContext, { program, bent }: CustomShader): void {
    gl.deleteProgram(program);
    if (bent) gl.deleteProgram(bent.program);
  }

  private static makeShader(gl: WebGL2RenderingContext, vert: string, frag: string, scene: boolean): CustomShader | null {
    const program = createProgram(gl, vert, frag);
    if (!program) return null;
    if (scene) bindScene(gl, program);
    const bones = gl.getUniformLocation(program, "u_bones");
    if (bones) {
      gl.useProgram(program);
      gl.uniform1i(bones, PICTURE_UNITS.u_bones);
    }
    const uniforms: Record<string, WebGLUniformLocation | null> = {
      u_transform: gl.getUniformLocation(program, "u_transform"),
      u_projection: gl.getUniformLocation(program, "u_projection"),
      u_color: gl.getUniformLocation(program, "u_color"),
      u_uvRect: gl.getUniformLocation(program, "u_uvRect"),
      u_useTexture: gl.getUniformLocation(program, "u_useTexture"),
      u_pointSize: gl.getUniformLocation(program, "u_pointSize"),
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
    return { program, uniforms, aPosition, bent: undefined, makeBent: undefined };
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
    let turn: number | undefined;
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
    const to = resolveRotation(r);
    if (to) {
      const from = [...d.subarray(b + F_QX, b + F_QX + 4)], size = Math.hypot(...to) || 1, cos = from.reduce((sum, x, i) => sum + x * to[i], 0) / size;
      // A quaternion and its opposite are the same rotation: the nearer of the two
      const by = (cos < 0 ? -1 : 1) / size;
      turn = Math.acos(Math.min(1, Math.abs(cos)));
      fields.push(...from.map((_, i) => F_QX + i));
      starts.push(...from);
      ends.push(...to.map(x => x * by));
    }
    if (fields.length === 0) {
      console.error(`[GL] glTween '${id}': nothing to animate, it takes ${Object.keys(TWEENABLE_KEYS).join(", ")}, rotation, angle, rx, ry and color`);
      return null;
    }
    cancelConflictingTweens(inst.tweens, id, fields);
    // Settles when the tween does, which is what the resolver's global `$then`
    // waits on; without `$then`, a step list waits here.
    return new Promise<null>(done => {
      inst.tweens.push({ id, fields, starts, ends, turn, duration, elapsed: 0, easing, done: () => done(null) });
      inst.dirty = true;
      GlNode.scheduleRender(inst);
    });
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
    if (!inst.gpuParticleProg) initGpuParticleProgram(inst, createProgram);
    const gl = inst.gl;
    const actionStr = String(action);

    if (actionStr === "destroy") {
      const id = String(r["id"] ?? "default");
      const em = inst.gpuParticles.get(id);
      if (em) { gl.deleteBuffer(em.vbo); inst.gpuParticles.delete(id); }
      return null;
    }

    // Asked for first, for what is emitted into a scene at rest to be of now
    inst.dirty = true;
    GlNode.scheduleRender(inst);

    if (actionStr === "emit") {
      const id = String(r["id"] ?? "default");
      const emitter = inst.gpuParticles.get(id);
      if (!emitter) return null;
      const count = Number(r["count"] ?? 10);
      const x = r["x"] !== undefined ? Number(r["x"]) : emitter.x;
      const y = r["y"] !== undefined ? Number(r["y"]) : emitter.y;
      const z = r["z"] !== undefined ? Number(r["z"]) : emitter.z;
      emitGpuParticles(inst, emitter, x, y, z, count);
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
    for (const shader of inst.shaders.values()) GlNode.deleteShader(inst.gl, shader);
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
    inst.bones.delete();
    gl.deleteTexture(inst.lights.dataTex);
    gl.deleteTexture(inst.lights.cellsTex);
    gl.deleteTexture(inst.lights.shadows.tex);
    gl.deleteFramebuffer(inst.lights.shadows.fbo);
    inst.lights.shadows.pass?.delete();
    // Shadow cleanup
    if (inst.shadowFbo) gl.deleteFramebuffer(inst.shadowFbo);
    if (inst.shadowTex) gl.deleteTexture(inst.shadowTex);
    inst.shadowPass?.delete();
    inst.ssaoPass?.delete();
    inst.culling?.delete();
    // 3D cleanup
    inst.scenePass?.delete();
    if (inst.prog3dBuf) gl.deleteBuffer(inst.prog3dBuf);
    if (inst.instanceBuf) gl.deleteBuffer(inst.instanceBuf);
    for (const buf of inst.geoVBOs.values()) gl.deleteBuffer(buf);
    if (inst.metricsEl) inst.metricsEl.remove();
    giveUpContext(inst.canvas, gl);
    // One made for a container goes, and the next `glInit` makes another
    if (_madeCanvases.has(inst.canvas)) inst.canvas.remove();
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
    // No time goes by for a scene at rest, or what starts next would be over at once
    const now = performance.now();
    if (inst.lastTime && now - inst.lastTime > REST_MS) inst.lastTime = now;
    inst.rafId = requestAnimationFrame((time) => {
      inst.rafId = null;
      const delta = inst.lastTime ? Math.max(0, time - inst.lastTime) / 1000 : 0;
      inst.lastTime = time;

      // In 2D too, where particles aren't drawn
      removeSpentBursts(inst);

      // Update tweens (animations are ticked inline during render)
      GlNode.tickTweensAndSchedule(inst, delta);
      if (playAnimations(inst.store, delta)) inst.dirty = inst.lightsDirty = true;
      if (inst.store.playing.size > 0) GlNode.scheduleRender(inst);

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
      // Skip for the camera-follow entity so camera and rendered position use the
      // same raw physics position (prevents jitter).
      const store = inst.store;
      // Compute interpolated RENDER positions into store.renderPos (read-only over
      // the physics state — safe while a worker writes store.data). The renderer
      // reads visible transforms from renderPos; data stays physics-truth. The
      // camera-follow entity is rendered raw so it doesn't jitter vs the camera.
      // A physics step is drawn only when that puts something elsewhere.
      if (inst.dirty || inst.stepped) {
        const moved = store.computeRenderPositions(inst.camera.follow ? store.slot(inst.camera.follow) : -1);
        if (inst.stepped) {
          if (moved) inst.dirty = true;
          // Physics that steps before this in a frame can't ask for the next one, as this one was still to come
          GlNode.scheduleRender(inst);
        }
        inst.stepped = false;
      }
      const willRender = inst.dirty;

      if (willRender) {
        fitCanvas(inst);
        const draw = () => GlNode.draw(inst, delta, inst.camera, canvasTarget(inst.canvas));
        if (inst.passTimer) inst.passTimer.measure(draw);
        else draw();
      }

      if (inst.onFrame && inst.frameContext) {
        GlNode.dispatchOnFrame(inst, time, delta);
        GlNode.scheduleRender(inst);
      }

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
            `Resolution: ${inst.canvas.width} x ${inst.canvas.height}\n` +
            `Entities: ${inst.store.count}\n` +
            `Draw calls: ${inst.metricsDrawCalls}\n` +
            (inst.passTimer?.describe() ?? "");
        }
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
      return readFrame(inst, frame.tex, width, height, createProgram);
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
    inst.playing = false;
    inst.eyes = [eyeOf(camera, target.height)];
    for (const other of inst.cameras.values()) if (other.size) inst.eyes.push(eyeOf(other, other.size[1]));
    try {
      lookThrough(inst, camera, target);
      if (inst.cameras.size > 0 && GlNode.drawPictures(inst)) lookThrough(inst, camera, target);
      drawFrame(inst, delta);
      if (inst.playing || (inst.scenePass && hasActiveParticles(inst))) {
        inst.dirty = true;
        GlNode.scheduleRender(inst);
      }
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
      drawFrame(inst, 0);
      finishPicture(gl, view.picture);
    }
    return views.size > 0;
  }
}
