/**
 * Message channel from the background worker to the content script that
 * survives the worker being stopped.
 *
 * MV3 service workers are stopped when idle and restarted on demand; a plain
 * `chrome.runtime.connect()` port dies with the worker and is never
 * re-established, after which the page stops hearing about navigation and
 * caption requests (and keeps showing the previous video's captions).
 *
 * This channel:
 *  - reconnects whenever the port disconnects (which also wakes the worker);
 *  - detects URL changes in the page itself, so `url_change` does not depend
 *    on the worker at all, and is always delivered before any other message
 *    that belongs to the new URL.
 */
export type ChannelHandler = (message: any) => void;

export interface BackgroundChannel {
  onMessage: {
    addListener(handler: ChannelHandler): void;
    removeListener(handler: ChannelHandler): void;
  };
  close(): void;
}

const RECONNECT_DELAY_MS = 250;
const URL_POLL_MS = 500;

export function createBackgroundChannel(): BackgroundChannel {
  const handlers = new Set<ChannelHandler>();
  let port: chrome.runtime.Port | null = null;
  let closed = false;
  let lastUrl = location.href;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function emit(message: any) {
    for (const handler of [...handlers]) {
      try {
        handler(message);
      } catch (err) {
        console.error("[CC Plus] channel handler failed:", err);
      }
    }
  }

  /** Emit url_change once per actual URL change, whoever notices it first. */
  function checkUrl() {
    if (closed) return;
    const url = location.href;
    if (url === lastUrl) return;
    lastUrl = url;
    emit({ type: "url_change", url });
  }

  function connect() {
    reconnectTimer = null;
    if (closed) return;
    try {
      // Throws once the extension has been reloaded or removed: this content
      // script is orphaned then, and there is nothing to reconnect to.
      if (!chrome.runtime?.id) return;
      port = chrome.runtime.connect();
    } catch {
      port = null;
      return;
    }
    port.onMessage.addListener((message) => {
      checkUrl();
      if (message?.type === "url_change") return; // covered by checkUrl()
      emit(message);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      if (closed || reconnectTimer) return;
      reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
    });
  }

  // YouTube fires this on every SPA navigation; popstate covers back/forward;
  // the poll is the safety net for anything else.
  document.addEventListener("yt-navigate-finish", checkUrl);
  window.addEventListener("popstate", checkUrl);
  const poll = setInterval(checkUrl, URL_POLL_MS);

  connect();

  return {
    onMessage: {
      addListener: (handler) => void handlers.add(handler),
      removeListener: (handler) => void handlers.delete(handler),
    },
    close() {
      closed = true;
      clearInterval(poll);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      document.removeEventListener("yt-navigate-finish", checkUrl);
      window.removeEventListener("popstate", checkUrl);
      handlers.clear();
      try {
        port?.disconnect();
      } catch {
        // already gone
      }
      port = null;
    },
  };
}
