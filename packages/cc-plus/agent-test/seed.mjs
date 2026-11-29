#!/usr/bin/env node
/**
 * Seed: deterministically generate a mock YouTube site into <out>/site.
 * Nothing here talks to the real YouTube.
 *
 *   node seed.mjs <outDir> [--comments 200] [--captions 300]
 *
 * Pages:   watch.html (video 1 + SPA target video 2), watch-live.html (live
 *          chat variant), home.html, results.html
 * Tracks:  captions-<videoId>-<lang>.xml
 * Media:   media.wav (silence; Chrome for Testing has no H.264, a <video>
 *          plays WAV fine and gives real currentTime / timeupdate / ended)
 *
 * Every comment and caption line carries its index so a result can be traced
 * back to the row that produced it. Exact counts go to seed-manifest.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const outDir = args[0];
if (!outDir) {
  console.error("usage: seed.mjs <outDir> [--comments N] [--captions N]");
  process.exit(2);
}
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : Number(args[i + 1]);
};
const COMMENTS = opt("comments", 200);
const CAPTIONS = opt("captions", 300);

const VIDEO_ID = "agentTest01";
const VIDEO2_ID = "agentTest02";
const LIVE_ID = "agentLive01";
const NEEDLE = "zebrafish";
const MEDIA_SECONDS = 60;
const VIDEO2_CAPTIONS = 40;

// mulberry32: fixed seed, same input → same output
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261128);
const WORDS =
  "the quick subtitle panel learns every word while viewers pause rewind and compare bilingual lines across long videos about cooking physics travel music history".split(
    " "
  );
const sentence = (n) =>
  Array.from({ length: n }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(" ");
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---- comments: varied length, emoji, links, duplicates ----
const comments = [];
for (let i = 0; i < COMMENTS; i++) {
  const hasNeedle = i % 7 === 3;
  let body;
  if (i % 31 === 0) body = "👍"; // very short
  else if (i % 17 === 5) body = sentence(60); // long
  else if (i % 13 === 2) body = "great video"; // duplicates
  else body = sentence(4 + Math.floor(rand() * 14));
  if (hasNeedle) body += ` ${i % 2 ? NEEDLE : NEEDLE.toUpperCase()} mention`;
  const link =
    i % 11 === 4 ? ` <a href="/watch?v=${VIDEO_ID}&amp;t=${i}s">0:${String(i % 60).padStart(2, "0")}</a>` : "";
  comments.push({ i, hasNeedle, html: `<span class="ytAttributedStringHost">comment #${i}: ${esc(body)}${link}</span>` });
}
const thread = (c) => `
          <ytd-comment-thread-renderer data-idx="${c.i}">
            <ytd-comment-view-model>
              <div id="author-text">@user${c.i}</div>
              <ytd-expander><yt-attributed-string id="content-text">${c.html}</yt-attributed-string></ytd-expander>
            </ytd-comment-view-model>
          </ytd-comment-thread-renderer>`;

// ---- captions: irregular durations, gaps, a double-encoded entity line ----
const lines = [];
let t = 0.4;
for (let i = 0; i < CAPTIONS; i++) {
  const dur = 1.2 + Math.floor(rand() * 40) / 10;
  let en = `line ${i} ${sentence(3 + Math.floor(rand() * 8))}`;
  if (i % 9 === 4) en += ` ${NEEDLE}`;
  if (i === 5) en = `line 5 rock &amp;amp; roll &amp;#39;quoted&amp;#39;`; // double-encoded like YouTube
  lines.push({ i, start: t.toFixed(2), dur: dur.toFixed(2), en, zh: `第 ${i} 行 ${i % 9 === 4 ? "斑马鱼" : "字幕"}` });
  t += dur + (i % 20 === 19 ? 6 : 0.1); // occasional long gap
}
// The translated track drops every 25th line so merging by timestamp is exercised.
const zhMissing = (l) => l.i % 25 === 12;
const xml = (rows) =>
  `<?xml version="1.0" encoding="utf-8" ?><transcript>${rows
    .map((r) => `<text start="${r.start}" dur="${r.dur}">${r.text}</text>`)
    .join("")}</transcript>`;
const v1en = xml(lines.map((l) => ({ ...l, text: l.i === 5 ? l.en : esc(l.en) })));
const v1zh = xml(lines.filter((l) => !zhMissing(l)).map((l) => ({ ...l, text: esc(l.zh) })));
const v2en = xml(
  Array.from({ length: VIDEO2_CAPTIONS }, (_, i) => ({ start: (1 + i * 2.5).toFixed(2), dur: "2.40", text: `v2 line ${i} second video` }))
);

// ---- media: 8 kHz mono 8-bit silence ----
function wav(seconds) {
  const rate = 8000;
  const n = rate * seconds;
  const b = Buffer.alloc(44 + n, 0x80);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36);
  b.writeUInt32LE(n, 40);
  return b;
}

const STYLE = `
  :root { --yt-spec-text-primary:#f1f1f1; --yt-spec-text-secondary:#aaa; --yt-spec-10-percent-layer:rgba(255,255,255,.1); --yt-spec-additive-background:rgba(255,255,255,.05); }
  html { background:#0f0f0f; color:#f1f1f1; font:14px/1.4 Roboto,Arial,sans-serif; }
  body { margin:0; }
  #columns { display:flex; gap:24px; padding:24px; max-width:1280px; margin:0 auto; }
  #primary { flex:1; min-width:0; }
  #secondary { width:402px; flex:none; }
  #movie_player { position:relative; background:#000; height:480px; }
  .html5-video-container { width:640px; height:360px; }
  /* Fullscreen like the real player: the player covers the screen and the video is absolutely positioned inside it. */
  :fullscreen #movie_player { position:fixed; inset:0; height:auto; z-index:9999; }
  :fullscreen .html5-main-video { position:absolute; }
  video { display:block; width:640px; height:360px; background:#111; }
  .ytp-chrome-bottom { position:absolute; left:12px; bottom:0; width:300px; height:24px; }
  .ytp-ad-player-overlay-layout { position:absolute; inset:0; background:rgba(120,90,0,.35); }
  .ytp-ad-player-overlay-layout::before { content:"AD PLAYING"; position:absolute; left:12px; top:12px; }
  .ytp-skip-ad-button { position:absolute; right:12px; bottom:40px; width:90px; height:36px; }
  ytd-comment-thread-renderer, ytd-rich-item-renderer, ytd-video-renderer { display:block; padding:8px 0; }
  ytd-ad-slot-renderer, #player-ads, #masthead-ad, ytd-statement-banner-renderer, ytd-promoted-sparkles-web-renderer { display:block; background:#733; padding:8px; }
  #contenteditable-root { min-height:20px; border:1px solid #333; }
`;

const PLAYER_SCRIPT = `
(() => {
  const mp = document.getElementById("movie_player");
  const video = document.querySelector("video.html5-main-video");
  const vid = () => new URL(location.href).searchParams.get("v");
  let subsOn = false;
  const tracks = [{ languageCode: "en", languageName: "English", is_translateable: true }];
  const mock = (window.__mock = {
    setOptionCalls: [], timedtextFetches: [], ticks: 0,
    playerClicks: 0, pageKeydowns: [], placeholderClicks: 0,
    ad: { active: false, endedBy: null, clicks: [] },
  });

  // ---- caption API the extension's MAIN-world bridge talks to ----
  mp.getOption = (m, o) => (m === "captions" && o === "tracklist" ? tracks : null);
  mp.isSubtitlesOn = () => subsOn;
  mp.toggleSubtitlesOn = () => { subsOn = !subsOn; };
  mock.fetchTimedtext = (v, lang, tlang) => {
    const u = new URL("/api/timedtext", location.origin);
    u.searchParams.set("v", v);
    u.searchParams.set("lang", lang);
    if (tlang) u.searchParams.set("tlang", tlang);
    u.searchParams.set("fmt", "json3");
    mock.timedtextFetches.push(u.toString());
    return fetch(u).catch(() => {});
  };
  mp.setOption = (m, o, v) => {
    mock.setOptionCalls.push(v);
    if (m !== "captions" || o !== "track" || !v || !v.languageCode) return;
    mock.fetchTimedtext(vid(), v.languageCode, v.translationLanguage && v.translationLanguage.languageCode);
  };
  window.ytInitialPlayerResponse = {
    captions: { playerCaptionsTracklistRenderer: {
      captionTracks: [{ languageCode: "en", name: { simpleText: "English" }, isTranslatable: true }],
      translationLanguages: [
        { languageCode: "zh-Hans", languageName: { simpleText: "Chinese (Simplified)" } },
        { languageCode: "ja", languageName: { simpleText: "Japanese" } },
      ],
    } },
  };

  // ---- player behaviour the extension could disturb ----
  // click on the player toggles play/pause; plain keys are page shortcuts
  mp.addEventListener("click", (e) => {
    if (e.target.closest(".ytp-skip-ad-button")) return;
    mock.playerClicks++;
    if (video.paused) video.play().catch(() => {}); else video.pause();
  });
  document.addEventListener("keydown", (e) => {
    mock.pageKeydowns.push(e.key);
    if (e.key === " " || e.key === "k") { if (video.paused) video.play().catch(() => {}); else video.pause(); }
    if (e.key === "m") video.muted = !video.muted;
  });

  // ---- ads ----
  const endAd = (how) => {
    if (!mock.ad.active) return;
    mock.ad.active = false;
    mock.ad.endedBy = how;
    document.querySelector(".ytp-ad-player-overlay-layout")?.remove();
    video.currentTime = 0;
    video.play().catch(() => {});
  };
  video.addEventListener("ended", () => endAd("seek"));
  video.addEventListener("timeupdate", () => {
    if (mock.ad.active && video.duration && video.currentTime >= video.duration - 0.05) endAd("seek");
  });
  // Like the real player, the skip button only appears a moment after the ad
  // starts (the countdown); "hidden" keeps it hidden until showSkipButton().
  mock.startAd = ({ skippable = true, trustedOnly = false, hidden = false, buttonDelayMs = 300 } = {}) => {
    document.querySelector(".ytp-ad-player-overlay-layout")?.remove();
    const ad = (mock.ad = { active: true, endedBy: null, clicks: [], trustedOnly, buttonShown: false });
    const overlay = document.createElement("div");
    overlay.className = "ytp-ad-player-overlay-layout";
    if (skippable) {
      const slot = document.createElement("div");
      slot.className = "ytp-skip-ad";
      slot.style.display = "none";
      if (!hidden) setTimeout(() => { if (mock.ad === ad && ad.active) { slot.style.display = ""; ad.buttonShown = true; } }, buttonDelayMs);
      const btn = document.createElement("button");
      btn.className = "ytp-skip-ad-button";
      btn.textContent = "Skip";
      btn.addEventListener("click", (e) => {
        mock.ad.clicks.push(e.isTrusted ? "trusted" : "untrusted");
        if (trustedOnly && !e.isTrusted) return;
        endAd(e.isTrusted ? "click-trusted" : "click-untrusted");
      });
      slot.append(btn);
      overlay.append(slot);
    }
    mp.append(overlay);
    video.currentTime = 0;
    return video.play().catch(() => {});
  };
  mock.showSkipButton = () => { const s = document.querySelector(".ytp-skip-ad"); if (s) { s.style.display = ""; mock.ad.buttonShown = true; } };
  mock.cancelAd = () => endAd("cancelled");

  // ---- the real player mutates the DOM every frame ----
  let raf = null;
  mock.startTicker = () => {
    if (raf !== null) return;
    const el = document.querySelector(".ytp-time-current");
    const tick = () => {
      mock.ticks++;
      el.replaceChildren(document.createTextNode("0:" + String(mock.ticks % 60).padStart(2, "0")));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  };
  mock.stopTicker = () => { if (raf !== null) cancelAnimationFrame(raf); raf = null; };

  let adSeq = 0;
  mock.addAds = (extraSelectorClass) => {
    const mk = () => {
      const ad = document.createElement("ytd-ad-slot-renderer");
      ad.dataset.ad = "dynamic-" + ++adSeq;
      ad.textContent = "AD dynamic-" + adSeq;
      return ad;
    };
    document.getElementById("related").prepend(mk());
    document.getElementById("contents")?.prepend(mk());
    const pa = document.createElement("div");
    pa.id = "player-ads";
    pa.append(mk());
    document.getElementById("player").after(pa);
    if (extraSelectorClass) {
      const x = document.createElement("div");
      x.className = extraSelectorClass;
      x.textContent = "custom ad";
      document.getElementById("related").append(x);
    }
    return adSeq;
  };

  // ---- SPA navigation ----
  mock.recreateSecondary = () => {
    const old = document.getElementById("secondary");
    const fresh = document.createElement("div");
    fresh.id = "secondary";
    fresh.innerHTML = '<div id="secondary-inner"><div id="related"><div class="related-item">rebuilt</div></div></div>';
    old.replaceWith(fresh);
  };
  mock.navigate = (path) => {
    history.pushState({}, "", path);
    const h1 = document.querySelector("#above-the-fold h1");
    if (h1) h1.textContent = "Mock video " + (vid() || "(none)");
    document.dispatchEvent(new CustomEvent("yt-navigate-finish"));
  };

  document.getElementById("simplebox-placeholder")?.addEventListener("click", () => { mock.placeholderClicks++; });
})();
`;

const watchPage = ({ live }) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>agent-test mock watch page${live ? " (live)" : ""}</title>
<style>${STYLE}</style>
</head>
<body>
<ytd-app>
<ytd-watch-flexy>
  <div id="columns">
    <div id="primary">
      <div id="player">
        <div id="movie_player" class="html5-video-player">
          <div class="html5-video-container"><video class="html5-main-video" width="640" height="360" src="/media.wav" muted preload="auto"></video></div>
          <div class="ytp-chrome-bottom"><span class="ytp-time-current">0:00</span></div>
        </div>
      </div>
      <div id="player-ads"><ytd-ad-slot-renderer data-ad="initial-1">AD initial-1</ytd-ad-slot-renderer></div>
      <div id="below">
        <div id="above-the-fold"><h1>Mock video ${live ? LIVE_ID : VIDEO_ID}</h1></div>
        ${
          live
            ? '<ytd-comments id="comments"></ytd-comments>'
            : `<div id="simplebox-placeholder">Add a comment…</div>
        <div id="contenteditable-root" contenteditable="true"></div>
        <ytd-comments id="comments">
          <ytd-item-section-renderer>
            <div id="sections"><div id="contents">${comments.map(thread).join("")}
            </div></div>
          </ytd-item-section-renderer>
        </ytd-comments>`
        }
      </div>
    </div>
    <div id="secondary">
      ${live ? '<div id="chat"><iframe id="chatframe" srcdoc="live chat"></iframe></div>' : ""}
      <div id="secondary-inner">
        <div id="related">
          <ytd-ad-slot-renderer data-ad="initial-2">AD initial-2</ytd-ad-slot-renderer>
          <div class="related-item">related video 1</div>
          <div class="related-item">related video 2</div>
        </div>
      </div>
    </div>
  </div>
</ytd-watch-flexy>
</ytd-app>
<script>${PLAYER_SCRIPT}</script>
</body>
</html>
`;

const HOME_ITEMS = 12;
const homeAd = (i) => i % 4 === 1;
const homePage = `<!doctype html><html><head><meta charset="utf-8"><title>mock home</title><style>${STYLE}</style></head><body>
<ytd-app>
  <div id="masthead-ad">masthead ad</div>
  <ytd-statement-banner-renderer>statement banner</ytd-statement-banner-renderer>
  <div id="contents">${Array.from({ length: HOME_ITEMS }, (_, i) =>
    homeAd(i)
      ? `<ytd-rich-item-renderer data-idx="${i}"><ytd-ad-slot-renderer>home ad ${i}</ytd-ad-slot-renderer></ytd-rich-item-renderer>`
      : `<ytd-rich-item-renderer data-idx="${i}"><div class="title">home video ${i}</div></ytd-rich-item-renderer>`
  ).join("")}</div>
</ytd-app></body></html>`;

const RESULT_ITEMS = 10;
const resultsPage = `<!doctype html><html><head><meta charset="utf-8"><title>mock results</title><style>${STYLE}</style></head><body>
<ytd-app><div id="contents">
  <ytd-ad-slot-renderer>results ad 1</ytd-ad-slot-renderer>
  <ytd-promoted-sparkles-web-renderer>promoted</ytd-promoted-sparkles-web-renderer>
  ${Array.from({ length: RESULT_ITEMS }, (_, i) => `<ytd-video-renderer data-idx="${i}">result ${i}</ytd-video-renderer>`).join("")}
  <ytd-ad-slot-renderer>results ad 2</ytd-ad-slot-renderer>
</div></ytd-app></body></html>`;

const site = join(outDir, "site");
mkdirSync(site, { recursive: true });
writeFileSync(join(site, "watch.html"), watchPage({ live: false }));
writeFileSync(join(site, "watch-live.html"), watchPage({ live: true }));
writeFileSync(join(site, "home.html"), homePage);
writeFileSync(join(site, "results.html"), resultsPage);
writeFileSync(join(site, `captions-${VIDEO_ID}-en.xml`), v1en);
writeFileSync(join(site, `captions-${VIDEO_ID}-zh-Hans.xml`), v1zh);
writeFileSync(join(site, `captions-${VIDEO2_ID}-en.xml`), v2en);
writeFileSync(join(site, `captions-${LIVE_ID}-en.xml`), v2en);
writeFileSync(join(site, "media.wav"), wav(MEDIA_SECONDS));

const manifest = {
  videoId: VIDEO_ID,
  video2Id: VIDEO2_ID,
  liveId: LIVE_ID,
  needle: NEEDLE,
  comments: COMMENTS,
  commentsWithNeedle: comments.filter((c) => c.hasNeedle).length,
  captions: CAPTIONS,
  captionsWithNeedle: lines.filter((l) => l.i % 9 === 4).length,
  captionsZhMissing: lines.filter(zhMissing).length,
  zhNeedle: "斑马鱼",
  captionsWithZhNeedle: lines.filter((l) => l.i % 9 === 4 && !zhMissing(l)).length,
  video2Captions: VIDEO2_CAPTIONS,
  mediaSeconds: MEDIA_SECONDS,
  initialAds: 3, // #player-ads + 2 × ytd-ad-slot-renderer
  home: { items: HOME_ITEMS, adItems: Array.from({ length: HOME_ITEMS }, (_, i) => i).filter(homeAd).length },
  results: { items: RESULT_ITEMS },
};
writeFileSync(join(outDir, "seed-manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`[seed] ${JSON.stringify(manifest)}`);
