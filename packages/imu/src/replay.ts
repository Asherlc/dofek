export const rotationWindowSeconds = 30;
export const rotationReplayTickMilliseconds = 100;
const rotationLoadBatchSize = 4;
const rotationRequestTimeoutMilliseconds = 120_000;

async function requestRotationPage<Page>(
  request: (signal: AbortSignal) => Promise<Page>,
  signal: AbortSignal,
): Promise<Page> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const cancelRequest = () => controller.abort(signal.reason);
  signal.addEventListener("abort", cancelRequest, { once: true });
  const deadline = setTimeout(
    () => controller.abort(new Error("Rotation replay took too long to load.")),
    rotationRequestTimeoutMilliseconds,
  );
  const cancelled = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
      once: true,
    });
  });
  try {
    const response = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return request(controller.signal);
    });
    return await Promise.race([cancelled, response]);
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", cancelRequest);
  }
}

function isMissingTimelineProcedure(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    error.message !== 'No procedure found on path "activitySensorRotation.timelinePage"' ||
    !("data" in error)
  ) {
    return false;
  }
  const data = error.data;
  return typeof data === "object" && data !== null && "code" in data && data.code === "NOT_FOUND";
}

export async function loadRotationTimeline<Frame, Cursor>(
  loadPage: (
    cursor: Cursor | undefined,
    signal: AbortSignal,
  ) => Promise<{
    frames: readonly Frame[];
    nextCursor: Cursor | null;
  }>,
  signal: AbortSignal,
  loadLegacy: () => Promise<Frame[]>,
): Promise<Frame[]> {
  const frames: Frame[] = [];
  let cursor: Cursor | undefined;
  try {
    while (true) {
      const page = await requestRotationPage(
        (requestSignal) => loadPage(cursor, requestSignal),
        signal,
      );
      signal.throwIfAborted();
      frames.push(...page.frames);
      if (page.nextCursor === null) return frames;
      cursor = page.nextCursor;
    }
  } catch (error) {
    if (!isMissingTimelineProcedure(error)) throw error;
    // A rolling deployment can route a page to an older server after a newer one advertised it.
    signal.throwIfAborted();
    return loadLegacy();
  }
}

export async function loadRotationFrames<Frame extends { offsetSeconds: number; pose: unknown }>(
  durationSeconds: number,
  loadWindow: (offsetSeconds: number, signal: AbortSignal) => Promise<{ frames: readonly Frame[] }>,
  signal: AbortSignal,
): Promise<Frame[]> {
  signal.throwIfAborted();
  const windowCount = Math.ceil(durationSeconds / rotationWindowSeconds);
  const frames: Frame[] = [];
  const requests = new AbortController();
  const cancelRequests = () => requests.abort(signal.reason);
  signal.addEventListener("abort", cancelRequests, { once: true });
  try {
    for (let first = 0; first < windowCount; first += rotationLoadBatchSize) {
      const count = Math.min(rotationLoadBatchSize, windowCount - first);
      const windows = await Promise.all(
        Array.from({ length: count }, (_, index) =>
          requestRotationPage(
            (requestSignal) => loadWindow((first + index) * rotationWindowSeconds, requestSignal),
            requests.signal,
          ),
        ),
      );
      // A shared transport batch can still resolve after this replay has been cancelled.
      signal.throwIfAborted();
      for (const window of windows) {
        for (const frame of window.frames) {
          const previous = frames.at(-1);
          // Both windows can cover the boundary. Keep its pose if only one can supply it.
          if (previous?.offsetSeconds === frame.offsetSeconds) {
            if (frame.pose === null && previous.pose !== null) continue;
            frames.pop();
          }
          frames.push(frame);
        }
      }
    }
    return frames;
  } finally {
    signal.removeEventListener("abort", cancelRequests);
    // If one request fails, cancel the rest before the user can retry this load.
    requests.abort();
  }
}

