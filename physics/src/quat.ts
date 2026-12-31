/**
 * Quaternion helpers used by mesh import and collision narrowphase.
 */

/** Write vector (x,y,z) turned by a unit quaternion to the first three numbers of `out`, for what runs too often to make an array each time. */
export function rotateInto(
  out: Float64Array,
  x: number, y: number, z: number,
  qx: number, qy: number, qz: number, qw: number,
): void {
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  out[0] = ix * qw + iw * -qx + iy * -qz - iz * -qy;
  out[1] = iy * qw + iw * -qy + iz * -qx - ix * -qz;
  out[2] = iz * qw + iw * -qz + ix * -qy - iy * -qx;
}

/**
 * Rotate vector (x,y,z) by unit quaternion (qx,qy,qz,qw).
 * Returns a fresh [x,y,z] tuple.
 */
export function rotateVecByQuat(
  x: number, y: number, z: number,
  qx: number, qy: number, qz: number, qw: number,
): [number, number, number] {
  const ix = qw * x + qy * z - qz * y;
  const iy = qw * y + qz * x - qx * z;
  const iz = qw * z + qx * y - qy * x;
  const iw = -qx * x - qy * y - qz * z;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}
