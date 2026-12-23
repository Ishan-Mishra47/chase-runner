import {
  Box3,
  BufferGeometry,
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Vector3,
} from "three";
import * as BufferGeometryUtils from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { MeshBVH } from "three-mesh-bvh";
import { loadGLTF } from "../core/assets";
import { TILE_COLOURS } from "../game/TileManager";
import { applyPalette } from "./palette";

/**
 * Every node in rang_chase_map.glb is named `Role_Kind_Index` (README-MAP §7),
 * so the whole map reads as gameplay data off the name prefix alone.
 */
export type MapRole =
  | "Tile"
  | "Prop"
  | "Building"
  | "Ground"
  | "Road"
  | "Collider"
  | "Spawn";

export interface TileRef {
  id: string;
  /** Colour token from the name. An ID, not the rendered colour — §6b. */
  colour: string;
  object: Object3D;
  centre: Vector3;
}

export interface SpawnRef {
  id: string;
  role: "runner" | "chaser";
  position: Vector3;
}

export interface GameMap {
  scene: Group;
  tiles: TileRef[];
  tilesByColour: Map<string, TileRef[]>;
  spawns: SpawnRef[];
  /** Merged static geometry for character collision. */
  collision: Mesh;
  /** Lightweight geometry (buildings, ground, walls) for camera occlusion only. */
  cameraCollision: Mesh;
  counts: Record<string, number>;
}

const NAME = /^(Tile|Prop|Building|Ground|Road|Collider|Spawn)_(.+?)(?:_(\d+))?$/;

/** Blender adds `.001`-style suffixes when names collide on import. */
function baseName(name: string) {
  return name.replace(/\.\d+$/, "");
}

function parse(name: string) {
  const m = NAME.exec(baseName(name));
  if (!m) return null;
  return { role: m[1] as MapRole, kind: m[2], index: m[3] ?? "" };
}

/**
 * A glTF node whose mesh has several primitives arrives as a Group carrying the
 * node name, with children named after the mesh data (`Car_E0_000_Mesh`). Those
 * children are still part of the same map object, so walk up to the nearest
 * ancestor that does carry a conforming name.
 */
function resolve(obj: Object3D) {
  for (let o: Object3D | null = obj; o; o = o.parent) {
    const info = parse(o.name);
    if (info) return info;
  }
  return null;
}

/**
 * Solid, non-walk-through geometry. Tiles and props are included so cars,
 * building edges, and other solid map objects block movement.
 */
const COLLIDES: ReadonlySet<MapRole> = new Set<MapRole>([
  "Tile",
  "Prop",
  "Building",
  "Ground",
  "Road",
  "Collider",
]);

const WATER_MATERIAL = /water|foam/i;
const DECAL_MATERIAL = /Joint|LineWhite|Dot_White|Track_Line|TreeShadow/i;
const FLUSH_NO_SHADOW = /Window|WinGlass|ShopGlass|WinLit|SignText|LineWhite|Dot_White|Joint|Track_Line|TreeShadow/i;
const TERRACE_MATERIAL = /roof|terrace|penthouse|pergola|louvre/i;
const MAP_BOUNDS = {
  minX: -190,
  maxX: 210,
  minZ: -180,
  maxZ: 300,
};

function isPassableMesh(mesh: Mesh) {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const names = materials
    .filter((m): m is MeshStandardMaterial => !!m)
    .map((m) => m.name);
  return (
    names.length > 0 &&
    names.every((name) => WATER_MATERIAL.test(name) || DECAL_MATERIAL.test(name))
  );
}

function isTerraceMesh(mesh: Mesh) {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return materials.some((material) => material && TERRACE_MATERIAL.test(material.name));
}

