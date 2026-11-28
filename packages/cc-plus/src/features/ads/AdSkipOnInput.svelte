<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import {
    getAdSelectors,
    SELECTORS_STORAGE_KEY,
    type AdSelectors,
  } from "./ad-selectors";

  /**
   * While the skip-ad button is showing, treat any user input as "skip".
   *
   * Listeners sit on window/document in the capture phase and only look for
   * the button when an event actually fires, so there is no polling and no
   * MutationObserver — nothing runs while the page is idle.
   *
   * Inputs covered:
   *  - keyboard (keydown)
   *  - pointer (mouse / touch / pen): press, movement, and wheel
   *  - media events on the <video>: hardware / Bluetooth play-pause keys end
   *    up as pause/play on the element; in-page volume changes as volumechange
   *
   * Not coverable from a web page: OS-level volume keys (e.g. a Bluetooth
   * speaker's volume buttons) — they never reach the page.
   */
  let {
    isSkipOnInputOn,
  }: {
    isSkipOnInputOn: boolean;
  } = $props();

  const PLAYER_SELECTOR = "#movie_player";
  const VIDEO_SELECTOR = "video.html5-main-video";
  /** Ignore further inputs for this long after a skip was triggered. */
  const COOLDOWN_MS = 500;
  /** If the ad is still there this long after .click(), seek to its end. */
  const FALLBACK_DELAY_MS = 250;
  /** Swallow the rest of a pointer gesture (mouseup/click) for this long. */
  const GESTURE_SWALLOW_MS = 700;
  /**
   * A key or in-player press this soon after a skip was still aimed at the ad
   * (e.g. the mouse movement before a click already skipped it): keep it away
   * from the video that follows.
   */
  const POST_SKIP_SWALLOW_MS = 700;
  /** Look for the button at most this often while the pointer is moving. */
  const MOVE_CHECK_INTERVAL_MS = 100;

  // pause/play: what a hardware or Bluetooth play-pause key ends up as.
  // Seeking and rate changes are left out: during an ad they come from the
  // player itself, not from the user.
  const MEDIA_EVENTS = ["pause", "play", "volumechange"];
  const GESTURE_TAIL_EVENTS = [
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "touchend",
  ];

  let selectors = $state<AdSelectors | null>(null);
  let storageChangeHandler:
    | ((
        changes: { [key: string]: chrome.storage.StorageChange },
        area: string
      ) => void)
    | null = null;

  let lastSkipAt = 0;
  /** Media events caused by our own skip (seek → pause/ended) are not input. */
  let ignoreMediaUntil = 0;
  let swallowGestureUntil = 0;
  let lastMoveCheckAt = 0;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  function isVisible(el: HTMLElement): boolean {
    if (!el.isConnected) return false;
    if (typeof el.checkVisibility === "function") {
      return el.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      });
    }
    return el.getClientRects().length > 0;
  }

  /** The skip button, only if it is on screen right now. */
  function getVisibleSkipButton(): HTMLElement | null {
    if (!selectors) return null;
    const buttons = document.querySelectorAll<HTMLElement>(
      selectors.AD_SKIP_SELECTORS.SKIP_BUTTON
    );
    for (const button of buttons) {
      if (isVisible(button)) return button;
    }
    return null;
  }

  function isEditable(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  /**
   * Click the skip button. YouTube may ignore synthetic (isTrusted=false)
   * clicks, so if the button is still showing shortly after, fall back to
   * seeking the ad to its end — safe because a visible skip button means the
   * ad is skippable.
   */
  function skip(button: HTMLElement) {
    lastSkipAt = performance.now();
    ignoreMediaUntil = lastSkipAt + 1500;
    button.click();

    if (fallbackTimer) clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!isSkipOnInputOn || !getVisibleSkipButton()) return;
      const video = document.querySelector<HTMLVideoElement>(VIDEO_SELECTOR);
      if (video && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = video.duration;
      }
    }, FALLBACK_DELAY_MS);
  }

  function justSkipped(): boolean {
    return (
      lastSkipAt > 0 && performance.now() - lastSkipAt < POST_SKIP_SWALLOW_MS
    );
  }

  /** Returns the button that was skipped, or null if nothing happened. */
  function trySkip(): HTMLElement | null {
    if (performance.now() - lastSkipAt < COOLDOWN_MS) return null;
    const button = getVisibleSkipButton();
    if (!button) return null;
    skip(button);
    return button;
  }

  function onKeyDown(e: KeyboardEvent) {
    if (!e.isTrusted) return;
    // A focused skip button handles Enter/Space natively (a real click).
    const visible = getVisibleSkipButton();
    if (!visible && !justSkipped()) return;
    if (
      visible &&
      e.target instanceof Node &&
      visible.contains(e.target) &&
      (e.key === "Enter" || e.key === " ")
    ) {
      return;
    }
    trySkip();
    // Keep plain keys away from YouTube's shortcuts (space = pause, m = mute…)
    // for as long as the button shows (including key repeat during the
    // cooldown), so the video that follows the ad is not affected.
    if (!e.ctrlKey && !e.metaKey && !e.altKey && !isEditable(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (!e.isTrusted) return;
    const visible = getVisibleSkipButton();
    const target = e.target instanceof Node ? e.target : null;
    // Pressing the skip button itself: leave it entirely to YouTube.
    if (visible && target && visible.contains(target)) return;
    if (!trySkip() && !justSkipped()) return;
    // A press inside the player would also toggle play/pause once the click
    // completes — on the real video by then. Swallow this one gesture.
    const player = document.querySelector(PLAYER_SELECTOR);
    if (target && player?.contains(target)) {
      swallowGestureUntil = performance.now() + GESTURE_SWALLOW_MS;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function onGestureTail(e: Event) {
    if (!e.isTrusted) return;
    if (performance.now() > swallowGestureUntil) return;
    const player = document.querySelector(PLAYER_SELECTOR);
    if (e.target instanceof Node && player?.contains(e.target)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    if (e.type === "click") swallowGestureUntil = 0;
  }

  function onPointerMove(e: PointerEvent) {
    if (!e.isTrusted) return;
    const now = performance.now();
    if (now - lastMoveCheckAt < MOVE_CHECK_INTERVAL_MS) return;
    lastMoveCheckAt = now;
    trySkip();
  }

  function onWheel(e: WheelEvent) {
    if (!e.isTrusted) return;
    trySkip();
  }

  function onMediaEvent(e: Event) {
    if (!(e.target instanceof HTMLVideoElement)) return;
    if (performance.now() < ignoreMediaUntil) return;
    trySkip();
  }

  function attach() {
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("pointermove", onPointerMove, {
      capture: true,
      passive: true,
    });
    for (const type of GESTURE_TAIL_EVENTS) {
      window.addEventListener(type, onGestureTail, true);
    }
    // Media events don't bubble, but they are visible in the capture phase.
    for (const type of MEDIA_EVENTS) {
      document.addEventListener(type, onMediaEvent, true);
    }
  }

  function detach() {
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("wheel", onWheel, { capture: true });
    window.removeEventListener("pointermove", onPointerMove, { capture: true });
    for (const type of GESTURE_TAIL_EVENTS) {
      window.removeEventListener(type, onGestureTail, true);
    }
    for (const type of MEDIA_EVENTS) {
      document.removeEventListener(type, onMediaEvent, true);
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    swallowGestureUntil = 0;
  }

  // Single owner of the listeners: the cleanup runs before every re-run and
  // on destroy, so they can't be attached twice or leak.
  $effect(() => {
    if (!isSkipOnInputOn) return;
    attach();
    return () => detach();
  });

  onMount(async () => {
    storageChangeHandler = (changes, area) => {
      if (area === "local" && changes[SELECTORS_STORAGE_KEY]) {
        selectors = changes[SELECTORS_STORAGE_KEY].newValue;
      }
    };
    chrome.storage.onChanged.addListener(storageChangeHandler);
    selectors = await getAdSelectors();
  });

  onDestroy(() => {
    if (storageChangeHandler) {
      chrome.storage.onChanged.removeListener(storageChangeHandler);
      storageChangeHandler = null;
    }
  });
</script>

<div id="ad-skip-on-input"></div>
