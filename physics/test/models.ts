/** glTF files that say how what is in them collides. */

const H = Math.SQRT1_2, BODIES = "KHR_physics_rigid_bodies";

export type Node = Record<string, unknown> & { name: string; physics?: object; children?: number[] };
interface Rest { shapes?: object[]; meshes?: object[]; physics?: object; scene?: number[] }

/** A glTF file with these nodes, whose physics is that of the extension. Its mesh 0 is a floor of 10 by 10 at y 0, around the middle. */
export function file(nodes: Node[], { shapes, physics, meshes, scene }: Rest = {}) {
  const corners = new Float32Array([-5, 0, -5, -5, 0, 5, 5, 0, 5, -5, 0, -5, 5, 0, 5, 5, 0, -5]);
  return {
    json: {
      accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: "VEC3" }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 72 }], buffers: [{ byteLength: 72 }],
      meshes: meshes ?? [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: nodes.map(({ physics: own, ...node }) => own ? { ...node, extensions: { [BODIES]: own } } : node),
      scenes: [{ nodes: scene ?? [0] }],
      extensions: { KHR_implicit_shapes: { shapes: shapes ?? [] }, [BODIES]: physics ?? {} },
    },
    buffers: [new Uint8Array(corners.buffer)],
  };
}

export const collider = (shape: number, more: object = {}) => ({ collider: { geometry: { shape }, ...more } });
export const box = (...size: number[]) => ({ type: "box", box: { size } });

export const WHEELS = [["FL", -0.9, 1.3], ["FR", 0.9, 1.3], ["BL", -0.9, -1.3], ["BR", 0.9, -1.3]] as const;

/** A car of 1200 on four wheels of 20 with their own mass, that looks along z. Its place is the middle of its floor. */
export function car() {
  const nodes: Node[] = [{ name: "car", children: [], physics: { ...collider(0), motion: { mass: 1200, centerOfMass: [0, 0.1, 0] } } }];
  const add = (node: Node, to: number) => { (nodes[to].children ??= []).push(nodes.push(node) - 1); return nodes.length - 1; };
  add({ name: "cabin", translation: [0, 0.6, -0.2], physics: collider(1) }, 0);
  for (const [name, x, z] of WHEELS) {
    const wheel = add({ name: `wheel${name}`, translation: [x, -0.25, z], rotation: [0, 0, H, H], physics: { ...collider(2, { physicsMaterial: 0 }), motion: { mass: 20 } } }, 0);
    const hub = add({ name: `hub${name}`, rotation: [0, 0, -H, H] }, wheel);
    add({ name: `axle${name}`, translation: [x, -0.25, z], physics: { joint: { connectedNode: hub, joint: 0 } } }, 0);
  }
  return file(nodes, {
    shapes: [box(1.6, 0.6, 4), box(1.4, 0.6, 1.8), { type: "cylinder", cylinder: { height: 0.22, radiusTop: 0.35, radiusBottom: 0.35 } }],
    physics: {
      physicsMaterials: [{ dynamicFriction: 1 }],
      physicsJoints: [{
        limits: [{ linearAxes: [0, 2], max: 0 }, { linearAxes: [1], min: 0, max: 0, stiffness: 35000, damping: 3500 }, { angularAxes: [1], min: 0, max: 0 }, { angularAxes: [2], min: 0, max: 0 }],
        drives: [{ type: "angular", axis: 0, mode: "force", velocityTarget: 0, maxForce: 0 }],
      }],
    },
  });
}