function addBoundaryWalls(geometries: BufferGeometry[]) {
  const wallHeight = 30;
  const wallThickness = 2;
  const width = MAP_BOUNDS.maxX - MAP_BOUNDS.minX + wallThickness * 2;
  const depth = MAP_BOUNDS.maxZ - MAP_BOUNDS.minZ + wallThickness * 2;
  const centreX = (MAP_BOUNDS.minX + MAP_BOUNDS.maxX) / 2;
  const centreZ = (MAP_BOUNDS.minZ + MAP_BOUNDS.maxZ) / 2;
  const walls = [
    [new BoxGeometry(wallThickness, wallHeight, depth), MAP_BOUNDS.minX - wallThickness / 2, wallHeight / 2, centreZ],
    [new BoxGeometry(wallThickness, wallHeight, depth), MAP_BOUNDS.maxX + wallThickness / 2, wallHeight / 2, centreZ],
    [new BoxGeometry(width, wallHeight, wallThickness), centreX, wallHeight / 2, MAP_BOUNDS.minZ - wallThickness / 2],
    [new BoxGeometry(width, wallHeight, wallThickness), centreX, wallHeight / 2, MAP_BOUNDS.maxZ + wallThickness / 2],
  ] as const;
  for (const [geometry, x, y, z] of walls) {
    geometry.translate(x, y, z);
    for (const attr of Object.keys(geometry.attributes)) {
      if (attr !== "position") geometry.deleteAttribute(attr);
    }
    geometries.push(geometry);
  }
}

function isCharacterPlaceholder(obj: Object3D): boolean {
  if (/^Prop_Runner(?:_|$)/i.test(obj.name)) return true;
  if (!(obj as Mesh).isMesh) return false;
  const mesh = obj as Mesh;
  if (/^Runner_(?:Body|Hair|Face)\b/i.test(mesh.name)) return true;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m && /^Char_(?:Body|Hair|Ink)\b/i.test(m.name));
}

/**
 * Assign the 8 tile colours with 2D blue-noise spatial spacing so that:
 *  1. Every local neighborhood has all 8 colours evenly represented.
 *  2. Adjacent or overlapping tiles (such as dots resting on planters/mulch)
 *     never receive the same colour.
 *  3. Both standable prop tiles (>= 0.35 m) and tiny decorative dots (< 0.35 m)
 *     maintain balanced global counts across the entire map.
 */
