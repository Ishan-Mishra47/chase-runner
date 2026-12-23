import { Box3, Color, Mesh, MeshStandardMaterial, Object3D, Vector3 } from "three";
import type { GameMap, TileRef } from "../map/MapLoader";

/** The eight colours a chaser can call. Matches the `Tile_<Colour>_NNN` tokens. */
export const TILE_COLOURS = [
  "Red",
  "Orange",
  "Yellow",
  "Green",
  "Cyan",
  "Blue",
  "Purple",
  "Magenta",
] as const;
export type TileColour = (typeof TILE_COLOURS)[number];

export interface TileState extends TileRef {
  isValid: boolean;
  occupants: Set<string>;
  maxOccupants: number;
  /** World-space box, grown a little so "on it" is forgiving at the edges. */
  bounds: Box3;
}

/**
 * Owns tile colour, the black-and-white blind-scatter look, and which tiles are
 * safe. The selection here mirrors what the server will run — during the blind
 * scatter the result must never reach the client, so this stays behind the same
 * interface the network layer will implement.
 */
export class TileManager {
  readonly tiles: TileState[];
  private valid = new Set<TileState>();
  private greyscale = false;
  /** Original colour per material, so the greyscale pass is reversible. */
  private originalColours = new Map<MeshStandardMaterial, Color>();
  private mapMaterials: MeshStandardMaterial[] = [];

  constructor(private map: GameMap) {
    const box = new Box3();
    this.tiles = map.tiles.map((t) => ({
      ...t,
      isValid: false,
      occupants: new Set<string>(),
      maxOccupants: 1,
      bounds: box.setFromObject(t.object).clone().expandByScalar(0.15),
    }));
    this.collectMaterials();
  }

