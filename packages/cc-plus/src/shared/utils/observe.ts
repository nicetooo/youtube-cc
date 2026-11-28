const DEFAULT_THROTTLE_MS = 250;

/**
 * Watch document.body for childList mutations and run `callback` after the
 * next animation frame, but at most once per `throttleMs`.
 *
 * Why throttle: YouTube's player mutates body+subtree every frame (progress
 * bar, time text, etc.), so a per-mutation RAF dispatch ends up running
 * callback at ~60Hz. For ad removal / comment search, ~4Hz is plenty.
 */
export function observeNodeAdd(
  callback: () => void,
  throttleMs: number = DEFAULT_THROTTLE_MS
) {
  let isRunning = true;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let lastRun = 0;

  const fire = () => {
    rafId = null;
    if (!isRunning) return;
    lastRun = performance.now();
    callback();
  };

  const scheduleCheck = () => {
    if (!isRunning) return;
    if (rafId !== null || timerId !== null) return;
    const elapsed = performance.now() - lastRun;
    if (elapsed >= throttleMs) {
      rafId = requestAnimationFrame(fire);
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        if (!isRunning) return;
        rafId = requestAnimationFrame(fire);
      }, throttleMs - elapsed);
    }
  };

  const observer = new MutationObserver((mutationsList) => {
    for (const mutation of mutationsList) {
      if (mutation.type === "childList" && mutation.addedNodes.length) {
        scheduleCheck();
        return;
      }
    }
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  scheduleCheck();

  return () => {
    isRunning = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    observer.disconnect();
  };
}