function assignTileColoursEvenly(tiles: TileRef[]): Map<Object3D, string> {
  const assigned = new Map<Object3D, string>();
  const nColours = TILE_COLOURS.length;
  const box = new Box3();
  const size = new Vector3();

  interface TileEntry {
    tile: TileRef;
    x: number;
    z: number;
    isTinyDot: boolean;
  }

  const entries: TileEntry[] = tiles.map((tile) => {
    box.setFromObject(tile.object).getSize(size);
    return {
      tile,
      x: tile.centre.x,
      z: tile.centre.z,
      isTinyDot: Math.max(size.x, size.z) < 0.35,
    };
  });

  // Spatial hash buckets of 16 m for O(1) nearby-tile lookup.
  const bucketSize = 16;
  const buckets = new Map<string, { x: number; z: number; c: number }[]>();
  const cellCounts = new Map<string, number[]>();
  const globalCounts = new Array<number>(nColours).fill(0);

  const bKey = (bx: number, bz: number) => `${bx},${bz}`;
  const cKey = (x: number, z: number) => `${Math.floor(x / 28)},${Math.floor(z / 28)}`;

  const assignSubset = (subset: TileEntry[]) => {
    // Process in fine 6 m row-major spatial order so neighborhoods fill coherently.
    subset.sort((a, b) => {
      const az = Math.floor(a.z / 6);
      const bz = Math.floor(b.z / 6);
      if (az !== bz) return az - bz;
      return a.x - b.x;
    });

    const tierCounts = new Array<number>(nColours).fill(0);

    for (let i = 0; i < subset.length; i++) {
      const e = subset[i];
      const bx = Math.floor(e.x / bucketSize);
      const bz = Math.floor(e.z / bucketSize);

      // Nearest squared distance from this tile to each already-placed colour.
      const minDistSq = new Array<number>(nColours).fill(bucketSize * bucketSize * 4);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = buckets.get(bKey(bx + dx, bz + dz));
          if (!list) continue;
          for (const nb of list) {
            const d2 = (nb.x - e.x) ** 2 + (nb.z - e.z) ** 2;
            if (d2 < minDistSq[nb.c]) minDistSq[nb.c] = d2;
          }
        }
      }

      const lk = cKey(e.x, e.z);
      let lCounts = cellCounts.get(lk);
      if (!lCounts) {
        lCounts = new Array<number>(nColours).fill(0);
        cellCounts.set(lk, lCounts);
      }

      const minTier = Math.min(...tierCounts);
      const minLocal = Math.min(...lCounts);

      // Score each colour: strongly prefer colours absent nearby & matching local/tier balance.
      let bestC = 0;
      let bestScore = -Infinity;
      for (let c = 0; c < nColours; c++) {
        // Keep tier counts strictly within ±2 of the minimum so global distribution stays even.
        if (tierCounts[c] > minTier + 2) continue;
        const dist = Math.sqrt(minDistSq[c]);
        const localPenalty = (lCounts[c] - minLocal) * 6.0;
        const tierPenalty = (tierCounts[c] - minTier) * 3.5;
        const globalPenalty = (globalCounts[c] - Math.min(...globalCounts)) * 0.5;
        const score = Math.min(dist, 24) - localPenalty - tierPenalty - globalPenalty;
        if (score > bestScore) {
          bestScore = score;
          bestC = c;
        }
      }

      const colour = TILE_COLOURS[bestC];
      e.tile.colour = colour;
      assigned.set(e.tile.object, colour);

      tierCounts[bestC]++;
      globalCounts[bestC]++;
      lCounts[bestC]++;

      const bk = bKey(bx, bz);
      let bList = buckets.get(bk);
      if (!bList) {
        bList = [];
        buckets.set(bk, bList);
      }
      bList.push({ x: e.x, z: e.z, c: bestC });
    }
  };

  assignSubset(entries.filter((e) => !e.isTinyDot));
  assignSubset(entries.filter((e) => e.isTinyDot));
  return assigned;
}

/**
 * Configure selective shadow casting (ground, roads, tree-shadow decals, and
 * tiny <0.35 m ground dots don't cast shadows) and merge static non-tile meshes
 * by material to slash WebGL draw calls while keeping Tile_* nodes intact.
 */