export function initialReplayPosition(firstOffsetSeconds: number, durationSeconds: number): number {
  return Math.min(durationSeconds, Math.ceil(firstOffsetSeconds * 10) / 10);
}

export function replayWindowOffset(
  positionSeconds: number,
  firstOffsetSeconds: number,
  durationSeconds: number,
): number {
  // A first sample immediately before a boundary can round into the next window.
  const windowPosition =
    positionSeconds === initialReplayPosition(firstOffsetSeconds, durationSeconds)
      ? firstOffsetSeconds
      : positionSeconds;
  return (
    rotationWindowSeconds *
    Math.min(
      Math.floor(windowPosition / rotationWindowSeconds),
      Math.ceil(durationSeconds / rotationWindowSeconds) - 1,
    )
  );
}

export function advanceReplayPosition(positionSeconds: number, durationSeconds: number): number {
  const nextMilliseconds = Math.round(
    (positionSeconds + rotationReplayTickMilliseconds / 1000) * 1000,
  );
  return Math.min(durationSeconds, nextMilliseconds / 1000);
}

export function replayFrameAt<Frame extends { offsetSeconds: number }>(
  frames: readonly Frame[],
  positionSeconds: number,
): Frame | undefined {
  let start = 0;
  let end = frames.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    const frame = frames[middle];
    if (frame && frame.offsetSeconds <= positionSeconds + 1e-9) {
      start = middle + 1;
    } else {
      end = middle;
    }
  }
  return frames[start - 1];
}

export type RotationOrientation = readonly [number, number, number, number];
export interface RotationArtworkPolygon {
  points: string;
  fill: string;
}

type Vector = readonly [number, number, number];
type Quaternion = readonly [number, number, number, number];
type Material = "fabric" | "clasp" | "pod";
interface Surface {
  vertices: readonly Vector[];
  normal: Vector;
  material: Material;
  /** Small per-surface shade offset so the fabric reads as woven rather than solid. */
  weave: number;
}

// Local frame: x forward, y across the band width, z up. The screen mapping below matches
// the replay cuboid camera: sx = 50 + 22(x − y) and sy = 50 + 11(x + y) − 24z.
const bandRadiusX = 1.25;
const bandRadiusZ = 0.7;
const bandHalfWidth = 0.35;
const bandSegments = 24;
const claspCenterAngle = -Math.PI / 2;
const claspHalfArc = 0.3;
const claspOutset = 0.06;
const claspLower = bandHalfWidth;
const claspUpper = 0.5;
const podHalfX = 0.48;
const podHalfY = 0.35;
// Just above the band's outer crest (z = 0.7), so the pod sits on the fabric without piercing it.
const podBase = 0.701;
const podTop = 0.86;
const podBevel = 0.06;
// The screen equations are constant along [1, 1, 11/12]: 22(dx − dy) = 0 and 11(dx + dy) = 24dz.
const viewer = normalize([1, 1, 11 / 12]);
// Band normals lie in the X/Z plane, so the key light leans toward them for edge highlights.
const light = normalize([-0.3, 0.3, 1]);

function normalize(vector: readonly number[]): Vector {
  const [x = 0, y = 0, z = 0] = vector;
  const magnitude = Math.hypot(x, y, z) || 1;
  return [x / magnitude, y / magnitude, z / magnitude];
}

