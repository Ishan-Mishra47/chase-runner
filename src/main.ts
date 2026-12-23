import { Game } from "./core/Game";

const app = document.getElementById("app")!;
const hud = document.getElementById("hud")!;
const loading = document.getElementById("loading")!;
const pauseOverlay = document.getElementById("pause-overlay");
const lockBtn = document.getElementById("lock-btn");
const roleBtn = document.getElementById("role-btn");
const distBtn = document.getElementById("dist-btn");

const isChaserRole = new URLSearchParams(location.search).get("role") === "chaser";
if (roleBtn) {
  roleBtn.textContent = isChaserRole ? "Switch to Runner POV" : "Switch to Hunter POV";
  roleBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    (e.currentTarget as HTMLElement)?.blur();
    const url = new URL(location.href);
    if (isChaserRole) {
      url.searchParams.delete("role");
    } else {
      url.searchParams.set("role", "chaser");
    }
    location.href = url.toString();
  });
}

const game = new Game(app, hud);

const updateDistLabel = () => {
  if (distBtn) distBtn.textContent = `View: ${game.renderDistanceLabel}`;
};
updateDistLabel();

distBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  (e.currentTarget as HTMLElement)?.blur();
  game.cycleRenderDistance();
  updateDistLabel();
});

let unlockTime = 0;

document.addEventListener("pointerlockchange", () => {
  const isLocked = document.pointerLockElement === game.canvas;
  pauseOverlay?.classList.toggle("locked", isLocked);
  if (!isLocked) {
    unlockTime = performance.now();
  }
});

lockBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  (e.currentTarget as HTMLElement)?.blur();
  game.requestPointerLock();
});

window.addEventListener("keydown", (e) => {
  if (e.code === "KeyV" && !e.repeat) {
    game.cycleRenderDistance();
    updateDistLabel();
    return;
  }
  if (e.code === "Escape") {
    if (e.repeat) return;
    // If currently locked, browser natively handles release
    if (document.pointerLockElement) return;

    // Debounce to prevent immediate re-lock on the same keypress that released it
    if (performance.now() - unlockTime < 250) return;

    e.preventDefault();
    game.requestPointerLock();
  }
});

game
  .load((label, f) => {
    loading.textContent = `loading ${label} ${Math.round(f * 100)}%`;
  })
  .then(() => {
    updateDistLabel();
    loading.classList.add("done");
    game.start();
    (window as any).__ready = true;
    // Handle for the headless smoke test (scripts/shot.mjs) and the console.
    (window as any).__game = game;
  })
  .catch((err) => {
    console.error(err);
    loading.textContent = `failed: ${err?.message ?? err}`;
    (window as any).__error = String(err?.stack ?? err);
  });
