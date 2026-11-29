#!/usr/bin/env node
/**
 * Driver / probe: load the built extension into Playwright's Chromium, open
 * the seeded mock site under the real youtube.com origin, walk through every
 * suite and write <out>/report.json.
 *
 * Isolation: fresh browser profile per run, every hostname resolves to
 * NOTFOUND, and www.youtube.com requests are answered from <out>/site.
 *
 * Suites (each resets extension storage and opens fresh pages):
 *   A fresh install   B captions   C ads   D layout   E navigation
 *   F live chat       G popup / upgrade
 *
 * env: EXT_DIR, OUT_DIR, HEADED=1, ONLY=A,C (run a subset of suites)
 *
 * Steps fail the run. `findings` are product behaviours worth a look that
 * are not crashes or regressions; they are reported but do not fail it.
 */
import { chromium } from "playwright";
import { readFileSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(process.env.EXT_DIR || join(here, "../.output/chrome-mv3"));
const OUT_DIR = resolve(process.env.OUT_DIR || join(here, "../.agent-test"));
const HEADED = process.env.HEADED === "1";
const ONLY = process.env.ONLY ? process.env.ONLY.split(",").map((s) => s.trim().toUpperCase()) : null;

const seed = JSON.parse(readFileSync(join(OUT_DIR, "seed-manifest.json"), "utf8"));
const ORIGIN = "https://www.youtube.com";
const watchUrl = (v) => `${ORIGIN}/watch?v=${v}`;
const AD_SELECTORS_KEY = "ad_selectors_data";
const DEFAULT_SELECTORS = JSON.parse(readFileSync(join(here, "../src/features/ads/ad-selectors.json"), "utf8"));

const started = Date.now();
const steps = [];
const errors = [];
const findings = [];
const consoleLog = [];
const requests = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = (await fn()) ?? null;
    steps.push({ name, ok: true, ms: Date.now() - t0, detail });
  } catch (e) {
    steps.push({ name, ok: false, ms: Date.now() - t0, detail: String(e?.message || e).split("\n")[0] });
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function finding(text) {
  if (!findings.includes(text)) findings.push(text);
}
/** Poll `fn` until it returns truthy; returns [value, elapsedMs]. */
async function waitFor(fn, timeout, what) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await fn();
    if (last) return [last, Date.now() - t0];
    await sleep(50);
  }
  throw new Error(`timeout ${timeout}ms waiting for ${what} (last=${JSON.stringify(last)})`);
}
/** True if `fn` stays falsy for the whole duration. */
async function staysFalse(fn, duration) {
  const t0 = Date.now();
  while (Date.now() - t0 < duration) {
    if (await fn()) return false;
    await sleep(60);
  }
  return true;
}

let context, sw, extId, manifest;

function watchConsole(page, tag) {
  page.on("console", (m) => {
    const line = `[${tag}] ${m.type()}: ${m.text()}`;
    consoleLog.push(line);
    if (m.type() === "error") errors.push(line);
  });
  page.on("pageerror", (e) => errors.push(`[${tag}] pageerror: ${e.message}`));
}

async function swEval(fn, arg) {
  try {
    return await sw.evaluate(fn, arg);
  } catch {
    // MV3 service workers can be restarted; pick up the new instance once.
    sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 10000 }));
    return await sw.evaluate(fn, arg);
  }
}
const resetStorage = (data) =>
  swEval(async (d) => {
    await chrome.storage.local.clear();
    if (d) await chrome.storage.local.set(d);
  }, data ?? null);
const getStorage = (key) => swEval(async (k) => (await chrome.storage.local.get(k))[k], key);
const getSettings = () => getStorage("settings");
const patchSettings = (patch) =>
  swEval(async (p) => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, ...p } });
  }, patch);

async function closePages() {
  for (const p of context.pages()) await p.close().catch(() => {});
}
async function openPage(url, tag) {
  const page = await context.newPage();
  watchConsole(page, tag);
  await page.goto(url);
  return page;
}
/** Open a watch page and wait until the extension UI is attached to the sidebar. */
async function openWatch(tag, v = seed.videoId) {
  const page = await openPage(watchUrl(v), tag);
  await waitFor(() => page.evaluate(() => !!document.querySelector("ytd-watch-flexy #secondary #cc-plus-container")), 10000, "#cc-plus-container inside #secondary");
  await sleep(300); // async selector / storage loads inside the components
  return page;
}
const lineCount = (page) => page.locator("#caption-list .caption-line").count();
const waitLines = (page, n, timeout = 15000) => waitFor(async () => (await lineCount(page)) === n, timeout, `${n} caption lines`);
const ttRequests = (pred) => requests.filter((r) => r.startsWith("/api/timedtext") && pred(new URLSearchParams(r.split("?")[1]))).length;
const mock = (page, expr) => page.evaluate(`(() => { const m = window.__mock; const v = document.querySelector("video.html5-main-video"); return (${expr}); })()`);

async function installRoutes() {
  const site = (f) => join(OUT_DIR, "site", f);
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.protocol === "chrome-extension:") return route.fallback();
    requests.push(url.pathname + url.search);
    if (url.hostname !== "www.youtube.com") return route.abort();
    const html = (f) => route.fulfill({ contentType: "text/html", body: readFileSync(site(f)) });
    if (url.pathname === "/watch") return html(url.searchParams.get("v") === seed.liveId ? "watch-live.html" : "watch.html");
    if (url.pathname === "/") return html("home.html");
    if (url.pathname === "/results") return html("results.html");
    if (url.pathname === "/media.wav") {
      const buf = readFileSync(site("media.wav"));
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers()["range"] || "");
      if (!m) return route.fulfill({ contentType: "audio/wav", headers: { "accept-ranges": "bytes" }, body: buf });
      const s = Number(m[1]);
      const e = m[2] ? Number(m[2]) : buf.length - 1;
      return route.fulfill({ status: 206, contentType: "audio/wav", headers: { "accept-ranges": "bytes", "content-range": `bytes ${s}-${e}/${buf.length}` }, body: buf.subarray(s, e + 1) });
    }
    if (url.pathname === "/api/timedtext") {
      const lang = url.searchParams.get("tlang") || url.searchParams.get("lang");
      const file = site(`captions-${url.searchParams.get("v")}-${lang}.xml`);
      if (!existsSync(file)) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ contentType: "text/xml", body: readFileSync(file) });
    }
    return route.fulfill({ status: 204, body: "" });
  });
}

// ───────────────────────────── A. fresh install ─────────────────────────────
async function suiteFresh() {
  await resetStorage(null);
  const page = await openWatch("A");
  let popup;

  await step("A.fresh-defaults", async () => {
    const [s] = await waitFor(getSettings, 5000, "settings written to storage on first run");
    const expect = { caption: false, skipAd: false, removeAds: true, wideScreen: false, sideComment: false, commentSearch: true, captionFontSize: 14, enlargeSkipButton: false, skipAdOnInput: false, captionPrimaryLang: "", captionSecondaryLang: "" };
    for (const [k, v] of Object.entries(expect)) assert(s[k] === v, `default ${k} should be ${JSON.stringify(v)}, got ${JSON.stringify(s[k])}`);
    await waitFor(() => page.evaluate(() => document.querySelectorAll("ytd-ad-slot-renderer, #player-ads").length === 0), 5000, "ads removed by default");
    await waitFor(() => page.locator("#comment-search input").isVisible(), 5000, "comment search visible by default");
    const captionUi = await page.evaluate(() => [...document.querySelectorAll("#caption-list > *")].filter((e) => getComputedStyle(e).display !== "none").length);
    assert(captionUi === 0, "caption panel should not show before it is enabled");
    return { settingsKeys: Object.keys(s).length, adsRemoved: true, commentSearch: true, captionPanel: "hidden" };
  });

  await step("A.fresh-enable-caption", async () => {
    popup = await openPage(`chrome-extension://${extId}/popup.html`, "popup");
    await popup.locator("main button").first().click();
    await waitFor(async () => (await getSettings()).caption === true, 3000, "caption enabled in storage");
    const [state] = await waitFor(
      () => page.evaluate(() => (document.querySelector("#caption-list .show-btn") ? "collapsed" : document.querySelector("#caption-list input") ? "expanded" : null)),
      5000,
      "caption UI after enabling"
    );
    assert(state === "expanded", `fresh install: caption panel should be expanded after enabling, got ${state}`);
    const [isExpand] = await waitFor(async () => (await getStorage("isExpand")) === true, 3000, "isExpand saved as true on fresh install");
    await waitLines(page, seed.captions);
    const upper = await page.evaluate(async () => {
      document.querySelector("#caption-list .lang-control > button")?.click();
      await new Promise((r) => setTimeout(r, 200));
      const v = document.querySelector("#ccplus-lang-upper")?.value ?? null;
      document.querySelector("h1").click();
      return v;
    });
    assert(upper === "en", `language dropdown should follow the intercepted track, got ${JSON.stringify(upper)}`);
    await popup.close();
    return { panelAfterEnable: state, isExpandInStorage: isExpand, lines: seed.captions, syncedLang: upper };
  });

  await step("A.expand-without-preference", async () => {
    // Collapsed panel, no saved language: tracks arrive while collapsed, then the user expands.
    await patchSettings({ captionPrimaryLang: "", captionSecondaryLang: "" });
    await swEval(() => chrome.storage.local.set({ isExpand: false }));
    await page.reload();
    await page.locator("#caption-list .show-btn").waitFor({ timeout: 10000 });
    await sleep(3200); // let the player's track list arrive first
    assert((await lineCount(page)) === 0, "caption lines rendered while collapsed");
    const t0 = Date.now();
    await page.locator("#caption-list .show-btn").click();
    await waitLines(page, seed.captions, 8000);
    const ms = Date.now() - t0;
    await waitFor(async () => (await getStorage("isExpand")) === true, 3000, "isExpand saved as true after expanding");
    return { loadAfterExpandMs: ms, lines: seed.captions, expandStateSaved: true };
  });
  await closePages();
}

