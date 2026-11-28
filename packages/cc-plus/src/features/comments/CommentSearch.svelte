<script lang="ts">
  import { onMount } from "svelte";
  import { observeNodeAdd } from "@/shared/utils/observe";
  import { i18n } from "@/shared/i18n/i18n";
  import { debounce } from "lodash-es";
  import { waitFor } from "@/shared/utils/wait";

  let {
    isCommentSearchOn,
    isSideComment,
  }: {
    isCommentSearchOn: boolean;
    isSideComment: boolean;
  } = $props();

  let commentShow: boolean = $state(false);
  let searchValue: string = $state("");

  /** Store original innerHTML for each yt-attributed-string to restore on clear */
  const originalHtmlMap = new WeakMap<HTMLElement, string>();
  /** Tracks which elements currently have <mark> wrappers we injected. Lets us
   *  skip the innerHTML restore when nothing needs clearing — restoring on
   *  every observer tick re-creates DOM nodes (~80/s) and feeds back into
   *  our own observer. */
  const highlightedElements = new WeakSet<HTMLElement>();
  /** Tracks comment threads we've toggled display on, so we can restore them
   *  without touching every thread on every tick. */
  const hiddenThreads = new WeakSet<HTMLElement>();
  /** True if the current pass left any element in a non-original state. */
  let hasActiveFilter = false;
  /** Last value we ran search() with — used to detect empty→empty fast path. */
  let lastAppliedSearchValue = "";

  /**
   * Highlight matching text in a DOM element.
   * Uses TreeWalker to find text nodes and wraps matches in <mark> tags.
   * Preserves the existing DOM structure (links, emoji, etc.).
   */
  function highlightElement(el: HTMLElement, query: string): void {
    // Cache original HTML on first encounter (no DOM write).
    if (!originalHtmlMap.has(el)) {
      originalHtmlMap.set(el, el.innerHTML);
    } else if (highlightedElements.has(el)) {
      // Only restore if we previously injected highlights — otherwise the DOM
      // is already original and reassigning innerHTML would create a phantom
      // mutation cycle.
      el.innerHTML = originalHtmlMap.get(el)!;
      highlightedElements.delete(el);
    }

    if (!query) return;

    const lowerQuery = query.toLowerCase();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let node: Text | null;
    while ((node = walker.nextNode() as Text | null)) {
      textNodes.push(node);
    }

    let didHighlight = false;
    for (const textNode of textNodes) {
      const text = textNode.textContent || "";
      const lowerText = text.toLowerCase();
      if (!lowerText.includes(lowerQuery)) continue;

      // Split and rebuild with <mark> wrappers
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let idx = lowerText.indexOf(lowerQuery, lastIdx);
      while (idx !== -1) {
        if (idx > lastIdx) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx, idx)));
        }
        const mark = document.createElement("mark");
        mark.textContent = text.slice(idx, idx + query.length);
        frag.appendChild(mark);
        lastIdx = idx + query.length;
        idx = lowerText.indexOf(lowerQuery, lastIdx);
      }
      if (lastIdx < text.length) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx)));
      }
      textNode.parentNode?.replaceChild(frag, textNode);
      didHighlight = true;
    }
    if (didHighlight) highlightedElements.add(el);
  }

  function search() {
    // Empty search and nothing was filtered last time: nothing to do.
    // This is the hot path on YouTube — without it, every body+subtree
    // mutation triggers an innerHTML rewrite of every comment, which itself
    // creates more mutations and feeds the observer indefinitely.
    if (!searchValue && !lastAppliedSearchValue && !hasActiveFilter) {
      return;
    }
    lastAppliedSearchValue = searchValue;

    let active = false;
    document
      .querySelectorAll<HTMLDivElement>("ytd-comment-thread-renderer")
      .forEach((c) => {
        const contentString = c
          .querySelector("ytd-comment-view-model")
          ?.querySelector("yt-attributed-string") as HTMLDivElement | null;
        if (!contentString) {
          return;
        }
        if (!searchValue) {
          // Only touch threads we previously hid — avoid writing to display
          // on every tick (also creates mutations).
          if (hiddenThreads.has(c)) {
            c.style.display = "block";
            hiddenThreads.delete(c);
          }
          highlightElement(contentString, "");
          return;
        }
        active = true;
        if (
          contentString.innerText
            .toLowerCase()
            .includes(searchValue.toLowerCase())
        ) {
          if (hiddenThreads.has(c)) {
            c.style.display = "block";
            hiddenThreads.delete(c);
          }
          highlightElement(contentString, searchValue);
        } else {
          if (!hiddenThreads.has(c)) {
            c.style.display = "none";
            hiddenThreads.add(c);
          }
          highlightElement(contentString, "");
        }
      });
    hasActiveFilter = active;
  }

  // Becomes true once the comment-search input has been mounted into the
  // YouTube comments tree. Until then, running observeNodeAdd is pointless
  // (search() would only find comments that aren't there yet anyway, and we'd
  // burn CPU on every YouTube DOM mutation).
  let isSearchMounted = $state(false);

  // Single source of truth for the observer. Effect re-runs whenever its
  // reactive deps change and the returned cleanup runs before re-creation,
  // so we can't double-create or leak.
  $effect(() => {
    if (!isCommentSearchOn || !isSearchMounted) return;
    const cleanup = observeNodeAdd(search);
    return () => cleanup();
  });

  async function setUpSearch() {
    const ytdComments = await waitFor<HTMLDivElement>(
      () =>
        document.querySelector(
          "#comments ytd-item-section-renderer"
        ) as HTMLDivElement
    );
    await waitFor(() =>
      document.querySelector("ytd-comment-thread-renderer yt-attributed-string")
    );
    const search = await waitFor<HTMLDivElement>(
      () => document.querySelector("#comment-search") as HTMLDivElement
    );
    commentShow = true;
    ytdComments.style.position = "relative";
    ytdComments.prepend(search);
    isSearchMounted = true;
  }

  onMount(() => {
    setUpSearch();
  });
