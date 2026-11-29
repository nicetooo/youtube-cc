// Manual probe against REAL YouTube (needs network; not part of pnpm test:ext).
//   node agent-test/real-yt.mjs [videoId1] [videoId2]
import { chromium } from "playwright";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const EXT = resolve(process.env.EXT_DIR || ".output/chrome-mv3");
const [v1 = "arj7oStGLkU", v2 = "8jPQjjsBbIc"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "ccplus-real-")), {
  channel: "chromium", headless: !process.env.HEADED, viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
});
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
await sleep(1500);
await sw.evaluate(async () => {
  const { settings } = await chrome.storage.local.get("settings");
  await chrome.storage.local.set({ settings: { ...settings, caption: true }, isExpand: true });
});
const page = await ctx.newPage();
const tt = [];
const t0 = Date.now();
page.on("request", (r) => {
  if (!r.url().includes("/api/timedtext")) return;
  const u = new URL(r.url());
  tt.push(`\n     +${((Date.now() - t0) / 1000).toFixed(1)}s REQ ${u.searchParams.get("v")}:${u.searchParams.get("lang")} fmt=${u.searchParams.get("fmt")}`);
});
page.on("framenavigated", (f) => { if (f === page.mainFrame()) tt.push(`\n     +${((Date.now() - t0) / 1000).toFixed(1)}s NAV ${new URL(f.url()).search}`); });
page.on("response", async (r) => {
  if (!r.url().includes("/api/timedtext")) return;
  const u = new URL(r.url());
  let len = -1;
  try { len = (await r.body()).length; } catch {}
  tt.push(`\n     +${((Date.now() - t0) / 1000).toFixed(1)}s ${u.searchParams.get("v")}:${u.searchParams.get("lang")}${u.searchParams.get("tlang") ? ">" + u.searchParams.get("tlang") : ""} ${r.status()} ${len}b pot=${u.searchParams.has("pot")} fmt=${u.searchParams.get("fmt")}`);
});
page.on("console", (m) => { const t = m.text(); if (t.includes("[CaptionList]")) console.log("   log:", t.slice(0, 160)); });
const state = () => page.evaluate(() => {
  const rows = [...document.querySelectorAll("#caption-list .caption-line")];
  return { url: location.search, rows: rows.length, first: rows.slice(0, 2).map((r) => r.innerText.replace(/\s+/g, " ").slice(0, 70)), title: document.title.slice(0, 30), panel: (document.querySelector("#caption-list")?.innerText || "").replace(/\s+/g, " ").slice(0, 80) };
});
const settle = async (label) => { for (let i = 0; i < 12; i++) { await sleep(1000); } console.log(label, JSON.stringify(await state()), "timedtext:", tt.splice(0).join(" ")); };

await page.goto(`https://www.youtube.com/watch?v=${v1}`, { waitUntil: "domcontentloaded" });
await settle("A  ");
// SPA navigation the way a click on a related video does it
const nav = (v) => page.evaluate((v) => { const a = document.createElement("a"); a.href = `/watch?v=${v}`; a.className = "yt-simple-endpoint"; document.querySelector("ytd-app").appendChild(a); const e = document.querySelector("ytd-compact-video-renderer a, yt-lockup-view-model a, a#thumbnail[href*='watch']"); (e || a).click(); return e ? e.href : "fallback"; }, v);
console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s click ->`, await nav(v2));
await settle("B  ");
console.log(`+${((Date.now() - t0) / 1000).toFixed(1)}s click ->`, await nav(v1));
await settle("C  ");
await page.goBack();
await settle("back");
await page.screenshot({ path: join(process.env.OUT_DIR || ".agent-test", "shot-real-yt.png") });
await ctx.close();
