<script lang="ts">
  import type { BackgroundChannel } from "@/shared/utils/bg-channel";
  import { onMount, onDestroy } from "svelte";
  import { observeNodeAdd } from "@/shared/utils/observe";
  import { getAdSelectors, SELECTORS_STORAGE_KEY } from "./ad-selectors";

  let {
    isAdRemoveOn,
  }: {
    isAdRemoveOn: boolean;
    port: BackgroundChannel;
  } = $props();

  let selectors = $state<any>(null);
  let storageChangeHandler:
    | ((
        changes: { [key: string]: chrome.storage.StorageChange },
        area: string
      ) => void)
    | null = null;

  const removeElements = (selectorsList: string[]) => {
    if (!selectorsList) return;
    selectorsList.forEach((selector) => {
      const elements = document.querySelectorAll(selector);
      elements.forEach((el) => el.remove());
    });
  };

  const setUp = () =>
    observeNodeAdd(() => {
      if (!selectors) return;
      const path = location.pathname;

      const removalSelectors = selectors.AD_REMOVAL_SELECTORS;
      if (path === "/") {
        removeElements(removalSelectors.HOME);
      } else if (path === "/watch") {
        removeElements(removalSelectors.WATCH);
      } else if (path === "/results") {
        removeElements(removalSelectors.RESULTS);
      }

      // Always check for global ad elements
      removeElements(removalSelectors.GLOBAL);
    });

  // Single source of truth for the observer lifecycle. Fires whenever
  // `isAdRemoveOn` or `selectors` changes; Svelte 5 auto-runs the returned
  // cleanup before re-running, so the previous observer is always disconnected
  // before a new one is created.
  $effect(() => {
    if (!isAdRemoveOn || !selectors) return;
    const cleanup = setUp();
    return () => cleanup();
  });

  onMount(async () => {
    storageChangeHandler = (changes, area) => {
      if (area === "local" && changes[SELECTORS_STORAGE_KEY]) {
        selectors = changes[SELECTORS_STORAGE_KEY].newValue;
      }
    };
    chrome.storage.onChanged.addListener(storageChangeHandler);

    // Assigning selectors here will trigger the $effect above, which sets up
    // the observer. Don't call setUp() directly — that double-creates.
    selectors = await getAdSelectors();
  });

  onDestroy(() => {
    if (storageChangeHandler) {
      chrome.storage.onChanged.removeListener(storageChangeHandler);
      storageChangeHandler = null;
    }
    // Observer cleanup is handled by $effect's return value.
  });
</script>

<div id="ads-remove"></div>