</script>

<div
  id="comment-search"
  style={`
    display: ${isCommentSearchOn && commentShow ? "block" : "none"};
    position: sticky;
    top: 0;
    padding-top: ${isSideComment ? "unset" : "10px"};
    background: ${window.getComputedStyle(document.documentElement).backgroundColor};
    z-index: 100;
    border-radius: 99px;
`}
>
  <div
    class="flex"
    style="height: 34px;border-radius: 99px; position: relative;"
  >
    <input
      type="text"
      class="flex-grow"
      style="padding-right: 32px;"
      tabindex={0}
      bind:value={searchValue}
      placeholder={i18n("search_comment")}
      onclick={(e) => e.stopPropagation()}
      onkeypress={(e) => e.stopPropagation()}
      oninput={debounce(search, 1000)}
    />
    {#if searchValue}
      <button
        class="clear-btn"
        aria-label="clear"
        title="clear"
        onclick={() => {
          searchValue = "";
          search();
        }}
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          height="18"
          viewBox="0 0 24 24"
          width="18"
          focusable="false"
          aria-hidden="true"
          style="pointer-events: none; display: inherit; width: 100%; height: 100%;"
          ><path
            fill="currentColor"
            d="m12.71 12 8.15 8.15-.71.71L12 12.71l-8.15 8.15-.71-.71L11.29 12 3.15 3.85l.71-.71L12 11.29l8.15-8.15.71.71L12.71 12z"
          ></path></svg
        >
      </button>
    {/if}
  </div>
</div>

<style>
  input {
    color: var(--yt-spec-text-primary);
    background-color: transparent;
    border: none;
    box-shadow: none;
    outline: none;
    border: 1px solid;
    border-color: var(--yt-spec-10-percent-layer);
    border-radius: 99px;
    padding: 6px;
    padding-left: 12px;
    font-size: 13px;
  }

  .clear-btn {
    position: absolute;
    right: 8px;
    top: 50%;
    transform: translateY(-50%);
    background: none;
    border: none;
    cursor: pointer;
    padding: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--yt-spec-text-secondary);
    opacity: 0.7;
    transition: opacity 0.2s;
  }

  .clear-btn:hover {
    opacity: 1;
  }

  :global(ytd-comment-thread-renderer mark) {
    background-color: rgba(62, 166, 255, 0.3);
    color: inherit;
    border-radius: 2px;
    padding: 0 1px;
  }
</style>
