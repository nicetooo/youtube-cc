<script lang="ts">
  import type { BackgroundChannel } from "@/shared/utils/bg-channel";
  import { onMount, onDestroy } from "svelte";
  import { waitFor } from "@/shared/utils/wait";

  let {
    isSideComment,
    port,
  }: {
    isSideComment: boolean;
    port: BackgroundChannel;
  } = $props();

  let captionListHeight = $state(0);
  let hasChat = $state(false);
  let isWatchPage = $state(false); // 追踪是否在视频观看页面
  let disconnect: (() => void) | null = null;
  let portMessageHandler: ((message: any) => void) | null = null;
  let prevIsSideComment: boolean | null = null;
  // Where YouTube had the comments before we moved them. Null = the page is
  // untouched, so there is nothing to put back.
  let commentsHome: { parent: Element; next: Node | null } | null = null;

  function observeMutations(node: HTMLDivElement) {
    const observer = new MutationObserver(() => {
      captionListHeight = node.clientHeight;
    });

    observer.observe(node, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      observer.disconnect();
    };
  }

  const setUp = async () => {
    if (!isSideComment) {
      isWatchPage = false;
      return;
    }

    if (location.pathname !== "/watch") {
      isWatchPage = false;
      return;
    }

    isWatchPage = true;

    await waitFor(() => document.querySelector(".html5-main-video"));
    await waitFor(() => document.querySelector("ytd-watch-flexy"));
    await waitFor(() => document.querySelector("ytd-comments"));
    await waitFor(() => document.querySelector("#secondary-inner"));
    const content = await Promise.race([
      waitFor(() => document.querySelector("#comments #sections")),
      waitFor(() => document.querySelector("#chat #chatframe")),
    ]);
    if (content.id === "chatframe") {
      hasChat = true;
      recover();
      return;
    }
    hasChat = false;

    const captionList = await waitFor<HTMLDivElement>(
      () => document.querySelector("#caption-list") as HTMLDivElement
    );
    disconnect = observeMutations(captionList);

    const ytdComments = await waitFor<HTMLDivElement>(
      () => document.querySelector("#comments") as HTMLDivElement
    );
    ytdComments.style.width = "100%";

    const sideVideoList = await waitFor<HTMLDivElement>(
      () => document.querySelector("#secondary-inner") as HTMLDivElement
    );
    const belowVideo = await waitFor<HTMLDivElement>(
      () => document.querySelector("#above-the-fold") as HTMLDivElement
    );
    const secondaryColumn = await waitFor<HTMLDivElement>(
      () =>
        document.querySelector("ytd-watch-flexy #secondary") as HTMLDivElement
    );

    const sideComment = await waitFor<HTMLDivElement>(
      () => document.querySelector("#side-comment") as HTMLDivElement
    );

    // Prevent loop: only move if not already there
    if (ytdComments.parentElement !== sideComment) {
      if (ytdComments.parentElement) {
        commentsHome = {
          parent: ytdComments.parentElement,
          next: ytdComments.nextSibling,
        };
      }
      sideComment.prepend(ytdComments);
    }
    if (secondaryColumn && !secondaryColumn.contains(sideComment)) {
      secondaryColumn.append(sideComment);
    }
    if (belowVideo.parentElement !== sideVideoList) {
      // Logic for moving sideVideoList seems to be placing it into belowVideo
      // creating the swapping effect.
      // Confirm where sideVideoList is currently:
      // standard layout: #secondary-inner is inside #secondary
      // our layout: #secondary-inner is inside #above-the-fold
      if (sideVideoList.parentElement !== belowVideo) {
        belowVideo.appendChild(sideVideoList);
      }
    }
  };

  const recover = async () => {
    isWatchPage = false;
    // recovery also needs to be careful not to run on non-watch pages if SPA navigation happened
    if (location.pathname !== "/watch") {
      return;
    }
    disconnect?.();
    // Never set up on this page: leave YouTube's layout alone.
    if (!commentsHome) {
      return;
    }
    const home = commentsHome;
    commentsHome = null;
    const ytdComments = await waitFor<HTMLDivElement>(
      () => document.querySelector("#comments") as HTMLDivElement
    );
    ytdComments.style.width = "unset";

    const sideVideoList = await waitFor<HTMLDivElement>(
      () => document.querySelector("#secondary-inner") as HTMLDivElement
    );
    const belowVideo = await waitFor<HTMLDivElement>(
      () => document.querySelector("#above-the-fold") as HTMLDivElement
    );
    const secondaryColumn = await waitFor<HTMLDivElement>(
      () =>
        document.querySelector("ytd-watch-flexy #secondary") as HTMLDivElement
    );

    // Comments go back where YouTube had them; if that place is gone (page
    // rebuilt), fall back to below the video.
    if (home.parent.isConnected) {
      const before = home.next?.parentNode === home.parent ? home.next : null;
      home.parent.insertBefore(ytdComments, before);
    } else if (ytdComments.parentElement !== belowVideo && belowVideo) {
      belowVideo.appendChild(ytdComments);
    }

    if (sideVideoList.parentElement !== secondaryColumn && secondaryColumn) {
      secondaryColumn.appendChild(sideVideoList);
    }
  };

  $effect(() => {
    // 只有值真正变化时才执行
    if (prevIsSideComment === isSideComment) {
      return;
    }
    prevIsSideComment = isSideComment;

    if (isSideComment) {
      setUp();
    } else {
      recover();
    }
  });

  $inspect({ isSideComment });

  onMount(() => {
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

  onDestroy(() => {
    // 清理 port 监听器
    if (portMessageHandler) {
      port.onMessage.removeListener(portMessageHandler);
      portMessageHandler = null;
    }
    disconnect?.();
  });
</script>

<div
  id="side-comment"
  class="overflow-auto"
  style={`
    color: var(--yt-spec-text-primary);
    height: calc(100vh - 118px - ${captionListHeight}px);
    width: calc(100% - 24px);
    border-radius: 12px;
    padding:12px;
    margin-bottom:12px;
    display: ${isSideComment && !hasChat && isWatchPage ? "flex" : "none"};
    border: 1px solid var(--yt-spec-10-percent-layer);
    background: ${window.getComputedStyle(document.documentElement).backgroundColor};
    `}
></div>