function dot(left: Vector, right: Vector): number {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function cross(left: Vector, right: Vector): Vector {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function multiplyQuaternions(left: Quaternion, right: Quaternion): Quaternion {
  const [leftReal, leftX, leftY, leftZ] = left;
  const [rightReal, rightX, rightY, rightZ] = right;
  return [
    leftReal * rightReal - leftX * rightX - leftY * rightY - leftZ * rightZ,
    leftReal * rightX + leftX * rightReal + leftY * rightZ - leftZ * rightY,
    leftReal * rightY - leftX * rightZ + leftY * rightReal + leftZ * rightX,
    leftReal * rightZ + leftX * rightY - leftY * rightX + leftZ * rightReal,
  ];
}

/** Rotates a local vector into the screen frame as q · v · q*. */
function rotate(orientation: Quaternion, vector: Vector): Vector {
  const [real, x, y, z] = orientation;
  const [, rotatedX, rotatedY, rotatedZ] = multiplyQuaternions(
    multiplyQuaternions(orientation, [0, vector[0], vector[1], vector[2]]),
    [real, -x, -y, -z],
  );
  return [rotatedX, rotatedY, rotatedZ];
}

function ellipsePoint(angle: number, y: number, outset = 0): Vector {
  return [(bandRadiusX + outset) * Math.cos(angle), y, (bandRadiusZ + outset) * Math.sin(angle)];
}

function bandSurfaces(): Surface[] {
  const surfaces: Surface[] = [];
  for (let index = 0; index < bandSegments; index++) {
    const start = (2 * Math.PI * index) / bandSegments;
    const end = (2 * Math.PI * (index + 1)) / bandSegments;
    const middle = (start + end) / 2;
    const vertices = [
      ellipsePoint(start, -bandHalfWidth),
      ellipsePoint(end, -bandHalfWidth),
      ellipsePoint(end, bandHalfWidth),
      ellipsePoint(start, bandHalfWidth),
    ];
    const normal = normalize([Math.cos(middle) / bandRadiusX, 0, Math.sin(middle) / bandRadiusZ]);
    const weave = ((index % 4) - 1.5) * 0.02;
    surfaces.push({ vertices, normal, material: "fabric", weave });
    surfaces.push({
      vertices,
      normal: [-normal[0], -normal[1], -normal[2]],
      material: "fabric",
      weave,
    });
  }
  return surfaces;
}

/** An offset clasp plate that rides above the band's upper edge opposite the pod. */
function claspSurface(): Surface {
  const start = claspCenterAngle - claspHalfArc;
  const end = claspCenterAngle + claspHalfArc;
  return {
    vertices: [
      ellipsePoint(start, claspLower, claspOutset),
      ellipsePoint(end, claspLower, claspOutset),
      ellipsePoint(end, claspUpper, claspOutset),
      ellipsePoint(start, claspUpper, claspOutset),
    ],
    normal: normalize([
      Math.cos(claspCenterAngle) / (bandRadiusX + claspOutset),
      0,
      Math.sin(claspCenterAngle) / (bandRadiusZ + claspOutset),
    ]),
    material: "clasp",
    weave: 0,
  };
}

/** A flat, beveled sensor pod on the band's top at +Z. */
function podSurfaces(): Surface[] {
  const insetX = podHalfX - podBevel;
  const insetY = podHalfY - podBevel;
  const base: Vector[] = [
    [-podHalfX, -podHalfY, podBase],
    [podHalfX, -podHalfY, podBase],
    [podHalfX, podHalfY, podBase],
    [-podHalfX, podHalfY, podBase],
  ];
  const crown = (corner: Vector): Vector => [
    corner[0] * (insetX / podHalfX),
    corner[1] * (insetY / podHalfY),
    podTop,
  ];
  const surfaces: Surface[] = [
    {
      vertices: base.map(crown),
      normal: [0, 0, 1],
      material: "pod",
      weave: 0,
    },
  ];
  base.forEach((start, index) => {
    const end = base[(index + 1) % base.length] ?? start;
    const top = crown(start);
    // The outward normal is the base edge crossed with the rise from the base corner to the crown.
    const edge: Vector = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
    const rise: Vector = [top[0] - start[0], top[1] - start[1], top[2] - start[2]];
    surfaces.push({
      vertices: [start, end, crown(end), top],
      normal: normalize(cross(edge, rise)),
      material: "pod",
      weave: 0,
    });
  });
  return surfaces;
}

// The band mesh is static, so it is built once rather than per pose.
const bandMesh: readonly Surface[] = [...bandSurfaces(), claspSurface(), ...podSurfaces()];

function mixColor(from: readonly number[], to: readonly number[], amount: number): string {
  const clamped = Math.min(1, Math.max(0, amount));
  return `#${from
    .map((channel, index) =>
      Math.round(channel + ((to[index] ?? channel) - channel) * clamped)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const graphite = [0x2b, 0x2f, 0x35];
const gray = [0x80, 0x87, 0x8f];
const pale = [0xc4, 0xc9, 0xcf];
const warm = [0xf0, 0xe7, 0xd6];
// The pod is a neutral charcoal, distinct from the graphite fabric and the lighter clasp.
const podDark = [0x16, 0x16, 0x16];
const podLight = [0x3a, 0x3a, 0x3a];

function materialFill(material: Material, value: number): string {
  if (material === "pod") return mixColor(podDark, podLight, value);
  if (material === "clasp") return mixColor(gray, pale, value);
  if (value <= 0.55) return mixColor(graphite, gray, value / 0.55);
  if (value <= 0.8) return mixColor(gray, pale, (value - 0.55) / 0.25);
  return mixColor(pale, warm, (value - 0.8) / 0.2);
}

function screen(point: Vector): string {
  const [x, y, z] = point;
  return `${(50 + 22 * (x - y)).toFixed(1)},${(50 + 11 * (x + y) - 24 * z).toFixed(1)}`;
}

/**
 * Projects the WHOOP band for one normalized [w, x, y, z] pose. Surfaces facing away from the
 * viewer are culled. The fabric and clasp are sorted far to near as one set. The pod is a
 * separate set, drawn after them when its up axis faces the viewer and before them otherwise.
 */
export function rotationBandPolygons(orientation: RotationOrientation): RotationArtworkPolygon[] {
  const [real = 1, x = 0, y = 0, z = 0] = orientation;
  const magnitude = Math.hypot(real, x, y, z) || 1;
  const rotation: Quaternion = [real / magnitude, x / magnitude, y / magnitude, z / magnitude];
  const visible = bandMesh.flatMap((surface) => {
    const worldNormal = rotate(rotation, surface.normal);
    if (dot(worldNormal, viewer) <= 0) return [];
    const worldVertices = surface.vertices.map((vertex) => rotate(rotation, vertex));
    // The mean depth keeps quads and the pod's faces comparable when sorting.
    const depth =
      worldVertices.reduce((total, vertex) => total + dot(vertex, viewer), 0) /
      worldVertices.length;
    const value = 0.3 + 0.75 * Math.max(0, dot(worldNormal, light)) + surface.weave;
    return [
      {
        depth,
        pod: surface.material === "pod",
        polygon: {
          points: worldVertices.map(screen).join(" "),
          fill: materialFill(surface.material, value),
        },
      },
    ];
  });
  const byDepth = (left: { depth: number }, right: { depth: number }) => left.depth - right.depth;
  const fabric = visible.filter((item) => !item.pod).sort(byDepth);
  const pod = visible.filter((item) => item.pod).sort(byDepth);
  const podFacesViewer = dot(rotate(rotation, [0, 0, 1]), viewer) >= 0;
  return (podFacesViewer ? [...fabric, ...pod] : [...pod, ...fabric]).map(({ polygon }) => polygon);
}

const motionDeviceTypeLabels = new Map([
  ["whoop", "WHOOP strap"],
  ["apple_watch", "Apple Watch"],
  ["iphone", "iPhone"],
  ["amazfit", "Amazfit"],
]);

/** Readable type text for a device; unknown or arbitrary uploader types stay as text. */
export function motionDeviceTypeLabel(deviceType: string): string {
  const known = motionDeviceTypeLabels.get(deviceType);
  if (known) return known;
  const words = deviceType.replaceAll("_", " ").trim();
  if (words === "" || words === "unknown") return "Motion sensor";
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}
