import "~/assets/tailwind.css";
import { mount, unmount } from "svelte";
import ContentMain from "@/shared/components/ContentMain.svelte";
import { waitFor } from "@/shared/utils/wait";
import type { ContentScriptContext } from "wxt/client";

export default defineContentScript({
  matches: ["*://www.youtube.com/*", "*://youtube.com/*"],
  runAt: "document_end",
  registration: "manifest",

  main(ctx: ContentScriptContext) {
    const ui = createIntegratedUi(ctx, {
      position: "inline",
      anchor: "body",

      onMount: (container: HTMLElement) => {
        // Initial attach: #secondary may not exist yet on first load (SPA
        // bootstraps async), so fall back to waitFor.
        const initialAttach = async () => {
          const sec = await waitFor<HTMLDivElement>(
            () =>
              document.querySelector(
                "ytd-watch-flexy #secondary"
              ) as HTMLDivElement,
            0
          );
          if (sec && !sec.contains(container)) {
            sec.prepend(container);
          }
        };
        initialAttach();

        // Watch for #secondary re-creation on SPA navigation. YouTube mutates
        // body+subtree every frame, so coalesce checks via RAF; the callback
        // bails synchronously when the container is still attached (the
        // common case).
        let pendingRaf: number | null = null;
        const scheduleAttach = () => {
          if (pendingRaf !== null) return;
          pendingRaf = requestAnimationFrame(() => {
            pendingRaf = null;
            const sec = document.querySelector(
              "ytd-watch-flexy #secondary"
            ) as HTMLDivElement | null;
            if (!sec) return;
            if (sec.contains(container)) return;
            sec.prepend(container);
          });
        };

        const observer = new MutationObserver(() => {
          scheduleAttach();
        });

        observer.observe(document.body, {
          childList: true,
          subtree: true,
        });

        (observer as any).__ccplusCancelPending = () => {
          if (pendingRaf !== null) {
            cancelAnimationFrame(pendingRaf);
            pendingRaf = null;
          }
        };

        // Create the Svelte app inside the UI container
        const app = mount(ContentMain, {
          target: container,
        });

        return { app, observer };
      },
      onRemove: (mounted: { app: any; observer: MutationObserver }) => {
        mounted.observer.disconnect();
        const cancelPending = (mounted.observer as any).__ccplusCancelPending;
        if (typeof cancelPending === "function") cancelPending();
        // Destroy the app when the UI is removed
        unmount(mounted.app);
      },
    });

    // Call mount to add the UI to the DOM
    ui.mount();
  },
});