// ──────────────────────────────── B. captions ───────────────────────────────
async function suiteCaptions() {
  await resetStorage({ settings: { caption: true }, isExpand: true });
  const page = await openPage(watchUrl(seed.videoId), "B");

  await step("B.seed-visible", async () => {
    const n = await page.locator("ytd-comment-thread-renderer").count();
    assert(n === seed.comments, `expected ${seed.comments} comments on the mock page, got ${n}`);
    assert(new URL(page.url()).hostname === "www.youtube.com", "not on youtube.com origin");
    const [dur] = await waitFor(() => mock(page, "Number.isFinite(v.duration) ? v.duration : 0"), 5000, "mock media metadata");
    assert(Math.abs(dur - seed.mediaSeconds) < 1, `media duration ${dur}`);
    return { comments: n, mediaSeconds: dur };
  });

  await step("B.content-mounted", async () => {
    const [, ms] = await waitFor(() => page.evaluate(() => !!document.querySelector("ytd-watch-flexy #secondary #cc-plus-container")), 10000, "#cc-plus-container inside #secondary");
    const isFirst = await page.evaluate(() => document.querySelector("#secondary").firstElementChild.contains(document.querySelector("#cc-plus-container")));
    assert(isFirst, "container is not the first child of #secondary");
    return { mountMs: ms };
  });

  await step("B.captions-rendered", async () => {
    const [, ms] = await waitFor(async () => (await lineCount(page)) > 0, 15000, "caption lines");
    const n = await lineCount(page);
    const info = await page.evaluate(() => {
      const lines = [...document.querySelectorAll("#caption-list .caption-line")];
      const t = (l) => l?.innerText.replace(/\s+/g, " ").trim().slice(0, 50);
      return { first: t(lines[0]), line5: t(lines[5]), setOptionCalls: window.__mock.setOptionCalls.length };
    });
    assert(n === seed.captions, `expected ${seed.captions} caption lines, got ${n}`);
    assert(/line 0\b/.test(info.first || ""), `first line is not seed line 0: ${info.first}`);
    assert(/rock & roll 'quoted'/.test(info.line5 || ""), `entities not decoded on line 5: ${info.line5}`);
    assert(info.setOptionCalls === 1, `expected 1 setOption call, got ${info.setOptionCalls}`);
    return { lines: n, firstLineMs: ms, ...info };
  });

  await step("B.caption-search", async () => {
    const input = page.locator("#caption-list input[type=text]").first();
    await input.fill(seed.needle);
    const [, ms] = await waitLines(page, seed.captionsWithNeedle, 5000);
    const marks = await page.locator("#caption-list .caption-line mark").count();
    assert(marks === seed.captionsWithNeedle, `expected ${seed.captionsWithNeedle} highlights, got ${marks}`);
    await input.fill("<b>x");
    await waitLines(page, 0, 3000);
    const injected = await page.locator("#caption-list b").count();
    assert(injected === 0, "search text was rendered as HTML");
    await input.fill("");
    await waitLines(page, seed.captions, 5000);
    return { matched: seed.captionsWithNeedle, marks, filterMs: ms, htmlQueryEscaped: true };
  });

  await step("B.bilingual", async () => {
    const enOnlyCount = () => ttRequests((q) => q.get("v") === seed.videoId && !q.get("tlang"));
    const zhCount = () => ttRequests((q) => q.get("tlang") === "zh-Hans");
    const langs = async () => {
      const s = (await getSettings()) || {};
      return `${s.captionPrimaryLang}|${s.captionSecondaryLang}`;
    };
    const snapshot = () =>
      page.evaluate(() => {
        const rows = [...document.querySelectorAll("#caption-list .caption-line")];
        const txt = (el) => el?.textContent.trim() ?? null;
        const row = (r) => ({ p: txt(r?.querySelector(".text:not(.secondary)")), s: txt(r?.querySelector(".text.secondary")) });
        return { rows: rows.length, withSecond: rows.filter((r) => r.querySelector(".text.secondary")).length, r0: row(rows[0]), r12: row(rows[12]), r13: row(rows[13]) };
      });
    const expectSecond = seed.captions - seed.captionsZhMissing;
    const openPopup = async () => {
      if (!(await page.locator("#ccplus-lang-lower").count())) await page.locator("#caption-list .lang-control > button").click();
      await page.locator("#ccplus-lang-lower").waitFor({ timeout: 3000 });
    };

    await openPopup();
    const options = await page.locator("#ccplus-lang-upper option").evaluateAll((os) => os.map((o) => `${o.value}:${o.textContent.trim()}`));
    assert(options.join(",") === ":—,en:● English,zh-Hans:Chinese (Simplified),ja:Japanese", `unexpected language options: ${options.join(",")}`);
    assert((await page.locator("#ccplus-lang-upper").inputValue()) === "en", "upper language should be en");

    const enBefore = enOnlyCount();
    await page.locator("#ccplus-lang-lower").selectOption("zh-Hans");
    const [, dualMs] = await waitFor(async () => (await snapshot()).withSecond === expectSecond, 8000, `${expectSecond} lines with a second language`);
    const dual = await snapshot();
    assert(dual.rows === seed.captions, `line count changed in dual mode: ${dual.rows}`);
    assert(/^line 0\b/.test(dual.r0.p) && /^第 0 行/.test(dual.r0.s), `row 0 mismatch: ${JSON.stringify(dual.r0)}`);
    assert(/^line 13\b/.test(dual.r13.p) && /^第 13 行/.test(dual.r13.s), `row 13 misaligned: ${JSON.stringify(dual.r13)}`);
    assert(/^line 12\b/.test(dual.r12.p) && dual.r12.s === null, `row 12 has no translation in the seed but shows: ${JSON.stringify(dual.r12)}`);
    await page.screenshot({ path: join(OUT_DIR, "shot-bilingual.png") });

    await sleep(300);
    const enRefetches = enOnlyCount() - enBefore;
    const zhRequests = zhCount();
    assert(enRefetches === 0, `base track was re-requested ${enRefetches}× instead of using the cache`);
    assert(zhRequests === 2, `expected 2 zh-Hans requests (player + extension), got ${zhRequests}`);
    await waitFor(async () => (await langs()) === "en|zh-Hans", 3000, "language preference en|zh-Hans in storage");

    const input = page.locator("#caption-list input[type=text]").first();
    await input.fill(seed.zhNeedle);
    await waitLines(page, seed.captionsWithZhNeedle, 5000);
    const zhMarks = await page.locator("#caption-list .caption-line .text.secondary mark").count();
    assert(zhMarks === seed.captionsWithZhNeedle, `expected ${seed.captionsWithZhNeedle} highlights in the second language, got ${zhMarks}`);
    await input.fill("");
    await waitLines(page, seed.captions, 5000);

    const swap = page.locator('#caption-list button[aria-label="swap"]');
    await swap.click();
    await waitFor(async () => (await langs()) === "zh-Hans|en", 3000, "swapped preference in storage");
    const swapped = await snapshot();
    assert(/^第 0 行/.test(swapped.r0.p) && /^line 0\b/.test(swapped.r0.s), `row 0 not swapped: ${JSON.stringify(swapped.r0)}`);
    assert(swapped.rows === seed.captions, `swapping languages changed the list from ${seed.captions} to ${swapped.rows} rows`);
    await swap.click();
    await waitFor(async () => (await langs()) === "en|zh-Hans", 3000, "preference swapped back");
    const back = await snapshot();
    assert(back.rows === seed.captions && back.withSecond === expectSecond, `swap back lost lines: ${JSON.stringify(back)}`);

    const t0 = Date.now();
    await page.reload();
    const [, firstMs] = await waitFor(async () => (await lineCount(page)) > 0, 15000, "captions after reload");
    await waitFor(async () => (await snapshot()).withSecond === expectSecond, 15000, "dual captions restored after reload");
    const reloadMs = Date.now() - t0;
    const lagMs = reloadMs - firstMs;
    // Deliberate: caption requests are spaced 3s apart to stay clear of YouTube 429s.
    assert(lagMs >= 2500, `second language arrived only ${lagMs}ms after the first: requests are no longer spaced 3s apart`);
    await openPopup();
    const sel = `${await page.locator("#ccplus-lang-upper").inputValue()}|${await page.locator("#ccplus-lang-lower").inputValue()}`;
    assert(sel === "en|zh-Hans", `dropdowns after reload show ${sel}`);

    await page.locator("#ccplus-lang-lower").selectOption("");
    await waitFor(async () => (await snapshot()).withSecond === 0, 5000, "second language removed");
    await waitFor(async () => (await langs()) === "en|", 3000, "preference en| in storage");
    assert((await lineCount(page)) === seed.captions, "single mode lost lines");
    await page.locator("h1").click();
    await waitFor(async () => (await page.locator("#ccplus-lang-lower").count()) === 0, 3000, "language popup closed");
    return { options: options.length - 1, dualLines: expectSecond, missingTranslations: seed.captionsZhMissing, dualMs, enRefetches, zhRequests, zhSearchHits: seed.captionsWithZhNeedle, rowsAfterSwap: swapped.rows, reloadMs };
  });

  await step("B.font-size", async () => {
    const size = () => page.evaluate(() => getComputedStyle(document.querySelector("#caption-list .transcript")).fontSize);
    const stored = async () => (await getSettings()).captionFontSize;
    await page.locator("#caption-list .font-size-control > button").click();
    const inc = page.locator('#caption-list button[aria-label="increase font size"]');
    const dec = page.locator('#caption-list button[aria-label="decrease font size"]');
    await inc.waitFor({ timeout: 3000 });
    assert((await size()) === "14px", `initial font size ${await size()}`);
    let ups = 0;
    while (!(await inc.isDisabled()) && ups < 20) { await inc.click(); ups++; }
    await waitFor(async () => (await stored()) === 24, 3000, "max font size 24 in storage");
    assert((await size()) === "24px", `max font size renders as ${await size()}`);
    let downs = 0;
    while (!(await dec.isDisabled()) && downs < 20) { await dec.click(); downs++; }
    await waitFor(async () => (await stored()) === 12, 3000, "min font size 12 in storage");
    assert((await size()) === "12px", `min font size renders as ${await size()}`);
    await inc.click();
    await waitFor(async () => (await stored()) === 14, 3000, "font size back to 14");
    await page.locator("h1").click();
    await waitFor(async () => (await inc.count()) === 0, 3000, "font popup closed");
    return { clicksToMax: ups, clicksToMin: downs, range: "12–24px", restored: await size() };
  });

  await step("B.line-click-seek", async () => {
    const target = await page.evaluate(() => {
      const l = [...document.querySelectorAll("#caption-list .caption-line")].find((x) => Number(x.dataset.start) > 20 && Number(x.dataset.start) < 30);
      return l ? { start: l.dataset.start, text: l.textContent.trim().slice(0, 30) } : null;
    });
    assert(target, "no caption line between 20s and 30s in the seed");
    await mock(page, "(v.play(), true)");
    await page.locator(`#caption-list .caption-line[data-start="${target.start}"] .text`).first().click();
    const want = Math.floor(Number(target.start));
    const [, ms] = await waitFor(() => mock(page, `Math.abs(v.currentTime - ${want}) < 1.5 && v.currentTime >= ${want}`), 3000, `video at ${want}s`);
    return { line: target.text, seekTo: want, seekMs: ms };
  });

  await step("B.progress-follow", async () => {
    // The mouse is still over the transcript from the click above: no auto-scroll.
    const scrollTop = () => page.evaluate(() => document.querySelector("#caption-list .transcript").scrollTop);
    const late = await page.evaluate(() => {
      const ls = [...document.querySelectorAll("#caption-list .caption-line")].filter((x) => Number(x.dataset.start) < 52);
      return ls[ls.length - 1].dataset.start;
    });
    const before = await scrollTop();
    await mock(page, `(v.currentTime = ${Number(late) + 0.2}, v.play(), true)`);
    await sleep(900);
    const whileHover = await scrollTop();
    assert(whileHover === before, `transcript scrolled (${before} → ${whileHover}) while the mouse is over it`);
    await page.mouse.move(300, 560);
    const [, ms] = await waitFor(async () => (await scrollTop()) > before, 4000, "transcript to follow playback after the mouse leaves");
    const dim = await page.evaluate(() => {
      const v = document.querySelector("video.html5-main-video");
      const ls = [...document.querySelectorAll("#caption-list .caption-line")];
      return { ct: v.currentTime, dimmed: ls.filter((l) => l.style.opacity === "0.5").length, expected: ls.filter((l) => v.currentTime > Number(l.dataset.start) + Number(l.dataset.dur) / 2).length };
    });
    assert(Math.abs(dim.dimmed - dim.expected) <= 1, `dimmed ${dim.dimmed} past lines, expected ≈${dim.expected} at ${dim.ct.toFixed(1)}s`);
    assert(dim.dimmed > 5, `only ${dim.dimmed} lines dimmed`);
    return { pausedWhileHover: true, followMs: ms, scrollTop: await scrollTop(), dimmedLines: dim.dimmed, at: Number(dim.ct.toFixed(1)) };
  });

  await step("B.add-comment", async () => {
    await mock(page, "(v.pause(), true)");
    const ctBefore = await mock(page, "v.currentTime");
    const line = page.locator("#caption-list .caption-line").nth(3);
    await line.scrollIntoViewIfNeeded();
    await line.hover(); // the comment icon only shows on hover
    await line.locator(".comment").click();
    const res = await page.evaluate(() => ({ text: document.getElementById("contenteditable-root").textContent, placeholderClicks: window.__mock.placeholderClicks, ct: document.querySelector("video.html5-main-video").currentTime }));
    assert(/^\d+:\d\d: line 3\b/.test(res.text), `comment box got: ${JSON.stringify(res.text.slice(0, 60))}`);
    assert(res.placeholderClicks === 1, `comment placeholder clicked ${res.placeholderClicks}×`);
    assert(Math.abs(res.ct - ctBefore) < 0.01, "clicking the comment icon also seeked the video");
    await page.evaluate(() => (document.getElementById("contenteditable-root").textContent = ""));
    return { inserted: res.text.slice(0, 40), didNotSeek: true };
  });

  await step("B.comment-search", async () => {
    const snapshot = () => page.evaluate(() => [...document.querySelectorAll("ytd-comment-thread-renderer yt-attributed-string")].map((e) => e.innerHTML).join("\u0001"));
    const visible = () => page.evaluate(() => [...document.querySelectorAll("ytd-comment-thread-renderer")].filter((c) => getComputedStyle(c).display !== "none").length);
    const input = page.locator("#comment-search input");
    await waitFor(() => input.isVisible(), 5000, "comment search box visible");
    const before = await snapshot();
    await input.fill(seed.needle);
    const [, ms] = await waitFor(async () => (await visible()) === seed.commentsWithNeedle, 5000, `${seed.commentsWithNeedle} visible comments`);
    const marks = await page.locator("ytd-comment-thread-renderer mark").count();
    assert(marks === seed.commentsWithNeedle, `expected ${seed.commentsWithNeedle} highlights, got ${marks}`);
    const linkKept = await page.evaluate(() => [...document.querySelectorAll("ytd-comment-thread-renderer")].filter((c) => getComputedStyle(c).display !== "none").some((c) => c.querySelector("a")));
    await page.screenshot({ path: join(OUT_DIR, "shot-comment-search.png") });
    await page.locator("#comment-search .clear-btn").click();
    await waitFor(async () => (await visible()) === seed.comments, 5000, "all comments back");
    assert((await snapshot()) === before, "comment HTML differs from the original after clearing the search");
    // feature switch
    await patchSettings({ commentSearch: false });
    await waitFor(async () => !(await input.isVisible()), 3000, "search box hidden when the feature is off");
    await patchSettings({ commentSearch: true });
    await waitFor(() => input.isVisible(), 3000, "search box back when the feature is on");
    return { matched: seed.commentsWithNeedle, marks, filterMs: ms, linksPreserved: linkKept, restoredExactly: true, toggleOffHides: true };
  });

  await step("B.idle-mutations", async () => {
    // With the mock player mutating the DOM every frame (like the real one),
    // the extension must not produce DOM mutations of its own.
    await mock(page, "(v.pause(), true)");
    await sleep(400);
    const res = await page.evaluate(async () => {
      const ticker = document.querySelector(".ytp-time-current");
      let foreign = 0;
      let own = 0;
      const where = {};
      const mo = new MutationObserver((list) => {
        for (const m of list) {
          if (ticker.contains(m.target)) { own++; continue; }
          foreign++;
          const t = m.target.nodeType === 1 ? m.target : m.target.parentElement;
          const key = `${m.type}@${t?.tagName?.toLowerCase() || "?"}${t?.id ? "#" + t.id : ""}`;
          where[key] = (where[key] || 0) + 1;
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      window.__mock.startTicker();
      await new Promise((r) => setTimeout(r, 2000));
      window.__mock.stopTicker();
      mo.disconnect();
      return { playerMutations: own, extensionMutations: foreign, where };
    });
    assert(res.playerMutations > 30, `mock ticker did not run (${res.playerMutations} mutations)`);
    assert(res.extensionMutations === 0, `extension caused ${res.extensionMutations} mutations in 2s: ${JSON.stringify(res.where)}`);
    return res;
  });

  await step("B.collapse-defer-load", async () => {
    await page.locator('#caption-list button[aria-label="settings"]').click();
    await page.locator("#caption-list .show-btn").waitFor({ timeout: 3000 });
    await sleep(500);
    await waitFor(async () => (await getStorage("isExpand")) === false, 3000, "isExpand saved as false after collapsing");
    await page.reload();
    await page.locator("#caption-list .show-btn").waitFor({ timeout: 10000 });
    const before = ttRequests(() => true);
    const quiet = await staysFalse(async () => ttRequests(() => true) > before, 4500);
    assert(quiet, `collapsed panel still triggered ${ttRequests(() => true) - before} caption request(s)`);
    assert((await lineCount(page)) === 0, "caption lines rendered while collapsed");
    const t0 = Date.now();
    await page.locator("#caption-list .show-btn").click();
    await waitLines(page, seed.captions);
    const ms = Date.now() - t0;
    await waitFor(async () => (await getStorage("isExpand")) === true, 3000, "isExpand saved as true after expanding");
    return { collapseStatePersisted: true, requestsWhileCollapsed: 0, loadAfterExpandMs: ms, lines: seed.captions };
  });

  await step("B.caption-toggle-off", async () => {
    await patchSettings({ caption: false });
    await waitFor(() => page.evaluate(() => [...document.querySelectorAll("#caption-list > *")].every((e) => getComputedStyle(e).display === "none")), 3000, "caption panel hidden");
    await patchSettings({ caption: true });
    await waitFor(() => page.evaluate(() => { const p = document.querySelector("#caption-list > div"); return !!p && getComputedStyle(p).display !== "none"; }), 3000, "caption panel visible again");
    assert((await lineCount(page)) === seed.captions, "caption lines lost after off/on");
    return { hides: true, linesKept: seed.captions };
  });
  await closePages();
}

// ────────────────────────────────── C. ads ──────────────────────────────────
async function suiteAds() {
  await resetStorage({ settings: {} });
  const page = await openWatch("C");
  const adCount = () => page.evaluate(() => document.querySelectorAll("ytd-ad-slot-renderer, #player-ads, .mock-custom-ad").length);

  await step("C.ads-removed", async () => {
    const [, initialMs] = await waitFor(async () => (await adCount()) === 0, 5000, "initial ads removed");
    const added = await mock(page, "m.addAds()");
    const [, dynamicMs] = await waitFor(async () => (await adCount()) === 0, 5000, "dynamic ads removed");
    const comments = await page.locator("ytd-comment-thread-renderer").count();
    const related = await page.locator(".related-item").count();
    assert(comments === seed.comments && related === 2, `ad removal deleted real content: ${comments} comments, ${related} related`);
    return { initialAds: seed.initialAds, initialMs, dynamicAds: added, dynamicMs };
  });

  await step("C.ads-toggle-off", async () => {
    await patchSettings({ removeAds: false });
    await sleep(300);
    await mock(page, "m.addAds()");
    const kept = await staysFalse(async () => (await adCount()) < 4, 1200);
    assert(kept, "ads were removed although the feature is off");
    await patchSettings({ removeAds: true });
    const [, ms] = await waitFor(async () => (await adCount()) === 0, 5000, "ads removed after turning the feature back on");
    return { keptWhileOff: 4, removedAfterOnMs: ms };
  });

  await step("C.ads-selector-hot-update", async () => {
    await mock(page, 'm.addAds("mock-custom-ad")');
    await waitFor(async () => (await page.locator("ytd-ad-slot-renderer").count()) === 0, 5000, "built-in selectors applied");
    const unknownKept = await staysFalse(async () => (await page.locator(".mock-custom-ad").count()) === 0, 800);
    assert(unknownKept, "an element no selector matches was removed");
    const updated = structuredClone(DEFAULT_SELECTORS);
    updated.AD_REMOVAL_SELECTORS.WATCH.push(".mock-custom-ad");
    await swEval((arg) => chrome.storage.local.set({ [arg.key]: arg.value }), { key: AD_SELECTORS_KEY, value: updated });
    const [, ms] = await waitFor(async () => (await page.locator(".mock-custom-ad").count()) === 0, 5000, "new selector applied without reload");
    await swEval((arg) => chrome.storage.local.set({ [arg.key]: arg.value }), { key: AD_SELECTORS_KEY, value: DEFAULT_SELECTORS });
    return { appliedWithoutReload: true, ms };
  });

  await step("C.ads-home", async () => {
    const home = await openPage(`${ORIGIN}/`, "C-home");
    await waitFor(() => home.evaluate(() => document.querySelectorAll("ytd-ad-slot-renderer, #masthead-ad, ytd-statement-banner-renderer").length === 0), 5000, "home ads removed");
    const items = await home.locator("ytd-rich-item-renderer").count();
    const want = seed.home.items - seed.home.adItems;
    assert(items === want, `home grid should keep ${want} videos, has ${items}`);
    const captionUi = await home.locator("#caption-list .caption-line, #caption-list .show-btn").count();
    assert(captionUi === 0, "caption UI rendered on the home page");
    await home.close();
    return { removedAdCards: seed.home.adItems, bannersRemoved: 2, videosKept: items };
  });

  await step("C.ads-results", async () => {
    const res = await openPage(`${ORIGIN}/results?search_query=test`, "C-results");
    await waitFor(() => res.evaluate(() => document.querySelectorAll("ytd-ad-slot-renderer, ytd-promoted-sparkles-web-renderer").length === 0), 5000, "results ads removed");
    const items = await res.locator("ytd-video-renderer").count();
    assert(items === seed.results.items, `results should keep ${seed.results.items} videos, has ${items}`);
    await res.close();
    return { removedAds: 3, resultsKept: items };
  });

  const adActive = () => mock(page, "m.ad.active");
  const adInfo = () => mock(page, "({ active: m.ad.active, endedBy: m.ad.endedBy, clicks: m.ad.clicks, paused: v.paused, keys: m.pageKeydowns.slice(), playerClicks: m.playerClicks })");
  // The feature debounces: 500ms between skips, and media events are ignored
  // for 1.5s after a skip. Space the mock ads out so each case starts clean.
  let lastAdStart = 0;
  const startAd = async (opts = {}) => {
    const wait = lastAdStart + 2200 - Date.now();
    if (wait > 0) await sleep(wait);
    lastAdStart = Date.now();
    await mock(page, `(m.pageKeydowns.length = 0, m.playerClicks = 0, m.startAd(${JSON.stringify(opts)}), true)`);
    const needButton = opts.skippable !== false && !opts.hidden;
    await waitFor(() => mock(page, `m.ad.active && !v.paused && v.currentTime > 0.05 && (${!needButton} || m.ad.buttonShown)`), 4000, "mock ad playing" + (needButton ? " with skip button shown" : ""));
    await sleep(80);
  };
  const playerPoint = async () => {
    const b = await page.locator("video.html5-main-video").boundingBox();
    return { x: b.x + 120, y: b.y + 120 };
  };

  await step("C.auto-skip", async () => {
    await page.bringToFront();
    await startAd({ skippable: false });
    const untouched = await staysFalse(async () => !(await adActive()), 1000);
    assert(untouched, "ad was skipped although skipAd is off");
    await patchSettings({ skipAd: true });
    const [, ms] = await waitFor(async () => !(await adActive()), 4000, "ad skipped by skipAd");
    const info = await adInfo();
    assert(info.endedBy === "seek", `ad ended by ${info.endedBy}`);
    await patchSettings({ skipAd: false });
    return { offLeavesAd: true, skippedBy: info.endedBy, ms };
  });

  await step("C.enlarge-skip-button", async () => {
    await startAd();
    const rect = () => page.evaluate(() => { const r = document.querySelector(".ytp-skip-ad-button").getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
    const small = await rect();
    await patchSettings({ enlargeSkipButton: true });
    await waitFor(() => page.evaluate(() => !!document.getElementById("ccplus-enlarge-skip-button-style")), 3000, "enlarge style injected");
    const player = await page.evaluate(() => { const p = document.getElementById("movie_player"); return { w: p.offsetWidth, h: p.offsetHeight }; });
    const big = await rect();
    assert(Math.abs(big.w - player.w / 2) <= 1 && Math.abs(big.h - player.h / 2) <= 1, `button ${big.w}×${big.h}, want half of player ${player.w}×${player.h}`);
    await page.screenshot({ path: join(OUT_DIR, "shot-ad-enlarged.png") });
    await patchSettings({ enlargeSkipButton: false });
    await waitFor(() => page.evaluate(() => !document.getElementById("ccplus-enlarge-skip-button-style")), 3000, "enlarge style removed");
    const restored = await rect();
    assert(restored.w === small.w && restored.h === small.h, `button not restored: ${JSON.stringify(restored)}`);
    await mock(page, "(m.cancelAd(), true)");
    return { normal: `${small.w}×${small.h}`, enlarged: `${big.w}×${big.h}`, player: `${player.w}×${player.h}` };
  });

  // ---- new feature: skip on any input ----
  await step("C.skip-on-input.off", async () => {
    await startAd();
    await page.keyboard.press("a");
    const p = await playerPoint();
    await page.mouse.click(p.x, p.y);
    await page.mouse.wheel(0, 50);
    const stays = await staysFalse(async () => !(await adActive()), 900);
    const info = await adInfo();
    assert(stays, `ad was skipped (${info.endedBy}) although the feature is off`);
    assert(info.keys.includes("a") && info.playerClicks === 1, `page input was altered while the feature is off: ${JSON.stringify(info)}`);
    await mock(page, "(m.cancelAd(), true)");
    return { adKept: true, keyReachedPage: true, clickReachedPlayer: true };
  });

  await patchSettings({ skipAdOnInput: true });
  await sleep(300);

  const inputCase = (name, opts, act, check) =>
    step(`C.skip-on-input.${name}`, async () => {
      await startAd(opts);
      const t0 = Date.now();
      await act();
      await waitFor(async () => !(await adActive()), 3000, "ad skipped");
      const ms = Date.now() - t0;
      await sleep(350); // let any leaked click / key side effect land
      const info = await adInfo();
      const extra = (await check?.(info)) ?? {};
      assert(!info.paused, `video is paused after the skip (${name})`);
      return { skippedBy: info.endedBy, ms, ...extra };
    });

  await inputCase("key", {}, () => page.keyboard.press("a"), (i) => {
    assert(i.endedBy === "click-untrusted", `ended by ${i.endedBy}`);
    assert(!i.keys.includes("a"), "the key also reached the page's shortcut handler");
    return { keySwallowed: true };
  });
  await inputCase("space", {}, () => page.keyboard.press("Space"), (i) => {
    assert(!i.keys.includes(" "), "Space also reached the player (would pause the video)");
    return { keySwallowed: true, videoKeptPlaying: true };
  });
  await inputCase("modifier-combo", {}, () => page.keyboard.press("Control+b"), (i) => {
    assert(i.keys.includes("b"), "Ctrl+B should not be swallowed");
    return { passedThrough: true };
  });
  await inputCase("click-in-player", {}, async () => { const p = await playerPoint(); await page.mouse.click(p.x, p.y); }, (i) => {
    assert(i.playerClicks === 0, `the click also reached the player ${i.playerClicks}× (would pause the video)`);
    assert(i.clicks.length === 1, `skip button clicked ${i.clicks.length}×`);
    return { clickSwallowed: true, videoKeptPlaying: true };
  });
  await step("C.skip-on-input.click-outside-player", async () => {
    await startAd();
    await page.evaluate(() => { window.__h1Clicks = 0; document.querySelector("h1").addEventListener("click", () => window.__h1Clicks++, { once: true }); });
    await page.locator("h1").click();
    await waitFor(async () => !(await adActive()), 3000, "ad skipped");
    const h1Clicks = await page.evaluate(() => window.__h1Clicks);
    assert(h1Clicks === 1, "a click outside the player was swallowed");
    return { skippedBy: (await adInfo()).endedBy, pageStillGotTheClick: true };
  });
  await inputCase("wheel", {}, () => page.mouse.wheel(0, 80));
  await inputCase("mouse-move", {}, async () => { const p = await playerPoint(); await page.mouse.move(p.x + 60, p.y + 40, { steps: 5 }); }, (i) => {
    assert(i.endedBy === "click-untrusted", `ended by ${i.endedBy}`);
    assert(i.playerClicks === 0, "mouse movement produced a player click");
    return { moveOnly: true, videoKeptPlaying: true };
  });
  await inputCase("move-then-key", {}, async () => { const p = await playerPoint(); await page.mouse.move(p.x - 30, p.y, { steps: 3 }); await sleep(150); await page.keyboard.press("Space"); }, (i) => {
    assert(!i.keys.includes(" "), "Space right after a move-skip reached the player (would pause the video)");
    return { lateKeySwallowed: true };
  });
  await inputCase("media-pause", {}, () => mock(page, "(v.pause(), true)"), () => ({ note: "simulated with video.pause(): what a hardware/Bluetooth play-pause key results in" }));
  await inputCase("media-volume", {}, () => mock(page, "(v.volume = 0.4, true)"), () => ({ note: "in-page volume change; OS-level volume keys never reach the page" }));
  await inputCase("typing-in-field", {}, async () => { await page.locator("#contenteditable-root").focus(); await page.keyboard.press("x"); }, async () => {
    const typed = await page.evaluate(() => { const el = document.getElementById("contenteditable-root"); const t = el.textContent; el.textContent = ""; el.blur(); return t; });
    assert(typed === "x", `typing in a text field was swallowed (field has ${JSON.stringify(typed)})`);
    return { characterTyped: true };
  });
  await step("C.skip-on-input.no-seek-when-click-ignored", async () => {
    // The player ignores the synthetic click: the ad must stay. Seeking it to
    // its end is what gets users penalised, so there is no such fallback.
    await startAd({ trustedOnly: true });
    await page.keyboard.press("a");
    const stays = await staysFalse(async () => !(await adActive()), 1500);
    const info = await adInfo();
    assert(info.clicks.join() === "untrusted", `clicks: ${info.clicks.join()}`);
    assert(stays, `the ad was ended by ${info.endedBy} although the player ignored the click`);
    await mock(page, "(m.cancelAd(), true)");
    await sleep(800);
    return { adKept: true, clicks: info.clicks };
  });
  await inputCase("direct-button-click", { trustedOnly: true }, () => page.locator(".ytp-skip-ad-button").click(), (i) => {
    assert(i.endedBy === "click-trusted" && i.clicks.at(-1) === "trusted", `button click was interfered with: ${JSON.stringify(i.clicks)} / ${i.endedBy}`);
    return { nativeClickUntouched: true };
  });
  await inputCase("enter-on-focused-button", { trustedOnly: true }, async () => { await page.locator(".ytp-skip-ad-button").focus(); await page.keyboard.press("Enter"); }, (i) => {
    assert(i.endedBy === "click-trusted", `ended by ${i.endedBy}`);
    return { nativeActivation: true };
  });

  await step("C.skip-on-input.unskippable-ad", async () => {
    await startAd({ skippable: false });
    await page.keyboard.press("a");
    const p = await playerPoint();
    await page.mouse.click(p.x, p.y);
    await sleep(150);
    await mock(page, "(v.play(), true)");
    const stays = await staysFalse(async () => !(await adActive()), 900);
    const info = await adInfo();
    assert(stays, `an ad without a skip button was skipped (${info.endedBy})`);
    assert(info.keys.includes("a") && info.playerClicks === 1, `input was swallowed with no skip button showing: ${JSON.stringify({ keys: info.keys, playerClicks: info.playerClicks })}`);
    await mock(page, "(m.cancelAd(), true)");
    return { adKept: true, inputUntouched: true };
  });

  await step("C.skip-on-input.hidden-button", async () => {
    await startAd({ hidden: true });
    await page.keyboard.press("a");
    const stays = await staysFalse(async () => !(await adActive()), 900);
    assert(stays, "ad skipped while the skip button was still hidden (countdown)");
    assert((await adInfo()).keys.includes("a"), "key swallowed while the skip button was hidden");
    await mock(page, "(m.showSkipButton(), true)");
    await page.keyboard.press("a");
    const [, ms] = await waitFor(async () => !(await adActive()), 3000, "ad skipped once the button shows");
    return { waitsForButton: true, skipAfterShownMs: ms };
  });

  await step("C.skip-on-input.no-ad", async () => {
    // Normal playback must be completely unaffected.
    await sleep(600);
    await mock(page, "(m.pageKeydowns.length = 0, m.playerClicks = 0, v.play(), true)");
    await sleep(200);
    await page.keyboard.press("m");
    const p = await playerPoint();
    await page.mouse.click(p.x, p.y);
    await sleep(200);
    const info = await adInfo();
    assert(info.keys.includes("m") && info.playerClicks === 1 && info.paused, `input altered during normal playback: ${JSON.stringify({ keys: info.keys, playerClicks: info.playerClicks, paused: info.paused })}`);
    await mock(page, "(v.muted = true, v.play(), true)");
    return { keysAndClicksUntouched: true };
  });

  await step("C.skip-on-input.with-enlarge", async () => {
    await patchSettings({ enlargeSkipButton: true });
    await startAd({ trustedOnly: true });
    await waitFor(() => page.evaluate(() => !!document.getElementById("ccplus-enlarge-skip-button-style")), 3000, "enlarge style");
    await page.locator(".ytp-skip-ad-button").click();
    await waitFor(async () => !(await adActive()), 3000, "ad skipped via enlarged button");
    const info = await adInfo();
    assert(info.endedBy === "click-trusted", `ended by ${info.endedBy}`);
    await patchSettings({ enlargeSkipButton: false });
    return { skippedBy: info.endedBy };
  });
  await closePages();
}

// ──────────────────────────────── D. layout ─────────────────────────────────
async function suiteLayout() {
  await resetStorage({ settings: {} });
  const page = await openWatch("D");
  const layout = () =>
    page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const c = q("#columns"), vc = q(".html5-video-container"), v = q("video.html5-main-video"), cb = q(".ytp-chrome-bottom");
      return {
        columnsMaxWidth: getComputedStyle(c).maxWidth, columnsInline: c.style.maxWidth, columnsAttr: c.getAttribute("style"),
        containerInline: `${vc.style.width}|${vc.style.height}`, videoInline: `${v.style.width}|${v.style.height}`,
        chromeBottomInline: cb.style.width, containerClientWidth: vc.clientWidth,
        commentsParent: q("#comments").parentElement.id, relatedParent: q("#secondary-inner").parentElement.id,
        sideCommentDisplay: q("#side-comment") ? getComputedStyle(q("#side-comment")).display : null,
        sideCommentInSecondary: !!q("#secondary #side-comment"),
      };
    });

  await step("D.wide-screen", async () => {
    const before = await layout();
    assert(before.columnsInline === "" && before.columnsMaxWidth === "1280px", `unexpected initial layout ${JSON.stringify(before)}`);
    await patchSettings({ wideScreen: true });
    await waitFor(async () => (await layout()).columnsInline === "100%", 4000, "columns max-width 100%");
    const on = await layout();
    assert(on.containerInline === "100%|100%", `video container ${on.containerInline}`);
    assert(on.videoInline === "fit-content|100%", `video ${on.videoInline}`);
    assert(on.chromeBottomInline === `${on.containerClientWidth - 24}px`, `control bar width ${on.chromeBottomInline} for container ${on.containerClientWidth}`);
    await page.screenshot({ path: join(OUT_DIR, "shot-wide-screen.png") });
    await patchSettings({ wideScreen: false });
    await sleep(100);
    const off100 = await layout();
    await sleep(600);
    const off = await layout();
    off.trace = `attr=${JSON.stringify(off.columnsAttr)} at100ms=${JSON.stringify(off100.columnsAttr)}`;
    const restored = off.columnsMaxWidth === before.columnsMaxWidth && off.containerInline === before.containerInline && off.videoInline === before.videoInline && off.chromeBottomInline === before.chromeBottomInline;
    assert(restored, `wide screen off did not restore the layout: ${JSON.stringify(off)}`);
    return { columnsOn: on.columnsMaxWidth, controlBar: on.chromeBottomInline, restoredAfterOff: restored, afterOff: `${off.columnsMaxWidth} / ${off.containerInline} / ${off.videoInline}`, trace: off.trace };
  });

  await step("D.wide-screen-from-load", async () => {
    await patchSettings({ wideScreen: true });
    await page.reload();
    const [, ms] = await waitFor(async () => (await layout()).columnsInline === "100%", 6000, "wide screen applied on load");
    await patchSettings({ wideScreen: false });
    await page.reload();
    await waitFor(() => page.evaluate(() => !!document.querySelector("#secondary #cc-plus-container")), 10000, "container after reload");
    return { appliedOnLoadMs: ms };
  });

  await step("D.wide-screen-fullscreen", async () => {
    // Wide screen sizes the video as "height 100%, width by aspect ratio".
    // In fullscreen on a screen that is not 16:9 that is wider than the
    // screen, so the picture was cropped. The video must stay on screen.
    await patchSettings({ wideScreen: true });
    await waitFor(async () => (await layout()).videoInline === "fit-content|100%", 6000, "wide screen applied");
    const rect = () => page.evaluate(() => { const b = document.querySelector("video.html5-main-video").getBoundingClientRect(); const v = document.querySelector("video.html5-main-video"); return { box: [b.left, b.top, b.right, b.bottom].map(Math.round), win: [innerWidth, innerHeight], fs: !!document.fullscreenElement, inline: v.getAttribute("style"), fit: v.style.objectFit }; });
    await page.evaluate(() => document.getElementById("movie_player").addEventListener("click", () => document.documentElement.requestFullscreen(), { once: true }));
    await page.locator("#movie_player").click({ position: { x: 40, y: 40 } });
    await waitFor(async () => (await rect()).fs, 4000, "fullscreen entered");
    await sleep(600);
    const full = await rect();
    assert(full.win[0] / full.win[1] < 16 / 9 - 0.05, `test window ${full.win.join("×")} is 16:9 or wider, the overflow cannot show`);
    const fits = full.box[0] >= 0 && full.box[1] >= 0 && full.box[2] <= full.win[0] && full.box[3] <= full.win[1];
    assert(fits, `video ${JSON.stringify(full.box)} sticks out of the ${full.win.join("×")} screen in fullscreen (${full.inline})`);
    await page.evaluate(() => document.exitFullscreen());
    await waitFor(async () => !(await rect()).fs, 4000, "fullscreen left");
    await sleep(600);
    const back = await rect();
    assert((await layout()).videoInline === "fit-content|100%" && back.fit === "", `wide screen not re-applied after fullscreen: ${back.inline}`);
    await patchSettings({ wideScreen: false });
    await sleep(600);
    const off = await rect();
    assert(!off.inline, `inline styles left on the video after turning wide screen off: ${off.inline}`);
    return { screen: full.win.join("×"), videoInFullscreen: full.box, fullscreenStyle: full.inline, reappliedAfterExit: true };
  });

  await step("D.side-comment", async () => {
    await sleep(300);
    const before = await layout();
    assert(before.relatedParent === "secondary", `unexpected initial layout ${JSON.stringify(before)}`);
    assert(before.commentsParent === "below", `comments were moved to #${before.commentsParent} on load although side comments are off`);
    await patchSettings({ sideComment: true });
    await waitFor(async () => { const l = await layout(); return l.commentsParent === "side-comment" && l.relatedParent === "above-the-fold"; }, 5000, "comments moved to the sidebar, related moved below the video");
    const on = await layout();
    assert(on.sideCommentInSecondary && on.sideCommentDisplay === "flex", `side comment box: ${JSON.stringify(on)}`);
    const n = await page.locator("#side-comment ytd-comment-thread-renderer").count();
    assert(n === seed.comments, `side panel holds ${n} comments`);
    const searchInside = await page.locator("#side-comment #comment-search input").count();
    assert(searchInside === 1, "comment search box did not move with the comments");
    await page.screenshot({ path: join(OUT_DIR, "shot-side-comment.png") });
    await patchSettings({ sideComment: false });
    await waitFor(async () => (await layout()).relatedParent === "secondary", 5000, "related list back in the sidebar");
    await sleep(300);
    const off = await layout();
    assert(off.sideCommentDisplay === "none", "side comment box still visible after turning the feature off");
    assert(off.commentsParent === "below", `comments ended up in #${off.commentsParent} after turning the feature off, expected their original #below`);
    return { commentsParentOnLoad: before.commentsParent, commentsInSidebar: n, searchBoxMoved: true, commentsParentAfterOff: off.commentsParent, relatedRestored: true };
  });
  await closePages();
}

// ────────────────────────────── E. navigation ───────────────────────────────
async function suiteNavigation() {
  await resetStorage({ settings: { caption: true }, isExpand: true });
  const page = await openWatch("E");
  const first = () => page.evaluate(() => document.querySelector("#caption-list .caption-line .text")?.textContent.trim() ?? null);
  const v1Requests = () => ttRequests((q) => q.get("v") === seed.videoId);
  await waitLines(page, seed.captions);

  await step("E.spa-next-video", async () => {
    const t0 = Date.now();
    await mock(page, `(m.navigate("/watch?v=${seed.video2Id}"), true)`);
    await waitFor(async () => (await lineCount(page)) === seed.video2Captions && /^v2 line 0\b/.test((await first()) || ""), 10000, "second video's captions");
    return { lines: seed.video2Captions, first: await first(), switchMs: Date.now() - t0 };
  });

  await step("E.stale-track-ignored", async () => {
    // A late caption response for the previous video must not replace the list.
    await mock(page, `(m.fetchTimedtext("${seed.videoId}", "en"), true)`);
    const kept = await staysFalse(async () => (await lineCount(page)) !== seed.video2Captions || !/^v2 line 0\b/.test((await first()) || ""), 1200);
    assert(kept, `captions of the previous video leaked in: ${await lineCount(page)} lines, first=${await first()}`);
    return { stillVideo2: true };
  });

  await step("E.spa-back-uses-cache", async () => {
    const before = v1Requests();
    await mock(page, `(m.navigate("/watch?v=${seed.videoId}"), true)`);
    await waitFor(async () => (await lineCount(page)) === seed.captions && /^line 0\b/.test((await first()) || ""), 10000, "first video's captions again");
    await sleep(300);
    const delta = v1Requests() - before;
    assert(delta === 1, `expected only the player's own request for the cached track, saw ${delta}`);
    return { lines: seed.captions, extensionRefetches: delta - 1 };
  });

  await step("E.non-watch-page", async () => {
    const shown = () => page.evaluate(() => { const p = document.querySelector("#caption-list > div"); return !!p && getComputedStyle(p).display !== "none"; });
    assert(await shown(), "panel should be visible on the watch page");
    await mock(page, '(m.navigate("/"), true)');
    await waitFor(async () => !(await shown()), 4000, "panel hidden off the watch page");
    await mock(page, `(m.navigate("/watch?v=${seed.video2Id}"), true)`);
    await waitFor(shown, 4000, "panel visible again on a watch page");
    await waitFor(async () => (await lineCount(page)) === seed.video2Captions, 10000, "captions for the video navigated to");
    return { hiddenOffWatch: true, restoredOnWatch: true };
  });

  await step("E.reattach", async () => {
    await page.evaluate(() => window.__mock.recreateSecondary());
    const [, ms] = await waitFor(() => page.evaluate(() => !!document.querySelector("ytd-watch-flexy #secondary #cc-plus-container")), 5000, "container re-attached to rebuilt #secondary");
    const containers = await page.locator("#cc-plus-container").count();
    assert(containers === 1, `expected exactly 1 container, got ${containers}`);
    assert((await lineCount(page)) === seed.video2Captions, "caption lines lost after re-attach");
    return { reattachMs: ms };
  });

  await step("E.two-tabs", async () => {
    // Caption URLs are broadcast to every tab; each tab must keep its own video.
    const other = await openWatch("E2", seed.videoId);
    await waitLines(other, seed.captions);
    await sleep(500);
    assert((await lineCount(page)) === seed.video2Captions && /^v2 line 0\b/.test((await first()) || ""), "first tab's captions were replaced by the other tab's video");
    await other.close();
    return { tabsIndependent: true };
  });
  await closePages();
}

// ─────────────────────────────── F. live chat ───────────────────────────────
async function suiteLive() {
  await resetStorage({ settings: { caption: true, sideComment: true }, isExpand: true });
  const page = await openWatch("F", seed.liveId);
  await step("F.live-chat-page", async () => {
    await waitFor(() => page.evaluate(() => !!document.querySelector("#caption-list #empty-caption-list")), 6000, "caption panel yields to live chat");
    const quiet = await staysFalse(async () => (await lineCount(page)) > 0, 3500);
    assert(quiet, "caption lines rendered next to live chat");
    const side = await page.evaluate(() => getComputedStyle(document.querySelector("#side-comment")).display);
    assert(side === "none", `side comment box shows on a live chat page (${side})`);
    const chatKept = await page.locator("#secondary #chat #chatframe").count();
    assert(chatKept === 1, "live chat frame was moved or removed");
    return { captionPanel: "empty", sideComment: side, chatUntouched: true };
  });
  await closePages();
}

// ─────────────────────────────── G. popup ───────────────────────────────────
// ───────────────────── H. background worker restart ─────────────────────
// MV3 service workers get stopped when idle (and restarted on extension
// reload). The page must keep following navigation afterwards.
async function suiteWorkerRestart() {
  await resetStorage({ settings: { caption: true }, isExpand: true });
  const page = await openWatch("H");
  const first = () => page.evaluate(() => document.querySelector("#caption-list .caption-line .text")?.textContent.trim() ?? null);
  await waitLines(page, seed.captions);

  await step("H.navigate-after-worker-stop", async () => {
    const cdp = await context.newCDPSession(page);
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await cdp.detach();
    await sleep(1000);
    const t0 = Date.now();
    await mock(page, `(m.navigate("/watch?v=${seed.video2Id}"), true)`);
    await waitFor(async () => (await lineCount(page)) === seed.video2Captions && /^v2 line 0\b/.test((await first()) || ""), 10000, `second video's captions after the worker was stopped (panel shows ${await lineCount(page)} lines, first: ${JSON.stringify(await first())})`);
    return { lines: seed.video2Captions, first: await first(), switchMs: Date.now() - t0 };
  });

  await step("H.navigate-again", async () => {
    await mock(page, `(m.navigate("/watch?v=${seed.videoId}"), true)`);
    await waitFor(async () => (await lineCount(page)) === seed.captions && !/^v2 /.test((await first()) || ""), 10000, "first video's captions after navigating back");
    return { lines: seed.captions, first: await first() };
  });
  await closePages();
}

async function suitePopup() {
  await resetStorage({ settings: { caption: true }, isExpand: true });
  const page = await openWatch("G");
  await waitLines(page, seed.captions);
  const KEYS = ["caption", "wideScreen", "removeAds", "enlargeSkipButton", "skipAdOnInput", "sideComment", "commentSearch"];

  await step("G.popup-toggles", async () => {
    const popup = await openPage(`chrome-extension://${extId}/popup.html`, "popup");
    const buttons = popup.locator("main button");
    await buttons.first().waitFor({ timeout: 5000 });
    await sleep(600); // fade-in + storage load
    assert((await buttons.count()) === KEYS.length, `popup has ${await buttons.count()} switches, expected ${KEYS.length}`);
    // header badge is CSS-uppercased, so innerText reads "V2.3.0"
    const version = (await popup.locator("header").innerText()).toLowerCase().match(/v[\d.]+/)?.[0];
    assert(version === `v${manifest.version}`, `popup shows ${version}, manifest is v${manifest.version}`);
    const labels = [];
    for (let i = 0; i < KEYS.length; i++) {
      const key = KEYS[i];
      const btn = buttons.nth(i);
      const [title, sub] = (await btn.innerText()).split("\n").map((s) => s.trim()).filter(Boolean);
      assert(title && sub && !/undefined/.test(title + sub), `switch ${key} has a missing label: ${JSON.stringify([title, sub])}`);
      labels.push(title);
      const visualOn = async () => (await btn.locator("div.rounded-full").first().getAttribute("class")).includes("--cc-accent");
      const before = !!(await getSettings())[key];
      assert((await visualOn()) === before, `switch ${key} shows ${await visualOn()} but storage has ${before}`);
      await btn.click();
      await waitFor(async () => !!(await getSettings())[key] === !before && (await visualOn()) === !before, 3000, `${key} flipped`);
      await btn.click();
      await waitFor(async () => !!(await getSettings())[key] === before && (await visualOn()) === before, 3000, `${key} flipped back`);
    }
    await popup.screenshot({ path: join(OUT_DIR, "shot-popup.png") });
    await popup.close();
    return { switches: KEYS.length, version, newSwitchLabel: labels[4], labels: labels.join(" / ") };
  });

  await step("G.popup-live-sync", async () => {
    const popup = await openPage(`chrome-extension://${extId}/popup.html`, "popup");
    const toggle = popup.locator("main button").first();
    await toggle.waitFor({ timeout: 5000 });
    const panelShown = () => page.evaluate(() => { const p = document.querySelector("#caption-list > div"); return !!p && getComputedStyle(p).display !== "none"; });
    assert(await panelShown(), "caption panel should be visible before toggling");
    await toggle.click();
    const [, offMs] = await waitFor(async () => !(await panelShown()), 5000, "panel hidden on the open watch page");
    await toggle.click();
    const [, onMs] = await waitFor(panelShown, 5000, "panel visible again");
    await popup.close();
    return { offMs, onMs };
  });
  await closePages();

  await step("G.upgrade-from-old-settings", async () => {
    // Storage as an older version left it: none of the newer fields exist.
    const legacy = { caption: true, skipAd: false, removeAds: true, wideScreen: false, sideComment: false, commentSearch: true };
    await resetStorage({ settings: legacy, isExpand: true });
    const p = await openWatch("G-upgrade");
    await waitLines(p, seed.captions);
    const fontSize = await p.evaluate(() => getComputedStyle(document.querySelector("#caption-list .transcript")).fontSize);
    assert(fontSize === "14px", `font size without a stored value: ${fontSize}`);
    await mock(p, "(m.startAd(), true)");
    await p.keyboard.press("a");
    const adKept = await staysFalse(async () => !(await mock(p, "m.ad.active")), 800);
    assert(adKept, "skip-on-input is active for an upgraded user who never enabled it");
    await mock(p, "(m.cancelAd(), true)");
    const popup = await openPage(`chrome-extension://${extId}/popup.html`, "popup");
    await popup.locator("main button").first().waitFor({ timeout: 5000 });
    await sleep(400);
    const newOff = await popup.locator("main button").nth(4).locator("div.rounded-full").first().getAttribute("class");
    assert(!newOff.includes("--cc-accent"), "new switch shows ON for an upgraded user");
    const s = await getSettings();
    await popup.close();
    return { fontSizeDefault: fontSize, newFeatureOff: true, storedSkipAdOnInput: s.skipAdOnInput ?? null, storedKeys: Object.keys(s).length };
  });
  await closePages();
}

const SUITES = [
  ["A", suiteFresh],
  ["B", suiteCaptions],
  ["C", suiteAds],
  ["D", suiteLayout],
  ["E", suiteNavigation],
  ["F", suiteLive],
  ["G", suitePopup],
  ["H", suiteWorkerRestart],
];

async function main() {
  assert(existsSync(join(EXT_DIR, "manifest.json")), `no built extension at ${EXT_DIR}`);
  manifest = JSON.parse(readFileSync(join(EXT_DIR, "manifest.json"), "utf8"));
  const profile = join(OUT_DIR, "profile");
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", // full Chromium: new headless mode supports extensions
    headless: !HEADED,
    viewport: { width: 1440, height: 900 },
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      "--host-resolver-rules=MAP * ~NOTFOUND", // no real network at all
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
  await installRoutes();

  try {
    await step("extension-loaded", async () => {
      sw = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 15000 }));
      extId = new URL(sw.url()).host;
      context.on("serviceworker", (w) => w.on("console", (m) => consoleLog.push(`[sw] ${m.type()}: ${m.text()}`)));
      // The store rejects packages that request permissions they do not use.
      const allowed = ["storage", "webRequest", "alarms"];
      const extra = manifest.permissions.filter((p) => !allowed.includes(p));
      assert(extra.length === 0, `manifest requests permissions the extension does not use: ${extra.join(",")}`);
      return { extId, version: manifest.version, permissions: manifest.permissions.join(",") };
    });
    if (!sw) throw new Error("extension service worker never started");
    // Keep one blank tab so closing a suite's pages never closes the browser.
    await context.newPage();

    for (const [id, run] of SUITES) {
      if (ONLY && !ONLY.includes(id)) continue;
      const before = steps.length;
      try {
        await run();
      } catch (e) {
        // Setup between steps failed (page never loaded etc.): record and move on.
        steps.push({ name: `${id}.suite-setup`, ok: false, ms: 0, detail: String(e?.message || e).split("\n")[0] });
        await context.pages().at(-1)?.screenshot({ path: join(OUT_DIR, `shot-fail-${id}.png`) }).catch(() => {});
      }
      if (steps.length === before) steps.push({ name: `${id}.suite-empty`, ok: false, ms: 0, detail: "suite produced no steps" });
      await closePages();
      await context.newPage();
    }
  } finally {
    const report = {
      scenario: ONLY ? `suites ${ONLY.join(",")}` : "full",
      passed: errors.length === 0 && steps.length > 0 && steps.every((s) => s.ok),
      elapsedMs: Date.now() - started,
      env: { headless: !HEADED, browser: context.browser()?.version() ?? null, extension: { name: manifest.name, version: manifest.version, dir: EXT_DIR }, profile },
      seed,
      steps,
      errors,
      findings,
      requests: [...new Set(requests)],
    };
    writeFileSync(join(OUT_DIR, "console.log"), consoleLog.join("\n") + "\n");
    writeFileSync(join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
    await context.close().catch(() => {});
  }
}

function summarize() {
  const report = JSON.parse(readFileSync(join(OUT_DIR, "report.json"), "utf8"));
  console.log(`\nscenario: ${report.scenario}   elapsed: ${report.elapsedMs} ms   ext: ${report.env?.extension?.version}   chromium: ${report.env?.browser}`);
  console.log(`\n${"step".padEnd(38)} ${"ok".padEnd(4)} ${"ms".padStart(6)}  detail`);
  for (const s of report.steps) {
    const d = s.detail && typeof s.detail === "object"
      ? Object.entries(s.detail).filter(([, v]) => typeof v !== "object").map(([k, v]) => `${k}=${v}`).join(", ")
      : s.detail || "";
    console.log(`${s.name.padEnd(38)} ${(s.ok ? "yes" : "NO").padEnd(4)} ${String(s.ms).padStart(6)}  ${d.length > 150 ? d.slice(0, 147) + "..." : d}`);
  }
  if (report.errors.length) {
    console.log("\nerrors:");
    for (const e of report.errors) console.log("  - " + e);
  }
  if (report.findings?.length) {
    console.log("\nfindings (do not fail the run):");
    for (const f of report.findings) console.log("  - " + f);
  }
  const failed = report.steps.filter((s) => !s.ok).length;
  console.log(`\n${report.steps.length - failed}/${report.steps.length} steps passed, ${report.errors.length} errors, ${report.findings?.length ?? 0} findings`);
  console.log(`report: ${join(OUT_DIR, "report.json")}`);
  console.log("RESULT: " + (report.passed ? "PASSED" : "FAILED"));
  return report.passed;
}

main()
  .catch((e) => {
    console.error("[driver] fatal:", e);
    errors.push(`fatal: ${e?.message || e}`);
    const file = join(OUT_DIR, "report.json");
    const r = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { scenario: "full", elapsedMs: Date.now() - started, env: {}, steps, findings };
    r.passed = false;
    r.errors = errors;
    writeFileSync(file, JSON.stringify(r, null, 2));
  })
  .then(() => process.exit(summarize() ? 0 : 1));
