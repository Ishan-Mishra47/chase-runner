import { Mesh, Object3D, PerspectiveCamera, Raycaster, Vector3 } from "three";

/** Prevent the camera from flipping upside down past zenith or dipping far underground. */
const PITCH_MIN = -0.15;
const PITCH_MAX = Math.PI / 2 - 0.05;
/** Closest the occlusion test may put the camera to the player, in metres. */
const MIN_PULL_IN = 0.55;

/**
 * Orbit follow camera with mouse control:
 *
 * - **drag** with either button to orbit (360° yaw, clamped upright pitch)
 * - **click** to capture the pointer and look around freely; Esc releases
 * - **wheel** to zoom
 * - **Q/E** turn horizontally without touching the mouse
 */
export class FollowCamera {
  readonly camera: PerspectiveCamera;
  yaw = 0;
  distance = 7.5;
  /** Vertical orbit angle in radians (clamped so it never flips upside down). */
  pitch = 0.72;
  /** Mouse look sensitivity, radians per pixel. */
  sensitivity = 0.005;
  invertY = false;
  /** Horizontal shoulder offset in metres: 0 = dead-center, >0 = right, <0 = left. */
  shoulderOffset = 0;
  private readonly target = new Vector3();
  private readonly desiredTarget = new Vector3();
  private readonly desired = new Vector3();
  private readonly rayDir = new Vector3();
  private readonly ray = new Raycaster();
  private hasInitialized = false;
  private smoothedDist = 7.5;
  /** Eye level is ~0.75 m on a 1.20 m runner, slightly higher on taller hunter. */
  eyeHeight = 0.75;
  private dragging = false;
  private locked = false;
  /** A drag must not also count as the click that grabs the pointer. */
  private movedWhileDown = 0;

  constructor(private dom: HTMLElement) {
    // Balanced near/far range improves 24-bit depth precision while trimming far overdraw.
    this.camera = new PerspectiveCamera(48, 1, 0.35, 190);
    this.camera.position.set(0, 6, 8);

    dom.addEventListener("contextmenu", (e) => e.preventDefault());

    dom.addEventListener("pointerdown", (e) => {
      if (this.locked) return;
      this.dragging = true;
      this.movedWhileDown = 0;
      dom.setPointerCapture(e.pointerId);
    });
    const stop = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      if (dom.hasPointerCapture(e.pointerId)) dom.releasePointerCapture(e.pointerId);
      // A click that barely moved is a request to capture the pointer.
      if (this.movedWhileDown < 4 && e.button === 0) this.requestLock();
    };
    dom.addEventListener("pointerup", stop);
    dom.addEventListener("pointercancel", stop);

    dom.addEventListener("pointermove", (e) => {
      if (!this.dragging && !this.locked) return;
      this.movedWhileDown += Math.abs(e.movementX) + Math.abs(e.movementY);
      this.look(e.movementX, e.movementY);
    });

    document.addEventListener("pointerlockchange", () => {
      this.locked = document.pointerLockElement === dom;
    });

    dom.addEventListener(
      "wheel",
      (e) => {
        this.distance = clamp(this.distance + e.deltaY * 0.01, 3, 22);
      },
      { passive: true },
    );
  }

  private look(dx: number, dy: number) {
    this.yaw -= dx * this.sensitivity;
    const sign = this.invertY ? -1 : 1;
    this.pitch = clamp(this.pitch + sign * dy * this.sensitivity * 0.6, PITCH_MIN, PITCH_MAX);
  }

  requestLock() {
    // Chrome rejects the request if it is not inside a user gesture, and throws
    // if the element is already locked — neither is worth failing a frame over.
    const r = this.dom.requestPointerLock?.() as unknown;
    if (r instanceof Promise) r.catch(() => {});
  }

  /** True while the pointer is captured, for the HUD hint. */
  get pointerLocked() {
    return this.locked;
  }

  setRenderDistance(far: number) {
    this.camera.far = far + 25;
    this.camera.updateProjectionMatrix();
  }

  resize(w: number, h: number) {
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();
  }

  update(dt: number, follow: Object3D, collider?: Mesh, keyboardYaw = 0) {
    this.yaw += keyboardYaw * dt * 2;

    this.desiredTarget.copy(follow.position);
    this.desiredTarget.y += this.eyeHeight;

    const rightX = Math.cos(this.yaw);
    const rightZ = -Math.sin(this.yaw);
    if (this.shoulderOffset !== 0) {
      this.desiredTarget.x += rightX * this.shoulderOffset;
      this.desiredTarget.z += rightZ * this.shoulderOffset;
    }

    const horiz = Math.cos(this.pitch) * this.distance;
    this.desired.set(
      this.desiredTarget.x + Math.sin(this.yaw) * horiz,
      this.desiredTarget.y + Math.sin(this.pitch) * this.distance,
      this.desiredTarget.z + Math.cos(this.yaw) * horiz,
    );

    // Pull in smoothly only when solid architecture blocks the view.
    let targetDist = this.distance;
    if (collider) {
      this.rayDir.copy(this.desired).sub(this.desiredTarget);
      const len = this.rayDir.length();
      if (len > 1e-4) {
        this.rayDir.divideScalar(len);
        this.ray.set(this.desiredTarget, this.rayDir);
        this.ray.far = len;
        const hit = this.ray.intersectObject(collider, false)[0];
        if (hit && hit.distance > MIN_PULL_IN) {
          targetDist = Math.max(MIN_PULL_IN, hit.distance - 0.35);
        }
      }
    }
    if (!this.hasInitialized) {
      this.smoothedDist = targetDist;
    } else {
      // Pull in rapidly when blocked, ease back out smoothly when clear.
      const rate = targetDist < this.smoothedDist ? 24 : 10;
      this.smoothedDist += (targetDist - this.smoothedDist) * (1 - Math.exp(-rate * dt));
    }
    const sHoriz = Math.cos(this.pitch) * this.smoothedDist;
    this.desired.set(
      this.desiredTarget.x + Math.sin(this.yaw) * sHoriz,
      this.desiredTarget.y + Math.sin(this.pitch) * this.smoothedDist,
      this.desiredTarget.z + Math.cos(this.yaw) * sHoriz,
    );

    if (!this.hasInitialized) {
      this.hasInitialized = true;
      this.target.copy(this.desiredTarget);
      this.camera.position.copy(this.desired);
    } else {
      const k = 1 - Math.exp(-14 * dt);
      this.target.lerp(this.desiredTarget, k);
      this.camera.position.lerp(this.desired, k);
    }
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(this.target);
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