  private collectMaterials() {
    const seen = new Set<MeshStandardMaterial>();
    this.map.scene.traverse((o) => {
      const mesh = o as Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats as MeshStandardMaterial[]) {
        if (!m || seen.has(m)) continue;
        seen.add(m);
        this.originalColours.set(m, m.color.clone());
        this.mapMaterials.push(m);
      }
    });
  }

  /** Blind scatter renders the whole map black and white (build plan §BLIND_SCATTER). */
  setGreyscale(on: boolean) {
    if (on === this.greyscale) return;
    this.greyscale = on;
    for (const m of this.mapMaterials) {
      const original = this.originalColours.get(m)!;
      if (on) {
        // Rec. 709 luma, so the value structure of the map survives.
        const l = 0.2126 * original.r + 0.7152 * original.g + 0.0722 * original.b;
        m.color.setRGB(l, l, l);
      } else {
        m.color.copy(original);
      }
    }
  }

  /**
   * `valid_tile_count = ceil(active_players / max_players_per_tile)` — the tiles
   * are drawn from the chaser's colour only, and stay ordinary-looking: nothing
   * about a valid tile is highlighted (build plan §REVEAL).
   *
   * Picks spatially spaced tiles (preferring standable prop tiles >= 0.35 m
   * over tiny 0.2 m flower dots) so valid tiles aren't all clustered in the park.
   */
  selectValidTiles(
    colour: TileColour,
    activePlayers: number,
    maxPerTile: number,
    rng: () => number = Math.random,
    minDistance = 24,
  ): TileState[] {
    this.clearValid();
    const allColour = this.tiles.filter((t) => t.colour === colour);
    const props = allColour.filter((t) => {
      const sx = t.bounds.max.x - t.bounds.min.x - 0.3;
      const sz = t.bounds.max.z - t.bounds.min.z - 0.3;
      return Math.max(sx, sz) >= 0.35;
    });
    const pool = props.length >= Math.ceil(activePlayers / maxPerTile) ? props : allColour;
    const want = Math.min(pool.length, Math.ceil(activePlayers / maxPerTile));

    // Shuffle candidates first, then accept picks that respect minDistance.
    const candidates = [...pool];
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }

    const picked: TileState[] = [];
    const minDistSq = minDistance * minDistance;
    for (const tile of candidates) {
      if (picked.length >= want) break;
      const farEnough = picked.every((p) => {
        const dx = p.centre.x - tile.centre.x;
        const dz = p.centre.z - tile.centre.z;
        return dx * dx + dz * dz >= minDistSq;
      });
      if (farEnough) picked.push(tile);
    }

    // Backfill remaining slots if the requested count exceeds spatial spacing.
    if (picked.length < want) {
      const chosen = new Set(picked);
      for (const tile of candidates) {
        if (picked.length >= want) break;
        if (!chosen.has(tile)) picked.push(tile);
      }
    }

    for (const tile of picked) {
      tile.isValid = true;
      tile.maxOccupants = maxPerTile;
      this.valid.add(tile);
    }
    return picked;
  }

  clearValid() {
    for (const t of this.valid) {
      t.isValid = false;
      t.occupants.clear();
    }
    this.valid.clear();
  }

  get validTiles(): ReadonlySet<TileState> {
    return this.valid;
  }

  /**
   * The tile a player is standing on, or null. Safety needs *continuous*
   * contact, so this is asked every tick rather than latched on touch.
   */
  tileAt(position: Vector3, feetTolerance = 0.35): TileState | null {
    for (const t of this.valid) {
      if (
        position.x >= t.bounds.min.x &&
        position.x <= t.bounds.max.x &&
        position.z >= t.bounds.min.z &&
        position.z <= t.bounds.max.z &&
        position.y >= t.bounds.min.y - feetTolerance &&
        position.y <= t.bounds.max.y + feetTolerance
      ) {
        return t;
      }
    }
    return null;
  }

  /**
   * Claim a place on `tile`. Overflow past `maxOccupants` is refused, which is
   * what leaves late runners exposed.
   */
  claim(tile: TileState, playerId: string): boolean {
    if (tile.occupants.has(playerId)) return true;
    if (tile.occupants.size >= tile.maxOccupants) return false;
    tile.occupants.add(playerId);
    return true;
  }

  release(playerId: string) {
    for (const t of this.valid) t.occupants.delete(playerId);
  }

  private readonly lastCullOrigin = new Vector3(Infinity, Infinity, Infinity);
  private readonly cullVisibility: boolean[] = [];

  /**
   * Hide tiles well beyond the active fog horizon with a hysteresis band
   * (hide past `maxDist`, re-show inside `maxDist - 20`) so props and their
   * shadows never flicker or pop visibly near the view boundary.
   */
  updateCulling(origin: Vector3, maxDist: number, force = false) {
    if (!force) {
      const movedX = origin.x - this.lastCullOrigin.x;
      const movedZ = origin.z - this.lastCullOrigin.z;
      if (movedX * movedX + movedZ * movedZ < 16) return; // re-evaluate every >= 4 m moved
    }
    this.lastCullOrigin.copy(origin);
    const hideSq = maxDist * maxDist;
    const showDist = Math.max(0, maxDist - 20);
    const showSq = showDist * showDist;
    for (let i = 0; i < this.tiles.length; i++) {
      const t = this.tiles[i];
      const dx = t.centre.x - origin.x;
      const dz = t.centre.z - origin.z;
      const dSq = dx * dx + dz * dz;
      const wasVisible = this.cullVisibility[i] ?? true;
      const nextVisible = wasVisible ? dSq <= hideSq : dSq <= showSq;
      if (nextVisible !== wasVisible || force) {
        this.cullVisibility[i] = nextVisible;
        t.object.visible = nextVisible;
      }
    }
  }

  /** Debug only — the real game must never mark valid tiles for the client. */
  debugHighlight(on: boolean) {
    for (const t of this.tiles) {
      t.object.traverse((o) => {
        const mesh = o as Mesh;
        if (!mesh.isMesh) return;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats as MeshStandardMaterial[]) {
          if (m && "emissive" in m) {
            m.emissive.setHex(on && t.isValid ? 0x333300 : 0x000000);
          }
        }
      });
    }
  }

  /** Colours actually present on the map, in a stable order. */
  availableColours(): TileColour[] {
    return TILE_COLOURS.filter((c) => (this.map.tilesByColour.get(c)?.length ?? 0) > 0);
  }

  static isTile(o: Object3D) {
    return o.name.startsWith("Tile_");
  }
}
