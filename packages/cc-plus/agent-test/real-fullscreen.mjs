// Manual probe against REAL YouTube: does the video fit the screen in fullscreen?
//   node agent-test/real-fullscreen.mjs [videoId]
// Not part of pnpm test:ext (needs network).
import { chromium } from "playwright";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const EXT = resolve(process.env.EXT_DIR || ".output/chrome-mv3");
const OUT = process.env.OUT_DIR || ".agent-test";
mkdirSync(OUT, { recursive: true });
const [vid = "arj7oStGLkU"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CASES = (process.env.CASES || "off,caption,side,both").split(",");
const SETTINGS = {
  off: { caption: false, sideComment: false },
  caption: { caption: true, sideComment: false },
  side: { caption: false, sideComment: true },
  both: { caption: true, sideComment: true },
  wide: { caption: false, sideComment: false, wideScreen: true },
  "wide+caption": { caption: true, sideComment: false, wideScreen: true },
  "wide+side": { caption: false, sideComment: true, wideScreen: true },
};

const measure = (page) => page.evaluate(() => {
  const r = (sel) => { const el = document.querySelector(sel); if (!el) return null; const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; };
  const v = document.querySelector("video.html5-main-video");
  const flexy = document.querySelector("ytd-watch-flexy");
  return {
    intrinsic: [v?.videoWidth, v?.videoHeight], objectFit: v && getComputedStyle(v).objectFit,
    fs: !!document.fullscreenElement, fsEl: document.fullscreenElement?.tagName + "#" + document.fullscreenElement?.id,
    win: [innerWidth, innerHeight], docClient: [document.documentElement.clientWidth, document.documentElement.clientHeight],
    scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight, Math.round(scrollY)],
    video: r("video.html5-main-video"), videoInline: v?.getAttribute("style"),
    chromeBottom: r(".ytp-chrome-bottom"), container: r(".html5-video-container"), player: r("#movie_player"),
    bleed: r("#player-full-bleed-container"), fullBleed: r("#full-bleed-container"), playerContainer: r("#player-container"),
    flexy: r("ytd-watch-flexy"), flexyAttrs: flexy ? [...flexy.attributes].map((a) => a.name).filter((n) => /full|theater|two|scroll|grid|default/.test(n)).join(",") : null,
    secondary: r("ytd-watch-flexy #secondary"), ccplus: r("#cc-plus-container"), sideComment: r("#side-comment"), captionList: r("#caption-list"),
    commentsParent: document.querySelector("#comments")?.parentElement?.id, secInnerParent: document.querySelector("#secondary-inner")?.parentElement?.id,
    htmlOverflow: getComputedStyle(document.documentElement).overflowY, bodyOverflow: getComputedStyle(document.body).overflowY,
  };
});

for (const name of CASES) {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "ccplus-fs-")), {
    channel: "chromium", headless: !process.env.HEADED, viewport: process.env.HEADED ? null : { width: 1400, height: 900 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  await sleep(1200);
  await sw.evaluate(async (patch) => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, removeAds: false, ...patch }, isExpand: true });
  }, SETTINGS[name]);
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${vid}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("video.html5-main-video", { timeout: 30000 });
  await sleep(Number(process.env.SETTLE_MS || 9000));
  // Freeze on one frame so the picture before/after can be compared by eye.
  await page.evaluate(async () => { const v = document.querySelector("video.html5-main-video"); v.pause(); v.currentTime = 42; await new Promise((r) => v.addEventListener("seeked", r, { once: true })); });
  await sleep(1500);
  const before = await measure(page);
  await page.screenshot({ path: join(OUT, `shot-fs-${name}-before.png`) });
  await page.locator(".ytp-fullscreen-button").click({ force: true });
  // Headless fullscreen keeps the window size; a real one grows to the screen.
  if (process.env.GROW) { const [w, h] = process.env.GROW.split("x").map(Number); await page.setViewportSize({ width: w, height: h }); }
  await sleep(2500);
  const after = await measure(page);
  await page.screenshot({ path: join(OUT, `shot-fs-${name}.png`) });
  const fits = after.video && after.video[0] >= -1 && after.video[1] >= -1 && after.video[0] + after.video[2] <= after.win[0] + 1 && after.video[1] + after.video[3] <= after.win[1] + 1;
  console.log(`\n=== ${name}  fits=${fits}`);
  const brief = (m) => JSON.stringify({ intrinsic: m.intrinsic, win: m.win, video: m.video, videoInline: m.videoInline, chromeBottom: m.chromeBottom, player: m.player, scroll: m.scroll, bodyOverflow: m.bodyOverflow, ccplus: m.ccplus, sideComment: m.sideComment });
  console.log("before", brief(before));
  console.log("after ", brief(after));
  // Back out of fullscreen: the page layout must return to what it was.
  await page.keyboard.press("Escape");
  await sleep(2500);
  const exited = await measure(page);
  if (exited.fs) { await page.evaluate(() => document.exitFullscreen()); await sleep(2500); }
  const back = await measure(page);
  console.log("exit  ", brief(back), "sameAsBefore=" + (JSON.stringify(back.video) === JSON.stringify(before.video)));
  await page.screenshot({ path: join(OUT, `shot-fs-${name}-exit.png`) });
  if (process.env.SCROLL) { await page.mouse.wheel(0, 400); await sleep(1500); console.log("scrolled", JSON.stringify(await measure(page))); await page.screenshot({ path: join(OUT, `shot-fs-${name}-scrolled.png`) }); }
  await ctx.close();
}