function optimizeSceneMeshes(scene: Group, tileObjects: Set<Object3D>) {
  const isTileSubtree = (obj: Object3D) => {
    for (let o: Object3D | null = obj; o; o = o.parent) {
      if (tileObjects.has(o)) return true;
    }
    return false;
  };

  const bounds = new Box3();
  const size = new Vector3();
  const staticMeshes: Mesh[] = [];

  scene.traverse((obj) => {
    if (!(obj as Mesh).isMesh) return;
    const mesh = obj as Mesh;
    const info = resolve(mesh);
    const tile = isTileSubtree(mesh);

    let cast = true;
    let receive = true;

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const allFlushNoShadow =
      mats.length > 0 &&
      mats.every((m) => m && FLUSH_NO_SHADOW.test((m as MeshStandardMaterial).name));

    if (info?.role === "Ground" || info?.role === "Road" || allFlushNoShadow) {
      cast = false;
    } else if (info?.kind === "TreeShadow") {
      cast = false;
      receive = false;
    } else if (tile) {
      bounds.setFromObject(mesh).getSize(size);
      if (Math.max(size.x, size.z) < 0.35 && size.y < 0.35) cast = false;
    }

    mesh.castShadow = cast;
    mesh.receiveShadow = receive;

    // Only batch single-material static scenery/buildings; leave Tile_* objects separate.
    if (!tile && !Array.isArray(mesh.material) && mesh.material) {
      staticMeshes.push(mesh);
    }
  });

  type BatchBucket = {
    mat: MeshStandardMaterial;
    cast: boolean;
    receive: boolean;
    geoms: BufferGeometry[];
  };
  const buckets = new Map<string, BatchBucket>();

  for (const mesh of staticMeshes) {
    const mat = mesh.material as MeshStandardMaterial;
    const key = `${mat.uuid}|${mesh.castShadow ? 1 : 0}|${mesh.receiveShadow ? 1 : 0}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { mat, cast: mesh.castShadow, receive: mesh.receiveShadow, geoms: [] };
      buckets.set(key, bucket);
    }

    const g = mesh.geometry.clone();
    if (!g.attributes.normal) g.computeVertexNormals();
    for (const attr of Object.keys(g.attributes)) {
      if (attr !== "position" && attr !== "normal") g.deleteAttribute(attr);
    }
    if (!g.index) {
      const count = g.attributes.position.count;
      const indices = new Uint32Array(count);
      for (let i = 0; i < count; i++) indices[i] = i;
      g.setIndex(Array.from(indices));
    }
    g.applyMatrix4(mesh.matrixWorld);
    bucket.geoms.push(g);

    const parent = mesh.parent;
    parent?.remove(mesh);
    mesh.geometry.dispose();
    if (parent && parent !== scene && parent.children.length === 0 && !/^Spawn_/.test(parent.name)) {
      parent.parent?.remove(parent);
    }
  }

  const batchGroup = new Group();
  batchGroup.name = "StaticBatches";
  let mergedCount = 0;
  for (const bucket of buckets.values()) {
    const merged = BufferGeometryUtils.mergeGeometries(bucket.geoms, false);
    bucket.geoms.forEach((g) => g.dispose());
    if (!merged) continue;
    const m = new Mesh(merged, bucket.mat);
    m.castShadow = bucket.cast;
    m.receiveShadow = bucket.receive;
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    m.name = `StaticBatch_${mergedCount++}`;
    batchGroup.add(m);
  }
  batchGroup.matrixAutoUpdate = false;
  batchGroup.updateMatrix();
  scene.add(batchGroup);
  console.info(`[map] batched ${staticMeshes.length} static meshes -> ${mergedCount} draw calls`);
}

export async function loadMap(
  url = "/models/map.glb",
  onProgress?: (f: number) => void,
): Promise<GameMap> {
  const gltf = await loadGLTF(url, onProgress);
  const scene = gltf.scene as Group;

  // Placeholder runner meshes were left at spawn points in the map export and
  // most sub-meshes (Runner_Body/Hair/Face) were misclassified as Tile_*.
  // Strip every matching prop/mesh before tiles and collision are built.
  const charPlaceholders: Object3D[] = [];
  scene.traverse((obj) => {
    if (isCharacterPlaceholder(obj)) charPlaceholders.push(obj);
  });
  for (const prop of charPlaceholders) {
    const parent = prop.parent;
    parent?.remove(prop);
    if (parent && parent !== scene && parent.children.length === 0) {
      parent.parent?.remove(parent);
    }
  }

  const tiles: TileRef[] = [];
  const spawns: SpawnRef[] = [];
  const counts: Record<string, number> = {};
  const collisionGeoms: BufferGeometry[] = [];
  const camCollisionGeoms: BufferGeometry[] = [];
  const unmatched: string[] = [];

  const centre = new Vector3();
  scene.updateMatrixWorld(true);

  const bounds = new Box3();

  scene.traverse((obj) => {
    // Pass 1: gameplay objects, keyed off the object's own name.
    const own = parse(obj.name);
    if (own) {
      counts[own.role] = (counts[own.role] ?? 0) + 1;
      if (own.role === "Spawn") {
        spawns.push({
          id: obj.name,
          role: own.kind.toLowerCase().startsWith("chaser") ? "chaser" : "runner",
          position: obj.getWorldPosition(new Vector3()),
        });
        return;
      }
      if (own.role === "Tile") {
        bounds.setFromObject(obj);
        tiles.push({
          id: baseName(obj.name),
          colour: own.kind,
          object: obj,
          centre: bounds.getCenter(centre.clone()),
        });
      }
    } else if (obj !== scene && obj.name && !resolve(obj)) {
      unmatched.push(obj.name);
    }

    // Pass 2: collision, which has to reach the primitive children too.
    if (!(obj as Mesh).isMesh) return;
    const mesh = obj as Mesh;
    const info = resolve(mesh);
    const terrace = isTerraceMesh(mesh);
    if (
      info &&
      (COLLIDES.has(info.role) || terrace) &&
      info.kind !== "TreeShadow" &&
      !/(?:LaneMarkings|GateZebra)/i.test(info.kind) &&
      !isPassableMesh(mesh)
    ) {
      // Skip tiny decorative ground dots (<0.25 m) so player feet never snag in flowerbeds.
      bounds.setFromObject(mesh).getSize(centre);
      if (info.role === "Tile" && Math.max(centre.x, centre.z) < 0.25 && centre.y < 0.25) {
        return;
      }
      // Bake the world transform in — the merged mesh sits at the origin.
      const g = mesh.geometry.clone();
      g.applyMatrix4(mesh.matrixWorld);
      for (const attr of Object.keys(g.attributes)) {
        if (attr !== "position") g.deleteAttribute(attr);
      }
      if (!g.index) {
        const count = g.attributes.position.count;
        const indices = new Uint32Array(count);
        for (let i = 0; i < count; i++) indices[i] = i;
        g.setIndex(Array.from(indices));
      }
      collisionGeoms.push(g);
      // Camera occlusion only needs large solid blockers — never thin poles,
      // bollards, crates, bushes, or cars right beside the player.
      if (
        info.role === "Building" ||
        info.role === "Ground" ||
        info.kind === "Wall" ||
        info.kind === "Gate"
      ) {
        camCollisionGeoms.push(g.clone());
      }
    }
  });

  addBoundaryWalls(collisionGeoms);

  if (unmatched.length) {
    console.warn(
      `[map] ${unmatched.length} nodes do not match the naming convention:`,
      unmatched.slice(0, 20).join(", "),
    );
  }

  const t0 = performance.now();
  const merged = BufferGeometryUtils.mergeGeometries(collisionGeoms, false);
  if (!merged) throw new Error("collision merge failed — mismatched attributes");
  collisionGeoms.forEach((g) => g.dispose());
  merged.boundsTree = new MeshBVH(merged);
  console.info(
    `[map] collision: ${collisionGeoms.length} meshes, ` +
    `${merged.index!.count / 3} tris, BVH in ${(performance.now() - t0).toFixed(0)} ms`,
  );
  const collision = new Mesh(merged, new MeshStandardMaterial({ wireframe: true }));
  collision.visible = false;
  collision.matrixAutoUpdate = false;
  collision.updateMatrix();
  collision.name = "MapCollision";

  const camMerged = camCollisionGeoms.length
    ? BufferGeometryUtils.mergeGeometries(camCollisionGeoms, false)
    : null;
  camCollisionGeoms.forEach((g) => g.dispose());
  if (camMerged) camMerged.boundsTree = new MeshBVH(camMerged);
  const cameraCollision = camMerged
    ? new Mesh(camMerged, new MeshStandardMaterial({ wireframe: true }))
    : collision;
  if (cameraCollision !== collision) {
    cameraCollision.visible = false;
    cameraCollision.matrixAutoUpdate = false;
    cameraCollision.updateMatrix();
    cameraCollision.name = "CameraCollision";
  }

  // Balance tile colours spatially across the map, then apply them to meshes.
  const tileColourMap = assignTileColoursEvenly(tiles);

  applyPalette(scene, (obj) => {
    for (let o: Object3D | null = obj; o; o = o.parent) {
      const assigned = tileColourMap.get(o);
      if (assigned) return assigned;
    }
    return null;
  });

  optimizeSceneMeshes(scene, new Set(tiles.map((t) => t.object)));

  const tilesByColour = new Map<string, TileRef[]>();
  for (const t of tiles) {
    const list = tilesByColour.get(t.colour);
    if (list) list.push(t);
    else tilesByColour.set(t.colour, [t]);
  }

  return { scene, tiles, tilesByColour, spawns, collision, cameraCollision, counts };
}
