import {
  ACESFilmicToneMapping,
  Clock,
  Color,
  DirectionalLight,
  Fog,
  HemisphereLight,
  Mesh,
  PCFSoftShadowMap,
  PointLight,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from "three";
import { acceleratedRaycast } from "three-mesh-bvh";
import { PhysicsWorld } from "../physics/PhysicsWorld";
import { loadMap, type GameMap } from "../map/MapLoader";
import {
  CHASER_COLOURS,
  Character,
  RUNNER_COLOURS,
  loadCharacterAsset,
} from "../characters/Character";
import { PlayerController } from "../player/PlayerController";
import { FollowCamera } from "../player/FollowCamera";
import { Input } from "./Input";
import { TileManager, type TileState } from "../game/TileManager";
import {
  DEFAULT_CONFIG,
  MatchState,
  type Phase,
  type RoomConfig,
} from "../game/MatchState";

/** Placeholder identity until the Colyseus room hands out real session ids. */
const LOCAL_PLAYER = "local";

/** Comfortable limited render-distance presets (fog near, fog far, shadow half-extent in metres). */
export const RENDER_DIST_PRESETS = [
  { label: "Near", near: 38, far: 115, shadowExtent: 90 },
  { label: "Balanced", near: 55, far: 165, shadowExtent: 125 },
  { label: "Far", near: 95, far: 280, shadowExtent: 205 },
] as const;

const SUN_DIR = new Vector3(120, 180, 80).normalize();
const SUN_RIGHT = new Vector3().crossVectors(new Vector3(0, 1, 0), SUN_DIR).normalize();
const SUN_UP = new Vector3().crossVectors(SUN_DIR, SUN_RIGHT).normalize();
const SUN_DIST = 280;
const _shadowFocus = new Vector3();

// Route every raycast through the BVH — the map collider is a single merged
// mesh with ~1.2 M triangles and the naive path is unusable on it.
Mesh.prototype.raycast = acceleratedRaycast;

export class Game {
  private renderer: WebGLRenderer;
  private scene = new Scene();
  private clock = new Clock();
  private input = new Input();
  private cam: FollowCamera;
  private physics?: PhysicsWorld;
  private player?: PlayerController;
  private map?: GameMap;
  private hud: HTMLElement;
  private accumulator = 0;
  private readonly fixedStep = 1 / 60;
  private frameCount = 0;
  private fpsTimer = 0;
  private currentFps = 60;
  private renderPresetIndex = 1; // Default: Balanced (165 m)
  private renderFar: number = RENDER_DIST_PRESETS[1].far;
  private shadowExtent: number = RENDER_DIST_PRESETS[1].shadowExtent;
  private shadowMapSize = 2048;
  private contextLost = false;
  private readonly fog = new Fog(0x9fc6e8, RENDER_DIST_PRESETS[1].near, RENDER_DIST_PRESETS[1].far);

  constructor(
    private container: HTMLElement,
    hud: HTMLElement,
  ) {
    this.hud = hud;
    this.renderer = new WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    container.appendChild(this.renderer.domElement);

    this.renderer.domElement.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.contextLost = true;
      this.hud.textContent = "WebGL context lost — waiting to restore…";
    });
    this.renderer.domElement.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      this.resize();
    });

    this.cam = new FollowCamera(this.renderer.domElement);
    this.scene.background = new Color(0x9fc6e8);
    this.scene.fog = this.fog;
    this.addLights();
    this.applyRenderDistance(
      RENDER_DIST_PRESETS[1].near,
      RENDER_DIST_PRESETS[1].far,
      RENDER_DIST_PRESETS[1].shadowExtent,
    );

    addEventListener("resize", () => this.resize());
    this.resize();
  }

  private addLights() {
    this.scene.add(new HemisphereLight(0xe4f1ff, 0x48523d, 1.45));
    const maxTex = this.renderer.capabilities.maxTextureSize;
    this.shadowMapSize = maxTex >= 4096 ? 4096 : 2048;

    const sun = new DirectionalLight(0xfff5e4, 1.85);
    sun.position.copy(SUN_DIR).multiplyScalar(SUN_DIST);
    sun.castShadow = true;
    sun.shadow.mapSize.set(this.shadowMapSize, this.shadowMapSize);
    // Cover the full active view distance so shadows never cut off inside fog.
    const s = this.shadowExtent;
    sun.shadow.camera.left = -s;
    sun.shadow.camera.right = s;
    sun.shadow.camera.top = s;
    sun.shadow.camera.bottom = -s;
    sun.shadow.camera.near = 10;
    sun.shadow.camera.far = 650;
    sun.shadow.bias = -0.00018;
    sun.shadow.normalBias = 0.045;
    this.scene.add(sun, sun.target);
    this.sun = sun;

    // Warm point light illuminating the "RANG CHASE" gate title & bronze crest (z=60.1, y=6.4..7.5).
    const signGlow = new PointLight(0xffcf56, 20, 20, 1.5);
    signGlow.position.set(0, 6.7, 61.0);
    this.scene.add(signGlow);
  }

  private sun!: DirectionalLight;

  async load(onProgress?: (label: string, f: number) => void) {
    onProgress?.("physics", 0);
    this.physics = await PhysicsWorld.create();

    onProgress?.("map", 0);
    this.map = await loadMap("/models/map.glb", (f) => onProgress?.("map", f));
    this.scene.add(this.map.scene, this.map.collision);
    this.physics.createMapCollider(this.map.collision.geometry);

    onProgress?.("character", 0);
    const params = new URLSearchParams(location.search);
    // ?role=chaser previews/switches directly to the hunter role & POV.
    this.role = params.get("role") === "chaser" ? "chaser" : "runner";
    // ?char=… swaps the model without a rebuild, for comparing export settings.
    const explicitChar = params.get("char");
    let asset;
    let applyRoleTint = true;
    if (explicitChar) {
      asset = await loadCharacterAsset(explicitChar);
    } else if (this.role === "chaser") {
      applyRoleTint = false;
      asset = await loadCharacterAsset("/models/character_chaser.glb").catch(
        (err) => {
          applyRoleTint = true;
          console.warn(
            "Chaser model /models/character_chaser.glb not found; falling back to /models/character_a.glb",
            err,
          );
          return loadCharacterAsset("/models/character_a.glb");
        },
      );
    } else {
      asset = await loadCharacterAsset("/models/character_a.glb");
    }
    const character = new Character(asset);
    if (applyRoleTint) {
      character.setColours(
        this.role === "chaser" ? CHASER_COLOURS : RUNNER_COLOURS[0],
      );
    }
    this.player = new PlayerController(character, this.physics);
    this.character = character;
    this.scene.add(this.player.object);

    if (this.role === "chaser") {
      this.cam.eyeHeight = 0.90;
      const chaserSpawn = this.map.spawns.find(
        (s) => s.role === "chaser",
      )?.position;
      const spawnPos = chaserSpawn
        ? new Vector3(chaserSpawn.x, chaserSpawn.y + 1.5, chaserSpawn.z)
        : new Vector3(0, 1.5, 16);
      this.player.spawn(spawnPos, 0);
      this.cam.yaw = 0;
    } else {
      this.cam.eyeHeight = 0.75;
      // Spawn in the wide-open park promenade where there are no benches or obstructions.
      this.player.spawn(new Vector3(0, 2, 20));
    }
    this.tiles = new TileManager(this.map);

    // Optional ?renderDist= override (clamped to a comfortable playable range).
    if (params.has("renderDist")) {
      const dist = Number(params.get("renderDist"));
      if (Number.isFinite(dist)) {
        const far = Math.max(85, Math.min(400, dist));
        this.applyRenderDistance(Math.round(far * 0.34), far);
      }
    }
    this.tiles.updateCulling(this.player.object.position, this.renderFar + 50, true);

    // Phase lengths are admin config; until the lobby UI exists they can be
    // overridden per-load (?scatter=2&settle=1&hunt=10) for testing.
    const secs = (key: string, fallback: number) => {
      if (!params.has(key)) return fallback;
      const n = Number(params.get(key));
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const config: RoomConfig = {
      ...DEFAULT_CONFIG,
      blindScatterDuration: secs("scatter", DEFAULT_CONFIG.blindScatterDuration),
      settleDuration: secs("settle", DEFAULT_CONFIG.settleDuration),
      openHuntDuration: secs("hunt", DEFAULT_CONFIG.openHuntDuration),
    };
    this.match = new MatchState(config, {
      onPhase: (phase) => this.onPhase(phase),
      onEnd: (result) => console.info("[match] result", result),
    });
    this.match.start();
    onProgress?.("ready", 1);
  }

  private character?: Character;
  private tiles?: TileManager;
  private match?: MatchState;
  private holding: TileState | null = null;
  private role: "runner" | "chaser" = "runner";
  private safe = false;

  /**
   * Phase transitions the client is allowed to act on. Tile selection is server
   * work — running it here is a stand-in until the Colyseus room exists, and it
   * deliberately happens at REVEAL, not before.
   */
  private onPhase(phase: Phase) {
    if (!this.tiles || !this.match) return;
    this.tiles.setGreyscale(this.match.mapIsGreyscale);

    if (phase === "BLIND_SCATTER") {
      const colours = this.tiles.availableColours();
      this.match.pickColour(colours[Math.floor(Math.random() * colours.length)]);
    }
    if (phase === "REVEAL" && this.match.chaserColour) {
      const cfg = this.match.config;
      this.tiles.selectValidTiles(
        this.match.chaserColour,
        cfg.numRunners + cfg.numChasers,
        cfg.maxPlayersPerTile,
      );
    }
    if (phase === "MATCH_END") this.tiles.clearValid();
  }

  start() {
    this.clock.start();
    this.accumulator = 0;
    this.frameCount = 0;
    this.fpsTimer = 0;
    this.renderer.setAnimationLoop(() => this.frame());
  }

  private frame() {
    if (this.contextLost) return;
    const dt = Math.min(this.clock.getDelta(), 0.1);

    this.frameCount++;
    this.fpsTimer += dt;
    if (this.fpsTimer >= 0.3) {
      this.currentFps = Math.round(this.frameCount / this.fpsTimer);
      this.frameCount = 0;
      this.fpsTimer = 0;
    }

    // Fixed-step simulation: cap accumulator to 0.1s to avoid death spirals
    this.accumulator = Math.min(this.accumulator + dt, 0.1);
    let steps = 0;
    while (this.accumulator >= this.fixedStep && steps < 4) {
      const yaw = (this.input.held("KeyE") ? -1 : 0) + (this.input.held("KeyQ") ? 1 : 0);
      this.cam.yaw += yaw * this.fixedStep * 1.8;
      this.player?.update(this.fixedStep, this.input, this.cam.yaw);
      this.physics?.step(this.fixedStep);
      this.accumulator -= this.fixedStep;
      steps++;
    }
    this.input.endFrame();

    // Interpolate player object between physics ticks for buttery smooth rendering
    const alpha = Math.min(this.accumulator / this.fixedStep, 1.0);
    this.player?.interpolate(alpha);

    this.match?.update(dt);
    this.updateSafety();
    this.character?.update(dt);

    if (this.player) {
      this.cam.update(
        dt,
        this.player.object,
        this.map?.cameraCollision ?? this.map?.collision,
      );
      this.updateSunShadow();
      // Hysteresis culling keeps props & their shadows from popping inside view distance.
      this.tiles?.updateCulling(this.player.object.position, this.renderFar + 50);
    }

    this.renderer.render(this.scene, this.cam.camera);
    this.drawHud(dt);
  }

  /**
   * Safety is continuous contact, re-tested every frame: stepping off a valid
   * tile drops it immediately, even before the open hunt (build plan §Core Rules).
   */
  private updateSafety() {
    if (!this.tiles || !this.match || !this.player) return;
    const tile = this.tiles.tileAt(this.player.object.position);

    if (this.holding && this.holding !== tile) {
      this.tiles.release(LOCAL_PLAYER);
      this.holding = null;
    }
    if (tile && tile !== this.holding) {
      this.holding = this.tiles.claim(tile, LOCAL_PLAYER) ? tile : null;
    }
    this.safe = this.match.tilesAreSafe && this.holding !== null;
  }

  /**
   * Snap the directional shadow frustum on the *light's own orthonormal (right, up)
   * texel grid* (not world X/Y/Z) with Y anchored at ground level so shadows never
   * crawl, shimmer, or bounce when the player runs or jumps.
   */
  private updateSunShadow() {
    if (!this.player) return;
    const lead = this.shadowExtent * 0.22;
    _shadowFocus.set(
      this.player.object.position.x - Math.sin(this.cam.yaw) * lead,
      0,
      this.player.object.position.z - Math.cos(this.cam.yaw) * lead,
    );
    const texel = (this.shadowExtent * 2) / this.shadowMapSize;
    const u = Math.round(_shadowFocus.dot(SUN_RIGHT) / texel) * texel;
    const v = Math.round(_shadowFocus.dot(SUN_UP) / texel) * texel;
    const w = _shadowFocus.dot(SUN_DIR);

    this.sun.target.position
      .set(0, 0, 0)
      .addScaledVector(SUN_RIGHT, u)
      .addScaledVector(SUN_UP, v)
      .addScaledVector(SUN_DIR, w);
    this.sun.position
      .copy(this.sun.target.position)
      .addScaledVector(SUN_DIR, SUN_DIST);
  }

  private hudTimer = 0;
  private drawHud(dt: number) {
    this.hudTimer += dt;
    if (this.hudTimer < 0.15 || !this.player) return;
    this.hudTimer = 0;
    const p = this.player.object.position;
    const speed = Math.hypot(this.player.velocity.x, this.player.velocity.z);
    const m = this.match;
    const clock = m && m.remaining !== Infinity ? `${m.remaining.toFixed(1)}s` : "--";
    // Keep the chaser's chosen colour secret from runners during BLIND_SCATTER.
    const colourLabel =
      m?.phase === "BLIND_SCATTER" && this.role === "runner"
        ? "hidden"
        : m?.chaserColour ?? "-";
    this.hud.textContent =
      `${this.currentFps} fps  ·  view ${Math.round(this.renderFar)}m\n` +
      `role  ${this.role}\n` +
      `phase ${m?.phase ?? "-"}  ${clock}  colour ${colourLabel}\n` +
      `tile  ${this.holding?.id ?? "none"}  ${this.safe ? "SAFE" : "exposed"}` +
      `  (${this.tiles?.validTiles.size ?? 0} valid)\n` +
      `pos  ${p.x.toFixed(1)} ${p.y.toFixed(1)} ${p.z.toFixed(1)}\n` +
      `spd  ${speed.toFixed(2)} m/s   ${this.player.grounded ? "ground" : "air"}\n` +
      `anim ${this.character?.state ?? "-"}\n` +
      `WASD move · Shift run · Space jump · V view dist\n` +
      (this.cam.pointerLocked
        ? `mouse look active · Esc to release`
        : `drag to orbit · click to capture mouse · Q/E turn`);
  }

  private applyRenderDistance(near: number, far: number, shadowExtent?: number) {
    this.renderFar = far;
    this.fog.near = near;
    this.fog.far = far;
    this.cam.setRenderDistance(far);
    const extent = shadowExtent ?? Math.max(85, Math.min(220, Math.round(far * 0.74)));
    this.shadowExtent = extent;
    if (this.sun) {
      const sc = this.sun.shadow.camera;
      sc.left = -extent;
      sc.right = extent;
      sc.top = extent;
      sc.bottom = -extent;
      sc.updateProjectionMatrix();
    }
    if (this.player && this.tiles) {
      this.tiles.updateCulling(this.player.object.position, this.renderFar + 50, true);
    }
  }

  cycleRenderDistance(): string {
    this.renderPresetIndex = (this.renderPresetIndex + 1) % RENDER_DIST_PRESETS.length;
    const preset = RENDER_DIST_PRESETS[this.renderPresetIndex];
    this.applyRenderDistance(preset.near, preset.far, preset.shadowExtent);
    return `${preset.label} (${preset.far}m)`;
  }

  get renderDistanceLabel(): string {
    const preset = RENDER_DIST_PRESETS[this.renderPresetIndex];
    return `${preset.label} (${Math.round(this.renderFar)}m)`;
  }

  private resize() {
    const w = this.container.clientWidth || innerWidth;
    const h = this.container.clientHeight || innerHeight;
    this.renderer.setSize(w, h, true);
    this.cam.resize(w, h);
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  requestPointerLock() {
    this.cam.requestLock();
  }
}
