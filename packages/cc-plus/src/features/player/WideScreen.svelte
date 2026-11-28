<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { waitFor } from "@/shared/utils/wait";

  let {
    isWideScreenOn,
    port,
  }: {
    isWideScreenOn: boolean;
    port: chrome.runtime.Port;
  } = $props();
  let video: HTMLVideoElement | undefined = $state();

  let columns: HTMLDivElement | undefined = $state();
  let videoContainer: HTMLDivElement | undefined = $state();
  let chromeBottom: HTMLDivElement | undefined = $state();

  // 用于清理的引用
  let resizeObserver: ResizeObserver | null = null;
  let timeUpdateHandler: (() => void) | null = null;
  let portMessageHandler: ((message: any) => void) | null = null;

  // Inline values we overwrote, so turning the feature off puts back exactly
  // those properties (spreading a CSSStyleDeclaration copies nothing useful).
  let saved: { el: HTMLElement; prop: string; value: string }[] = [];

  function setStyle(el: HTMLElement, prop: string, value: string) {
    if (!saved.some((s) => s.el === el && s.prop === prop)) {
      saved.push({ el, prop, value: el.style.getPropertyValue(prop) });
    }
    if (el.style.getPropertyValue(prop) !== value) {
      el.style.setProperty(prop, value);
    }
  }

  function applyVideoSize() {
    if (!video || !chromeBottom || !videoContainer || !isWideScreenOn) {
      return;
    }
    setStyle(video, "width", "fit-content");
    setStyle(video, "height", "100%");
    setStyle(chromeBottom, "width", videoContainer.clientWidth - 24 + "px");
  }

  async function initSize() {
    if (!video || !columns || !videoContainer || !chromeBottom) {
      return;
    }
    setStyle(columns, "max-width", "100%");
    setStyle(videoContainer, "width", "100%");
    setStyle(videoContainer, "height", "100%");
    applyVideoSize();
  }

  async function watchVideoSize() {
    if (!videoContainer || !video) {
      return;
    }

    // 清理旧的 observer 和 listener
    if (resizeObserver) {
      resizeObserver.disconnect();
    }
    if (timeUpdateHandler && video) {
      video.removeEventListener("timeupdate", timeUpdateHandler);
    }

    resizeObserver = new ResizeObserver(applyVideoSize);

    timeUpdateHandler = () => {
      if (!video || !isWideScreenOn) {
        return;
      }
      setStyle(video, "width", "fit-content");
      setStyle(video, "height", "100%");
    };

    video.addEventListener("timeupdate", timeUpdateHandler);
    resizeObserver.observe(videoContainer);
  }

  async function setUp() {
    /**
     * only work on video detail page
     */
    if (location.pathname !== "/watch" || !isWideScreenOn) {
      return;
    }

    video = await waitFor<HTMLVideoElement>(
      () =>
        document.getElementsByClassName(
          "html5-main-video"
        )[0] as HTMLVideoElement,
      0
    );
    videoContainer = await waitFor<HTMLDivElement>(
      () => document.querySelector(".html5-video-container") as HTMLDivElement
    );
    columns = await waitFor<HTMLDivElement>(
      () => document.getElementById("columns") as HTMLDivElement
    );
    chromeBottom = await waitFor<HTMLDivElement>(
      () => document.querySelector(".ytp-chrome-bottom") as HTMLDivElement
    );

    // The switch may have been turned off while we were waiting.
    if (!isWideScreenOn) {
      return;
    }

    initSize();
    watchVideoSize();
  }

  function recover() {
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (timeUpdateHandler && video) {
      video.removeEventListener("timeupdate", timeUpdateHandler);
      timeUpdateHandler = null;
    }
    for (const { el, prop, value } of saved) {
      if (value) {
        el.style.setProperty(prop, value);
      } else {
        el.style.removeProperty(prop);
      }
    }
    saved = [];
  }

  $effect(() => {
    if (isWideScreenOn) {
      setUp();
    } else {
      recover();
    }
  });

  onDestroy(() => {
    // 清理 port 监听器
    if (portMessageHandler) {
      port.onMessage.removeListener(portMessageHandler);
      portMessageHandler = null;
    }
    // 清理 ResizeObserver
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    // 清理 timeupdate 事件监听器
    if (timeUpdateHandler && video) {
      video.removeEventListener("timeupdate", timeUpdateHandler);
      timeUpdateHandler = null;
    }
  });

  onMount(async () => {
    portMessageHandler = (message) => {
      switch (message.type) {
        case "url_change": {
          setUp();
          break;
        }
        default: {
          break;
        }
      }
    };
    port.onMessage.addListener(portMessageHandler);

    setUp();
  });
</script>
