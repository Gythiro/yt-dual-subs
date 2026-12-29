// popup.js
// Loads/saves settings to chrome.storage.sync; content.js applies them live.
// The live preview uses the SAME font map + rgba/outline logic as content.js.

// ---- shared settings model ------------------------------------------------
// Every key here must agree with content.js DEFAULTS where both carry it. The
// two lists are NOT identical and the comment used to claim they were: this one
// also holds the popup-only picker state (ttsProvider / ttsVoice / ttsRegion /
// ttsBaseUrl / langShown), and content.js holds ttsComplete, which only the
// player side reads. Anything outside the overlap is written straight to sync
// by whoever owns it — so a reset here has to name those keys explicitly rather
// than trust set(DEFAULTS) to cover them.
const DEFAULTS = {
  enabled: true,
  targetLang: "zh-CN",
  uiLocale: "auto",            // interface language; "auto" = follow the browser
  uiSkin: "default",           // optional skin; "default" = the stylesheets as written
  ttsEnabled: false,           // read the translation line aloud (own key)
  ttsVolume: 100,              // spoken line's own loudness, 0-100 (Audio.volume)
  ttsDuckPct: 25,              // original audio while a line speaks, as % of the
                               // user's own volume (inject.js ducks to this)
  // Which voice speaks. Kept in `state` so the card and the status line read
  // the pick that was just made rather than racing storage for it; the keys
  // themselves live in storage.local and are never mirrored here.
  ttsProvider: "local-speech", // the keyless engine, so the switch works unconfigured
  ttsVoice: "",                // "" = the provider's default
  ttsRegion: "",               // Azure only: its key is bound to a region
  langShown: null,             // popup/options only: which target languages the
                               // dropdown offers. null = the shipped defaults.
  engine: "auto",              // "auto" | "tlang" | "gtx" | "byo" (source of
                               // truth since 3.4; "byo" = own key, since 3.6)
  backend: "tlang",            // legacy pre-3.4 key; mirrored on engine change so
                               // old devices on the same sync profile stay sane
  // BYO-key engine (3.6). The key itself lives in storage.local, never sync.
  byoProvider: "",             // providers.js id
  byoModel: "",                // empty = the provider's default model
  byoBaseUrl: "",              // custom provider only (https, validated)
  ttsBaseUrl: "",              // custom read-aloud endpoint (its own key)
  updateNotes: true,           // open release notes page after feature updates
  // Steady-cruise backdoor keys (no UI here or anywhere yet): content.js
  // sizes read-aloud with them in dense stretches; listed to keep the
  // DEFAULTS contract with content.js in sync.
  ttsCruise: true,
  ttsCruiseRate: 1.25,
  ttsCruiseVideo: 0.85,
  // Split-sizing backdoor keys, on the same terms as cruise.
  ttsSplit: false,
  ttsSplitShare: 0.5,
  holdSpeed: 0,                // → held: 0 = the player's own keys; 2 or 3 = that speed
  byoPrefetch: "standard",     // own-key look-ahead: standard | lean (settings page)
  poolRead: false,             // optional community AI subtitle pool (read)
  poolShare: false,            // optional community AI subtitle pool (share)
  order: "orig-top",           // "orig-top" | "trans-top"
  rowGap: 4,
  position: "bottom",          // "top" | "center" | "bottom"
  posMode: "preset",           // "preset" | "custom"
  lockCenterX: false,          // keep horizontal center locked when dragging
  hideHandle: false,           // hide the drag grip on the video
  scaleWithPlayer: false,      // scale font size, outline, and gap with player size
  selectText: false,           // lines take the pointer for select-and-copy
  posXpct: 50,
  posYpct: 90,
  // original line
  showOriginal: true,
  origFont: "system",
  origSize: 22,
  origColor: "#ffffff",
  origBg: "#080808",
  origBgOpacity: 0.6,
  origStroke: "#000000",
  origStrokeOpacity: 0,
  // translation line
  showTranslation: true,
  transFont: "system",
  transSize: 24,
  transColor: "#ffe98a",
  transBg: "#080808",
  transBgOpacity: 0.6,
  transStroke: "#000000",
  transStrokeOpacity: 0
};

// The stored font value -> font-family, through the one builder in fonts.js
// (same call content.js makes, so the preview here and the overlay there
// cannot disagree). It quotes and escapes the name: a font name is an outside
// string, and font-family is the only place one goes into CSS.
function fontStack(key) {
  const F = self.YTDS_FONTS;
  return F ? F.css(key) : 'system-ui, -apple-system, "Segoe UI", sans-serif';
}

// ---- color helpers (tolerant of #rgb / #rrggbb) --------------------------
function hexToRgb(hex) {
  let h = String(hex || "").trim().replace(/^#/, "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length !== 6 || /[^0-9a-fA-F]/.test(h)) return { r: 0, g: 0, b: 0 };
  return {
    r: parseInt(h.slice(0, 2), 16),
    g: parseInt(h.slice(2, 4), 16),
    b: parseInt(h.slice(4, 6), 16)
  };
}
function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  let a = Number(alpha);
  if (!isFinite(a)) a = 1;
  a = Math.max(0, Math.min(1, a));
  return `rgba(${r},${g},${b},${a})`;
}
function outlineShadow(strokeHex, strokeOpacity) {
  const a = Number(strokeOpacity);
  if (!isFinite(a) || a <= 0) return "0 1px 2px rgba(0,0,0,0.9)";
  const c = rgba(strokeHex, a);
  const o = 1.2;
  return [
    `-${o}px -${o}px 0 ${c}`, `0 -${o}px 0 ${c}`, `${o}px -${o}px 0 ${c}`,
    `${o}px 0 0 ${c}`, `${o}px ${o}px 0 ${c}`, `0 ${o}px 0 ${c}`,
    `-${o}px ${o}px 0 ${c}`, `-${o}px 0 0 ${c}`
  ].join(", ");
}

const $ = (id) => document.getElementById(id);
let state = { ...DEFAULTS };

// v3.4 engine migration — READ-side only (mirrors content.js normalizeEngine).
// "engine" wins when stored; otherwise an explicitly stored gtx survives and
// everything else lands on "auto". Never written back on its own.
function normalizeEngine(got) {
  const e = got && got.engine;
  if (e === "auto" || e === "tlang" || e === "gtx" || e === "byo") return e;
  return got && got.backend === "gtx" ? "gtx" : "auto";
}
let activeLine = "trans";        // which line the tab editor is bound to
let exportVariant = "bi";        // SRT export content: "bi" | "orig" | "trans" (local, not stored)

// ---- i18n ----------------------------------------------------------------
// Safe wrapper: returns the localized message, or the fallback if the key is
// missing/empty so the hardcoded markup keeps working in any environment.
// All lookups go through YTDS_I18N so the user's interface-language override
// (options → About) applies; on "auto" it is chrome.i18n.getMessage unchanged.
function t(key, fallback) {
  try {
    const m = self.YTDS_I18N.get(key);
    if (m) return m;
  } catch (_e) { /* ignore */ }
  return fallback;
}

// Walk the DOM once and fill every data-i18n* attribute. Only overwrite when
// the looked-up message is non-empty, so a missing key leaves the hardcoded
// fallback text in place.
function applyI18n() {
  // Keep the document language in sync with the actual UI locale so screen
  // readers / hyphenation match the rendered text (default_locale is "en").
  try {
    const ui = self.YTDS_I18N.effectiveLang();
    if (ui) document.documentElement.lang = ui;
  } catch (_e) { /* ignore */ }
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const m = self.YTDS_I18N.get(el.dataset.i18n);
    if (m) el.textContent = m;
  });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => {
    const m = self.YTDS_I18N.get(el.getAttribute("data-i18n-html"));
    if (m) el.innerHTML = m;
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    const m = self.YTDS_I18N.get(el.getAttribute("data-i18n-title"));
    if (m) el.title = m;
  });
  document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
    const m = self.YTDS_I18N.get(el.getAttribute("data-i18n-aria"));
    if (m) el.setAttribute("aria-label", m);
  });
}

// per-line key prefixing so one set of controls edits either line.
// The per-tab "show this line" label is resolved live via t() in
// bindLineControls so it follows the active locale.
const LINE = {
  trans: {
    show: "showTranslation", font: "transFont", size: "transSize",
    color: "transColor", bg: "transBg", bgOpacity: "transBgOpacity",
    stroke: "transStroke", strokeOpacity: "transStrokeOpacity"
  },
  orig: {
    show: "showOriginal", font: "origFont", size: "origSize",
    color: "origColor", bg: "origBg", bgOpacity: "origBgOpacity",
    stroke: "origStroke", strokeOpacity: "origStrokeOpacity"
  }
};

// ---- persistence ---------------------------------------------------------
// One drag is one setting change. Writing on every `input` event turned a
// single slider pull into tens of chrome.storage.sync writes, and Chrome
// refuses them past 120 a minute — silently, since nothing read lastError.
// storage.onChanged then never fired either, so the preview here kept moving
// while the subtitles on the video stopped: the worst shape a failure can take.
// The value reaches `state` and the preview immediately; only the write waits.
const pendingWrite = Object.create(null);
let writeTimer = null;

function flushWrites(retriesLeft) {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  const batch = {};
  let any = false;
  for (const k of Object.keys(pendingWrite)) { batch[k] = pendingWrite[k]; delete pendingWrite[k]; any = true; }
  if (!any) return;
  try {
    chrome.storage.sync.set(batch, () => {
      // A refused write used to vanish. Put the values back and try once more,
      // far enough out that the per-minute window has moved on.
      if (chrome.runtime.lastError && (retriesLeft || 0) > 0) {
        for (const k of Object.keys(batch)) {
          if (!(k in pendingWrite)) pendingWrite[k] = batch[k];
        }
        writeTimer = setTimeout(() => flushWrites((retriesLeft || 0) - 1), 5000);
      }
    });
  } catch (_e) { /* the popup is going away; the change event already flushed */ }
}

function setKey(key, val) {
  state[key] = val;
  pendingWrite[key] = val;
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => flushWrites(1), 180);
  paintPreview();
}

// ---- live preview (mirrors content.js styleOverlay) ----------------------
// English as the target is its own case: the original line IS English, so the
// translation line shows the original's words rather than a translation of
// them — which is exactly what the overlay shows on such a track, and what
// stops the dropdown and the preview disagreeing. (Named here, above
// paintPreview, because `t` is an element inside it.)
// Which packaged locale holds a language's own strings. Target codes and
// locale folder names agree except where Chrome's list spells them
// differently, and a target we ship no strings for simply has no entry.
const SAMPLE_LOCALE = { "zh-CN": "zh_CN", "zh-TW": "zh_TW", "pt": "pt_BR", "iw": "he" };
function sampleLocaleFor(lang) {
  const code = String(lang || "").trim();
  if (!code) return "";
  if (SAMPLE_LOCALE[code]) return SAMPLE_LOCALE[code];
  return code.replace("-", "_");
}
// The demo translation, in the language being translated INTO. It used to be
// in the INTERFACE language, so an English interface previewing Chinese
// subtitles showed a Spanish line — the reader had just picked Chinese from
// the dropdown directly above it, and reasonably read that as "the choice did
// not take". The line is fetched from the locale file for the target when we
// ship one (an extension page may read its own packaged files, no permission
// involved) and falls back to the interface language for a target we have no
// strings for.
let targetSample = { lang: "", trans: "", pending: false };
function loadTargetSample(lang) {
  const loc = sampleLocaleFor(lang);
  if (!loc || targetSample.lang === lang) return;
  targetSample = { lang, trans: "", pending: true };   // claim it before the round trip
  let url = "";
  try { url = chrome.runtime.getURL("_locales/" + loc + "/messages.json"); }
  catch (_e) { return; }
  fetch(url)
    .then((r) => (r.ok ? r.json() : null))
    .then((tbl) => {
      const msg = tbl && tbl.sampleTrans && tbl.sampleTrans.message;
      if (!msg || targetSample.lang !== lang) return;   // a newer target won
      targetSample.trans = String(msg);
      targetSample.pending = false;
      paintPreview();
    })
    .catch(() => { targetSample.pending = false; paintPreview(); });
}
const previewSample = () => {
  const mine = targetSample.lang === state.targetLang;
  // While the target's own sample is on its way, keep whatever is on screen
  // rather than painting the interface language's line for a moment and then
  // replacing it: an English interface picking Chinese would flash a Spanish
  // line, which is exactly the "did that take?" this change is here to end.
  const trans = mine
    ? (targetSample.trans || (targetSample.pending ? "" : t("sampleTrans", "敏捷的棕色狐狸")))
    : t("sampleTrans", "敏捷的棕色狐狸");
  return { orig: t("sampleOrig", "The quick brown fox"), trans };
};
function paintPreview() {
  const ov = $("prevOverlay"), o = $("prevOrig"), t = $("prevTrans");
  if (!ov || !o || !t) return;

  ov.style.flexDirection = state.order === "trans-top" ? "column" : "column-reverse";

  // scale font sizes to the compact preview strip (~half of player px)
  o.style.fontFamily = fontStack(state.origFont);
  o.style.fontSize = Math.max(9, Math.round(state.origSize / 2)) + "px";
  o.style.color = state.origColor;
  o.style.background = rgba(state.origBg, state.origBgOpacity);
  o.style.textShadow = outlineShadow(state.origStroke, state.origStrokeOpacity);
  o.style.display = state.showOriginal ? "" : "none";
  // The lines say what language they are in, as the subtitle layer's do:
  // Japanese kanji must not be drawn with simplified-Chinese glyphs here either.
  o.lang = (typeof tabLang === "string" && tabLang) || "";
  t.lang = String(state.targetLang || "");
  const tl = t.lang.toLowerCase();
  loadTargetSample(state.targetLang);
  const sample = previewSample();
  const next = (tl === "en" || tl.indexOf("en-") === 0) ? sample.orig : sample.trans;
  // An empty answer means the target's own sample is still on its way: leave
  // what is on screen rather than blanking the line or flashing the interface
  // language's sentence in the gap. On the first paint there is nothing to
  // keep, so the markup's own line stands until the real one lands.
  if (next) t.textContent = next;

  t.style.fontFamily = fontStack(state.transFont);
  t.style.fontSize = Math.max(9, Math.round(state.transSize / 2)) + "px";
  t.style.color = state.transColor;
  t.style.background = rgba(state.transBg, state.transBgOpacity);
  t.style.textShadow = outlineShadow(state.transStroke, state.transStrokeOpacity);
  t.style.display = state.showTranslation ? "" : "none";

  const pv = $("preview");
  if (pv) {
    const frame = pv.querySelector(".preview-frame");
    if (frame) {
      frame.style.justifyContent =
        state.position === "top" ? "flex-start" :
        state.position === "center" ? "center" : "flex-end";
    }
    pv.style.opacity = state.enabled ? "1" : "0.4";
  }

  // The gap at the strip's ~half scale — but only as wide as the strip has
  // room for: it is 92px tall, and a gap the player can take would push one
  // line out of sight here. The number beside the slider says the real gap.
  const wantGap = (Number(state.rowGap) || 0) / 2;
  ov.style.gap = "0px";
  const box = ov.parentElement;
  const room = box ? box.clientHeight - ov.offsetHeight - 6 : wantGap;
  ov.style.gap = Math.max(0, Math.min(wantGap, room)) + "px";
}

// ---- segmented controls --------------------------------------------------
function paintSegs() {
  const sync = (sel, val) =>
    document.querySelectorAll(sel + " button").forEach((b) => {
      const on = b.dataset.val === val;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on)); // expose state to screen readers
    });
  sync("#order", state.order);
  // a custom (dragged) position highlights no preset
  sync("#position", state.posMode === "custom" ? "__none__" : state.position);
}

// ---- export (SRT download) -----------------------------------------------
// The export variant is a transient choice (not persisted, so it stays out of
// the shared DEFAULTS contract between popup.js and content.js).
// ---- target language dropdown ---------------------------------------------
// Only the languages this user keeps, in the order they arranged them, plus a
// last entry into the manager. The full table is fifty long, and an <option>
// cannot carry a remove button — the same wall that moved provider setup onto
// the options page — so add/remove lives there too.
const MANAGE = "__manage__";

function paintLangs() {
  const sel = $("targetLang");
  if (!sel || !self.YTDS_LANGS) return;
  const L = self.YTDS_LANGS;
  const shown = L.shown(state.langShown);
  // A stored target that is no longer in the kept list still has to be
  // selectable, or the popup would silently switch what the user is watching in.
  const codes = shown.includes(state.targetLang) ? shown : shown.concat(state.targetLang);
  sel.textContent = "";
  for (const code of codes) {
    const info = L.get(code);
    const o = document.createElement("option");
    o.value = code;
    // Only one entry can be missing from the table — the stored target, kept
    // above precisely so it stays selectable. Skipping it made the dropdown go
    // blank instead: the reader could not see what they were translating into,
    // and the setting underneath was unchanged. A code this build does not
    // know is labelled with itself, which is at least true.
    o.textContent = info ? info.native : code;
    sel.appendChild(o);
  }
  const manage = document.createElement("option");
  manage.value = MANAGE;
  manage.textContent = t("langManage", "管理语言…");
  sel.appendChild(manage);
  sel.value = state.targetLang;
}

function paintExportSeg() {
  document.querySelectorAll("#exportVariant button").forEach((b) => {
    const on = b.dataset.val === exportVariant;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

// Active tab id only — the tab id needs no "tabs" permission. We avoid reading
// tab.url (which would) and instead detect a non-YouTube page by a null reply
// from sendToTab (no content script there to answer).
function getActiveTab() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) { resolve(null); return; }
        resolve(tabs && tabs[0]);
      });
    } catch (_e) { resolve(null); }
  });
}

// `waitMs` bounds the wait. A content script that is alive but busy never calls
// back and never sets lastError, so without a deadline this promise can simply
// never settle — which is survivable while the caller only paints a line, and
// is not once a caller disables a button until it resolves. The settings page
// has always bounded its equivalent at 800ms; this is the same number.
function sendToTab(tabId, msg, waitMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    if (waitMs) setTimeout(() => finish(null), waitMs);
    try {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) { finish(null); return; }   // no content script
        finish(resp);
      });
    } catch (_e) { finish(null); }
  });
}

// ---- engine status line ----------------------------------------------------
// One quiet line under the engine select. Priority: rate-limited (amber, any
// engine) > auto's per-video decision (muted) > hidden. Reads the limit gate
// from chrome.storage.session (written by background.js on state transitions)
// and the resolved engine from the content script of the active tab.
// The diagnostics button rides the engine status line and appears only when
// that line is a complaint: beside a warning it reads as "copy THIS fault",
// which is what a support reply needs. The permanent, tell-people-about-it
// entry is on the settings page (About) — the commonest report, "no subtitles
// at all", raises no warning for this to hang off.
function paintDiagBtn() {
  const btn = $("diagCopy");
  const el = $("backendStatus");
  if (!btn || !el) return;
  btn.hidden = el.hidden || !el.classList.contains("warn");
}

// One exit for a function with eight early returns: whatever paintEngineStatus
// decided, the diagnostics button is re-gated on the way out.
async function refreshEngineStatus() {
  try { await paintEngineStatus(); } finally { paintDiagBtn(); paintReviewPrompt(); }
}

// Codes that mean "not set up yet". The byo panel already says so ("not
// configured · Configure…"), and the sentence the settings page uses for them
// names a key field and a Save-and-test button the popup does not have — so
// the status line stays out of it rather than pointing at controls that are
// not here.
const BYO_SETUP_CODES = new Set(["noKey", "noProvider"]);

// The next ones over: their sentence is right, and it names something to press
// — "Save and test", "List models with my key", the API base URL field — that
// lives on the settings page. Saying so here and offering no way there is the
// same fault the repo has now fixed five times in other words, so the line
// carries the door it is talking about. Codes NOT in this set are answered
// somewhere else entirely (a provider's console, a bill, a wait), and a button
// to our own settings page would send the reader to the wrong room.
const BYO_FIX_ON_SETUP = new Set([
  "noPerm", "noModel", "noModelEmpty", "badBaseUrl", "urlHasKey"
]);

// What this video has cost with the own key in use: the provider's own token
// counts, which the page adds up from the usage each reply carries. Nothing is
// estimated — a provider whose replies carry no usage is said to, and there is
// no line at all until own-key work has been done on this video.
function paintUsage(spend) {
  const el = $("byoUsage");
  if (!el) return;
  const s = state.engine === "byo" && spend ? spend : null;
  if (!s || !(s.reported > 0 || s.unreported > 0)) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  if (s.reported > 0) {
    const a = compactCount(s.in), b = compactCount(s.out);
    let text = tsub("popupUsage", [a, b], "本视频：输入 " + a + " · 输出 " + b + " token");
    if (s.unreported > 0) {
      const n = String(s.unreported);
      text += tsub("popupUsageSome", [n], "（另有 " + n + " 次请求这家没报用量）");
    }
    el.textContent = text;
  } else {
    el.textContent = t("popupUsageNone", "本视频：这家不随回复报告用量——去它的后台看");
  }
  el.hidden = false;
}
// 12345 → "12K" / "1.2万": short, and in the reader's own number words.
function compactCount(n) {
  let lang = "";
  try { lang = String(self.YTDS_I18N.effectiveLang() || "").replace("_", "-"); } catch (_e) { /* ignore */ }
  try {
    return new Intl.NumberFormat(lang || undefined,
      { notation: "compact", maximumFractionDigits: 1 }).format(Number(n) || 0);
  } catch (_e) {
    return String(Number(n) || 0);
  }
}

// The summary button appears only where its panel can open: a page with a
// player. Everything else about "can this be summarised" — a free engine, no
// key, a video with no caption track — is answered by the panel itself, in the
// player, so there is exactly one predicate and it lives with the feature.
function paintSumBtn(r) {
  const btn = $("sumOpen");
  if (btn) btn.hidden = !(r && r.ok && r.video);
}

async function paintEngineStatus() {
  const el = $("backendStatus");
  if (!el) return;
  el.hidden = true;
  el.classList.remove("warn");

  // Ask the page what it is BEFORE the status line's early returns. The
  // summary button answers one question — "does this page have a player" —
  // and that answer has nothing to do with how translation is going, but it
  // was being painted at the bottom of this function, past two returns. A
  // rate-limited engine or a failing own-key engine therefore made the button
  // vanish on a video where summarising still works, which is exactly when
  // someone reaches for it.
  const tab = await getActiveTab();
  // With a deadline. This ask now runs BEFORE the two lines that used to
  // return early, so a content script that is alive but busy — which never
  // calls back and never sets lastError — would hold the whole status line,
  // and the rate-limit warning that used to be painted without asking anyone
  // would stop appearing at all. 900ms: a tab that has not answered by then
  // has nothing to say that is worth the silence.
  const r = (tab && tab.id != null)
    ? await sendToTab(tab.id, { type: "engineStatus" }, 900)
    : null;
  if (r && r.ok) noteTabLang(r.lang);
  paintSumBtn(r);
  paintUsage(r && r.ok ? r.spend : null);

  const onByo = state.engine === "byo";
  let limited = false;
  let byoCode = "";
  try {
    if (chrome.storage.session) {
      // Each engine has its own gate; read the one that is actually serving.
      const gateKey = onByo ? "ytdsByoGate" : "ytdsGtxGate";
      const got = await chrome.storage.session.get([gateKey, "ytdsByoStatus"]);
      const g = got && got[gateKey];
      limited = !!(g && g.backoffMs > 0 && g.gateUntil > Date.now());
      const st = onByo && got && got.ytdsByoStatus;
      if (st && st.code) byoCode = st.code;
    }
  } catch (_e) { /* session storage unavailable — skip the limit line */ }
  if (limited) {
    el.textContent = t("backendStatusLimited",
      "翻译接口暂时限流，已自动放慢重试；已翻译的句子还在。");
    el.classList.add("warn");
    el.hidden = false;
    return;
  }

  // A failing BYO engine has to say so: unlike gtx it has no free fallback, so
  // staying quiet would just look like "the extension stopped translating".
  if (byoCode && !BYO_SETUP_CODES.has(byoCode)) {
    el.textContent = byoErrText(byoCode, activeProvider());
    if (BYO_FIX_ON_SETUP.has(byoCode)) {
      el.appendChild(document.createTextNode(" "));
      const go = document.createElement("button");
      go.type = "button";
      go.className = "link";
      // The same words as the panel's own way in, so the two doors to one
      // room are not two different names.
      go.textContent = t("popupByoConfigure", "配置…");
      go.addEventListener("click", () => openOptionsAt("#setup"));
      el.appendChild(go);
    }
    el.classList.add("warn");
    el.hidden = false;
    return;
  }

  if (!tab || tab.id == null) return;
  // Nothing answered, or a YouTube page with no player: the home page, search
  // results, a channel — and, right after an installation, a video tab that
  // was already open when the extension arrived. The popup used to say
  // nothing at all here, so someone who opened it on the wrong tab got a full
  // screen of settings and no hint that the thing they came for lives on a
  // video. One sentence, true of all three, and it names the way out of the
  // one that is not obvious.
  // `video === false` and not merely falsy: a reply that does not carry the
  // field at all comes from a content script of another version, mid-update,
  // and staying quiet there is what this line used to do everywhere.
  if (!r || !r.ok || r.video === false) {
    return;
  }

  // Own-key is chosen and there is nothing behind it yet. The panel below says
  // "DeepSeek — not set up · Configure…", which reads as a label on a setting;
  // what it does not say is that the setting is in force right now and nothing
  // will be translated while it stands. Own-key mode is not auto mode, so every
  // sentence below this point was skipped and the line simply went quiet on a
  // video — people pick this out of the dropdown to see what it is and go
  // back to the video waiting for subtitles.
  // After the wrong-tab sentence and before everything about THIS video:
  // someone standing on a channel page needs to be told where the subtitles
  // live first, and after that nothing below is true anyway while the engine
  // has nothing behind it. Not a warning, either — an empty field the reader
  // fills in one click is not a fault to file diagnostics about.
  if (onByo) {
    let keys = {}, okMap = {};
    try {
      const got = await chrome.storage.local.get({ byoKeys: {}, byoOk: {} });
      keys = (got && got.byoKeys) || {};
      okMap = (got && got.byoOk) || {};
    } catch (_e) { /* unreadable storage: fall through and stay quiet */ }
    if (!isByoSetUp(activeProvider(), keys, okMap)) {
      el.textContent = t("backendStatusByoUnset",
        "自带 Key 还没配置好，所以现在不会翻译。点下面的「配置…」把它设起来。");
      el.hidden = false;
      return;
    }
  }


  // The caption track itself is missing and the recovery loop is on it. This
  // outranks every note below: nothing about engines or languages is true of
  // a video whose track never arrived.
  if (r.trackWait) {
    el.textContent = t("statusTrackRetry",
      "字幕轨没拿到，正在自动重试；急的话刷新页面立即重来。");
    el.classList.add("warn");
    el.hidden = false;
    return;
  }

  if (r.same) {
    // The track already speaks the target language, so the overlay renders a
    // single line. Shown in EVERY engine mode (it answers "why is there only
    // one line?"), unlike the engine line below which is auto-mode-only.
    el.textContent = t("backendStatusSame", "本视频字幕已是译文语言，无需翻译。");
    el.hidden = false;
    return;
  }
  if (r.pool && (r.pool.model || r.pool.provider)) {
    const label = r.pool.model || r.pool.provider;
    const pct = Number(r.pool.coveragePct);
    if (r.pool.partial && pct > 0 && pct < 100) {
      el.textContent = tsub("backendStatusPoolPartial", [label, String(pct)],
        "本视频：部分共享 AI 译文（" + label + " · " + pct + "%），其余走当前引擎");
    } else {
      el.textContent = tsub("backendStatusPool", [label], "本视频：共享 AI 译文（" + label + "）");
    }
    el.hidden = false;
    return;
  }
  // "Smart sentences (Google)" with no explanation reads as a bug when the
  // user had YouTube's own translation yesterday — reported live in exactly
  // those words. When the reason is the rate limit on YouTube's endpoint, say
  // so. AFTER the same-language check: a video that needs no translation has
  // nothing "filled in", whatever the gate says. And not only for auto — the
  // user who explicitly chose YouTube's translation and is silently getting
  // Google instead is the one who most deserves the explanation.
  if (r.tlangLimited && r.engine === "gtx" &&
      (state.engine === "auto" || state.engine === "tlang")) {
    el.textContent = t("tlangLimitedNote",
      "YouTube 翻译暂时被限流，已用智能整句（Google）顶上；稍后会自动再试。");
    el.classList.add("warn");
    el.hidden = false;
    return;
  }

  // Own-key mode names the provider that is answering — the whole point of
  // choosing it is knowing it is in use.
  if (r.engine === "byo") {
    const p = self.YTDS_PROVIDERS && self.YTDS_PROVIDERS.get(r.provider);
    const name = (p && ((p.nameKey && t(p.nameKey, p.name)) || p.name)) || "";
    el.textContent = tsub("backendStatusByo", [name], "本视频：自带 Key（" + name + "）");
    el.hidden = false;
    return;
  }
  if (state.engine !== "auto") return;      // manual choice: stay quiet
  // The page waited for a track, re-pressed CC, and found no caption text on
  // screen either: say so, with a door to the About pane's "Something not working"
  // card. Not a warning — the diagnostics button is for faults, and a video
  // without captions is not one.
  if (!r.engine && r.noTrack && !r.trackWait) {
    el.textContent = t("backendStatusNoTrack", "这个视频没有找到字幕轨，所以什么都显示不了。") + " ";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "link";
    go.textContent = t("troubleTitle", "遇到问题");
    go.addEventListener("click", () => openOptionsAt("#about"));
    el.appendChild(go);
    el.hidden = false;
    return;
  }
  if (!r.engine) return;                    // no cues yet
  el.textContent = r.engine === "gtx"
    ? t("backendStatusGtx", "本视频：智能整句（Google）")
    : t("backendStatusTlang", "本视频：整轨翻译（YouTube）");
  el.hidden = false;
}

// ---- read-aloud status line --------------------------------------------------
// One quiet line under the engine status, only while the options-page switch is
// on: is a line sounding right now, which voice, and how this video went —
// skipped lines are the answer to "why did some stay silent". One snapshot per
// popup open; the counts are a hint, not a ledger.
async function refreshTtsStatus() {
  // The hint is (re)evaluated on every paint INCLUDING the early returns — a
  // hint left standing after the status row hid is the stale-row bug class.
  // Null hides it until fresh engine data proves it should show.
  paintCompleteHint(null);
  const el = $("ttsStatus");
  if (!el) return;
  el.hidden = true;
  if (!state.ttsEnabled || !ttsCardReady) return;
  const tab = await getActiveTab();
  if (!tab || tab.id == null) return;
  const r = await sendToTab(tab.id, { type: "engineStatus" });
  paintCompleteHint(r && r.ok ? r : null);
  if (!r || !r.ok || !r.tts) return;        // not a video page, or a stale script
  // From `state`, not a fresh read: a voice pick writes storage and refreshes
  // this line in the same breath, and a read racing that write would name the
  // voice the user just moved off. `state` is what the pick set.
  let voice = "";
  try {
    const p = self.YTDS_PROVIDERS && self.YTDS_PROVIDERS.tts.get(state.ttsProvider);
    // The engine falls back when a stored voice is not this provider's, so the
    // line must name the voice that will actually speak. When we cannot say
    // which that is, it names none: the family default is a guess, and for the
    // browser's own voices there is not even one to guess with — the engine
    // hands the line to whatever the system has picked, and no name here is
    // truer than the wrong name.
    const stored = state.ttsVoice || "";
    voice = ttsVoiceUsableHere(p, stored) ? stored : (p ? (p.defaultVoice || "") : stored);
  } catch (_e) { /* no voice shown, the line still counts */ }
  // A bare "skipped 2" reads as a fault. Most of the time it is not one — the
  // translation simply had not arrived for those lines yet, which is the
  // engine catching up, not failing. Say which it was.
  const why = skipWhyText(r.tts.skipWhy);
  const counts = (r.tts.skipped && why)
    ? tsub("ttsStatusCountsWhy",
        [String(r.tts.spoken), String(r.tts.skipped), why],
        "本视频 " + r.tts.spoken + " 句 · 跳过 " + r.tts.skipped + " 句（" + why + "）")
    : tsub("ttsStatusCounts",
        [String(r.tts.spoken), String(r.tts.skipped)],
        "本视频 " + r.tts.spoken + " 句 · 跳过 " + r.tts.skipped + " 句");
  // The engine said why: lead with the reason. A stored key is not a working
  // one (it is saved before the test runs), and since the popup can switch
  // provider by picking a voice, the settings page is no longer guaranteed to
  // have shown the user the failure.
  el.classList.toggle("err", !!r.tts.err && ttsCardSpeaks);
  if (r.tts.err && ttsCardSpeaks) {
    // …but keep the counts once anything has been read. The reason used to
    // appear only when NOTHING had ever spoken, so it could stand alone;
    // now it also covers a provider that worked and then stopped, and on that
    // video the lines that did play are still true — and one may be sounding
    // while the message is on screen. Dropping the counts there leaves a card
    // that says only "refused" over audio the reader can hear.
    // …and say where. The sentence names a button ("press Save and test")
    // that lives on the settings page; in this popup a reader looks around for
    // it and does not find it. The line has always BEEN the door — its title
    // and its chevron said so — but only to someone who already knew.
    const door = t("ttsOpenSettings", "朗读设置");
    el.textContent = (r.tts.spoken ? byoErrText(r.tts.err) + " · " + counts
      : byoErrText(r.tts.err)) + (door ? " · " + door : "");
    ttsStatusA11y(el);
    el.hidden = false;
    return;
  }
  // A provider that cannot sound is not "read-aloud on", and the voice it
  // would have used is the one belonging to the key that was just deleted:
  // the card said "Google cannot speak" at the top and "reading with Kore" at
  // the bottom, of the same provider, at the same moment. Only the counts are
  // still true there — and they are worth keeping, because they carry the
  // reason (see skipWhyText).
  if (!ttsCardSpeaks) {
    if (!r.tts.spoken && !r.tts.skipped) return;   // nothing true left to say
    el.textContent = counts;
    ttsStatusA11y(el);
    el.hidden = false;
    return;
  }
  const head = r.tts.speaking
    ? t("ttsStatusSpeaking", "朗读中")
    : t("ttsStatusOn", "朗读已开");
  // Half-width parens even in CJK: the voice name is a Latin token ("nova").
  el.textContent = head + (voice ? " (" + ttsVoiceLabel(voice) + ")" : "") + " · " + counts;
  ttsStatusA11y(el);
  el.hidden = false;
}

// The completeness switch's door. Shows only when THIS video at THIS speed is
// audibly cutting tails (over/spoken >= 15%, at least 6 cuts, 12 lines heard,
// rate >= 1.25) and the switch is off — the case where the reader does not
// know the cure exists (a hint rather than a changed default; the bar could sit
// anywhere in 15-25%). It shipped at 25% — a number from BEFORE
// the speech-rate slope landed beside it: post-slope a 2x video runs ~20-25%
// cut (measured 2026-09-01, 84% -> 25% on the same clip), so the door never
// opened. One tap flips the real setting;
// "never" is a permanent per-machine dismissal, matching its words.
function paintCompleteHint(r) {
  const row = $("ttsCompleteHint");
  if (!row) return;
  const t2 = r && r.tts;
  const want = !!(t2 && !state.ttsComplete && (t2.uRate || 0) >= 1.25 &&
    (t2.spoken || 0) >= 12 && (t2.over || 0) >= 6 &&
    t2.over / Math.max(1, t2.spoken) >= 0.15);
  if (!want) { row.hidden = true; return; }
  chrome.storage.local.get({ ytdsCompleteHintOff: 0 }, (got) => {
    if (got && got.ytdsCompleteHintOff) { row.hidden = true; return; }
    row.hidden = false;
  });
}

function initCompleteHint() {
  const on = $("ttsCompleteHintOn"), off = $("ttsCompleteHintOff"), row = $("ttsCompleteHint");
  if (!on || !off || !row) return;
  on.addEventListener("click", () => {
    // Direct write, not the debounced helper: the reader just chose, and the
    // running video should slow on its very next line.
    state.ttsComplete = true;
    chrome.storage.sync.set({ ttsComplete: true });
    row.hidden = true;
  });
  off.addEventListener("click", () => {
    chrome.storage.local.set({ ytdsCompleteHintOff: 1 });
    row.hidden = true;
  });
}

// Will the engine actually find this voice on THIS machine? For every provider
// but one that is a question about the name's shape and the language it
// carries. For the browser's own voices it is a question about the machine:
// ttsVoiceOwned says yes to any of them (providers.js explains why — the worker
// has no voice table), while ttsVoice rides storage.sync between machines, so
// the name may be one that only the other machine has. content.js looks it up
// for real and falls back to the system default when it is not there.
function ttsVoiceUsableHere(p, name) {
  const P2 = self.YTDS_PROVIDERS;
  if (!p || !name || !P2) return false;
  if (p.localVoices) {
    try {
      return P2.tts.localVoiceNames(window.speechSynthesis, state.targetLang)
        .indexOf(name) >= 0;
    } catch (_e) { return false; }
  }
  return P2.tts.voiceOwned(p, name) &&
    P2.tts.voiceAppliesTo(p, name, state.targetLang);
}

// The button carries a static aria-label ("read-aloud settings"), and an
// aria-label WINS over the text inside — so a screen reader announced the
// destination and never the status itself. Fold both together: what it says,
// then where it goes.
// Why lines were skipped, in words. Only two answers are worth a viewer's
// attention: the words were not translated yet (normal, it catches up), or
// the voice never made a sound (a fault, and the error line above already
// names it when the provider said why). Anything the engine reports that is
// neither leaves the count to stand on its own.
function skipWhyText(code) {
  if (code === "noText") return t("ttsSkipLate", "译文没赶上");
  if (code === "dead" || code === "decode" ||
      code === "neverBegan" || code === "nosynth" || code === "worker") {
    return t("ttsSkipSilent", "没出声");
  }
  // …and these never reached a provider at all: the extension stopped at its
  // own door. No key stored, no endpoint typed, no host permission, no model
  // — nothing left this machine, so "the provider refused those requests" is
  // a statement about someone else's server for a request that was never
  // sent. It is the same shape as the privacy sentence next door: an
  // assertion about a system we did not talk to. Measured 2026-09-03 with the
  // key deleted: zero synthesis requests, and the card said the provider had
  // refused three of them.
  if (code === "noKey" || code === "noProvider" || code === "noPerm" ||
      code === "badBaseUrl" || code === "noModel" || code === "noRegion") {
    return t("ttsSkipNotSet", "这台电脑上还没配好");
  }
  // Also refused at our own door, but not for want of setting up: this
  // provider has no voice for the language being read (Chirp 3 and Qwen-TTS
  // each speak a short list). Saying "not set up" would send someone to fix a
  // key that is fine, and saying the provider refused would be the same lie as
  // above — the request was never made.
  if (code === "unsupportedTarget") {
    return t("ttsSkipNoVoice", "这家没有这门语言的音色");
  }
  // One step further out than the two above: the request DID leave, and
  // nothing came back — no route, a blocked network, a local speech server
  // that is not listening, or the fifteen-second timeout on synthesis. Nobody
  // refused anything; there was no one on the other end to refuse. Reading
  // "the provider refused those requests" here sends someone to check a key
  // and an account that are both fine.
  if (code === "netfail") return t("ttsSkipNoNet", "连不上这家服务商");
  // Everything else is a provider's own refusal code (429, quota, auth…).
  // These used to map to the empty string, so the reader saw a bare
  // "skipped 40" with nothing to act on.
  if (code) return t("ttsSkipRefused", "服务商拒绝了请求");
  return "";
}

function ttsStatusA11y(el) {
  const dest = t("ttsOpenSettings", "朗读设置");
  el.setAttribute("aria-label", el.textContent + (dest ? " · " + dest : ""));
}

// ---- read-aloud card ---------------------------------------------------------
// The switch, both volumes and the voice are per-video decisions (the
// competitor ships all four in its popup too), so they live here at one hop;
// region, testing and adding providers stay on the options page behind the
// status button. Exactly one of the two head rows shows.

// Can this provider actually speak, right now, without visiting the settings
// page? A stored key is NOT enough: the key is saved before the test runs, so
// Azure can hold a key and still be missing the region that becomes its
// request host. Offering it would hand the user a switch that only produces
// silence. Same predicate as options.js's ttsReady — they must not drift.
// ("keyless" is the hook for the built-in speechSynthesis engine.)
const TTS_REGION_OK = /^[a-z0-9]{1,42}$/;      // mirrors background.js resolveTts
function ttsUsable(p, keys, region) {
  if (!p) return false;
  // Keyless means the browser speaks it, which is only true where the browser
  // actually can: no speechSynthesis, no offer.
  if (p.localVoices && !(typeof speechSynthesis !== "undefined")) return false;
  // The custom server is configured by its ADDRESS; an empty key is a valid
  // setup there (no Authorization header) — mirrors resolveTts. It has to be
  // an address the WORKER will accept, not merely a non-empty string: that is
  // the gate resolveTts and the settings page both apply, and asking a looser
  // question here painted the card as ready to speak over an address the
  // engine refuses, while the settings page said, on the same data, that
  // nothing had been typed yet.
  if (p.custom) return !!P.parseCustomBase(String(state.ttsBaseUrl || ""));
  if (!p.keyless && !(keys || {})[p.id]) return false;
  if (p.needsRegion && !TTS_REGION_OK.test(String(region || "").trim().toLowerCase())) {
    return false;
  }
  return true;
}

// Two storage reads deep, so a second call can land first. Only the newest
// paint is allowed to touch the DOM.
let ttsPaintGen = 0;
// What the card decided: a status line claiming "speaking" underneath a card
// that is offering "configure…" contradicts itself, and the card is the one
// holding the evidence (key, region, registry).
let ttsCardReady = false;
// …and whether the STORED provider can sound. The card's own line already
// explains a provider that cannot (see #ttsBroken); the engine's reply would
// otherwise add a second, differently worded explanation of the same thing —
// and byoErrNoKey's is "enter an API key first, then press Save and test",
// naming a button that lives on the settings page, not here.
let ttsCardSpeaks = true;
// Retry state for the local voice list, module-level so a repaint triggered by
// the retry itself does not start a second chain.
let localVoiceRetry = 0;
let localVoiceTimer = 0;

async function paintTtsCard() {
  let ready = false;
  let current = null;                // the provider actually in use
  let speaks = true;                 // …and whether it can sound, right now
  let muteWhy = "";                  // "noRegion" when a stored key only lacks its region
  let usable = [];                   // every provider that could speak right now
  const gen = ++ttsPaintGen;
  try {
    const got = await new Promise((res) =>
      chrome.storage.sync.get({ ttsProvider: "local-speech", ttsVoice: "", ttsRegion: "" }, res));
    const loc = await new Promise((res) =>
      chrome.storage.local.get({ ttsKeys: {} }, res));
    if (gen !== ttsPaintGen) return;  // a newer paint already answered
    const keys = (loc && loc.ttsKeys) || {};
    const reg = self.YTDS_PROVIDERS && self.YTDS_PROVIDERS.tts;
    if (reg) {
      // A stored key is not a provider that can be reached. The host is an
      // OPTIONAL permission, and the reader can take it back from Chrome's own
      // settings at any moment — after which every line fails with a
      // permission error this card never saw coming, while the menu goes on
      // offering the provider as if it were ready. Keyless providers ask for
      // no host, so there is nothing to have lost.
      const askHost = (p) => new Promise((res) => {
        let done = false;
        const fin = (ok) => { if (!done) { done = true; res(ok ? p : null); } };
        if (!ttsUsable(p, keys, got && got.ttsRegion)) return fin(false);
        if (p.keyless || !p.origin) return fin(true);
        try {
          // Chrome answers by callback or by promise depending on how it was
          // called; take whichever comes, and if neither can be had, keep the
          // provider — hiding a working one is the worse mistake.
          const r = chrome.permissions.contains({ origins: [p.origin + "/*"] },
            (ok) => fin(!chrome.runtime.lastError && !!ok));
          if (r && typeof r.then === "function") r.then((ok) => fin(!!ok), () => fin(true));
        } catch (_e) { fin(true); }
      });
      const withHost = await Promise.all(reg.list.map(askHost));
      if (gen !== ttsPaintGen) return;  // the extra round trip is a newer paint's chance
      usable = withHost.filter(Boolean);
      current = reg.get(got && got.ttsProvider);
      // The stored provider may have stopped being usable — a key cleared on
      // the settings page, an Azure region never filled in, or a machine that
      // simply never had the key (they live in storage.local; the provider
      // lives in sync, so a second computer arrives in exactly this state
      // without anyone having deleted anything).
      //
      // This card used to paint a keyless substitute in its place. Nothing
      // else agreed: resolveTts asks for the STORED provider and throws
      // noKey, the settings page locks its playback half, and the engine's
      // own reply reached this same card as "enter an API key first" — under
      // a line naming the browser's voices. Three faces, one of them a
      // promise nothing would keep. So the card names the provider the engine
      // will actually use, says it cannot speak, and offers the picker as the
      // fix — one hop, no page change, and the switch keeps meaning "I want
      // to hear this" rather than "this is available".
      speaks = !!current && usable.includes(current);
      // Azure with a key saved but no region is one field away from working;
      // "switch provider" would send that reader the wrong way.
      muteWhy = current && !speaks && current.needsRegion && keys[current.id] &&
        !TTS_REGION_OK.test(String((got && got.ttsRegion) || "").trim().toLowerCase()) ? "noRegion" : "";
      ready = !!current;
      if (ready) {
        // Read before painting: the picker is built in one pass and the recent
        // list is part of what it offers.
        const recents = await recentsRead(RECENT_VOICES);
        if (gen !== ttsPaintGen) return;
        if (current && !current.localVoices) {
          const hit = await cachedCatalog(voiceCatalogKind(current, state.targetLang), current.id);
          if (gen !== ttsPaintGen) return;
          if (hit && hit.items && hit.items.length) {
            cachedVoiceFirst[current.id] = hit.items[0];
            for (const k in (hit.names || {})) cachedVoiceNames[k] = hit.names[k];
          } else {
            delete cachedVoiceFirst[current.id];
          }
        }
        paintTtsVoicePick(usable, current, (got && got.ttsVoice) || "", recents, speaks);
      }
    }
  } catch (_e) { /* unconfigured is the safe face */ }
  if (gen !== ttsPaintGen) return;
  const was = ttsCardReady;
  const wasSpeaks = ttsCardSpeaks;
  ttsCardReady = ready;
  ttsCardSpeaks = speaks;
  $("ttsSetupRow").hidden = ready;
  $("ttsSwitchRow").hidden = !ready;
  $("ttsEnabledChk").checked = !!state.ttsEnabled;
  // Controls only while they would be audible: a knob for a switch that is
  // off promises something the off state cannot deliver.
  const live = ready && state.ttsEnabled;
  $("ttsVolRow").hidden = !live;
  $("ttsVol").value = state.ttsVolume;
  $("ttsVolV").textContent = state.ttsVolume + "%";
  $("ttsDuckRow").hidden = !live;
  $("ttsDuck").value = state.ttsDuckPct;
  $("ttsDuckV").textContent = state.ttsDuckPct + "%";
  $("ttsVoiceRow").hidden = !live;
  // Only while the switch is on: a reader who has not asked to hear anything
  // is not owed an explanation of why they cannot, and a line that shows up
  // uninvited on every open is nagging rather than answering.
  const broken = $("ttsBroken");
  if (broken) {
    const say = live && !speaks && current;
    broken.textContent = !say ? ""
      : muteWhy === "noRegion"
        ? t("ttsErrNoRegion", "先填你 Azure Key 所在的服务区域（如 eastus）再测通。") + " "
        : tsub("ttsProviderMute", [(current.shortKey && t(current.shortKey, current.short)) ||
            current.short || current.name],
          "$1$ 现在读不出声。在上面那一行换一家——浏览器自带的音色也在里面。");
    if (say && muteWhy === "noRegion") {
      // The field is on the settings page: hang the same door on it that the
      // status line carries, rather than telling the reader to go find it.
      const go = document.createElement("button");
      go.type = "button";
      go.className = "link";
      go.textContent = t("ttsOpenSettings", "朗读设置");
      go.addEventListener("click", () => openOptionsAt("#readaloud"));
      broken.appendChild(go);
    }
    broken.hidden = !say;
  }
  // Readiness just changed: the status line was drawn under the old answer.
  // …and so did "can the stored provider actually sound", which that line now
  // reads too: watching only `ready` left it saying "read-aloud on (Kore)"
  // under a card that had just started saying Google cannot speak. It also
  // starts out true, so a status refresh that lands before this paint finishes
  // would print that same sentence on the first open.
  if (was !== ready || wasSpeaks !== speaks) refreshTtsStatus();
}

// One dropdown, both dimensions: every voice of every provider that has its
// key, grouped per provider once there is more than one — choosing a voice is
// choosing its provider (values are "providerId|voice", never bare: voice
// names can repeat across providers).
// Cached human names & first discovered voice for dynamic account catalogues.
const cachedVoiceNames = Object.create(null);
const cachedVoiceFirst = Object.create(null);

function voiceCatalogKind(p, lang) {
  return p && p.voicesCrossLang ? "v" : "v " + (lang || "");
}

function ttsVoiceLabel(v) {
  if (cachedVoiceNames[v]) return cachedVoiceNames[v];
  try {
    return self.YTDS_PROVIDERS.tts.voiceLabel(v, (code) => {
      const info = self.YTDS_LANGS && self.YTDS_LANGS.get(code);
      return info ? info.native : "";
    }, (g) => (g === "f" ? t("ttsVoiceFemale", "女声") : t("ttsVoiceMale", "男声")));
  } catch (_e) { return v; }
}

// What the row and its menu are drawing, filled by the paint that already
// worked out which families can speak at all.
let ttsPick = { usable: [], current: null, voice: "", recents: [] };

// The voice this family is actually speaking with. A stored voice can belong
// to another machine (the choice syncs, the machine's voice list does not) or
// to a provider that stopped offering it — in both cases the family's own
// first voice is what will be heard, so it is what the row must name.
function voiceInUse(p, storedVoice, have) {
  if (!p) return "";
  if (storedVoice && ttsVoiceUsableHere(p, storedVoice)) return storedVoice;
  const list = have || familyVoices(p);
  return p.localVoices ? (list[0] || "") : (p.defaultVoice || list[0] || cachedVoiceFirst[p.id] || "");
}

// One family's own voices: the machine's list for the browser engine, what we
// ship for the rest. The fetched catalogue is added in the menu, which can
// afford to wait for storage; this one is called on every paint.
function familyVoices(p) {
  if (!p) return [];
  if (p.localVoices) {
    try {
      return self.YTDS_PROVIDERS.tts.localVoiceNames(
        window.speechSynthesis, state.targetLang) || [];
    } catch (_e) { return []; }
  }
  return (p.voices || []).filter((v) => ttsVoiceUsableHere(p, v));
}

// The machine answers late, and sometimes never announces it: getVoices() is
// empty until Chrome has built its table, and "voiceschanged" does not fire if
// the table was already built when we asked (polling was ruled out on the
// settings page for the same reason). So heal the paint rather than time the
// machine — whenever this row draws an empty local list, draw it again shortly.
function localVoiceLate() {
  if (localVoiceRetry >= 8) return;
  localVoiceRetry++;
  clearTimeout(localVoiceTimer);
  localVoiceTimer = setTimeout(paintTtsCard, 120 * localVoiceRetry);
}

// The row: mark, provider, voice — the shape the translation row has had all
// along. It carried both dimensions in a single dropdown until 2026-08-30,
// which meant every configured family's voices in one list and no way to
// browse ONE family without going to the settings page. Picking a voice still
// writes both keys; the provider simply has a control of its own now.
function paintTtsVoicePick(usable, current, storedVoice, recents, speaks) {
  const sel = $("ttsProviderPick");
  const btn = $("ttsVoiceBtn");
  const nameEl = $("ttsProviderName");
  const slot = $("ttsIcon");
  if (!sel || !btn) return;
  const have = familyVoices(current);
  if (current && current.localVoices) {
    if (have.length) localVoiceRetry = 0; else localVoiceLate();
  }
  const voice = voiceInUse(current, storedVoice, have);
  ttsPick = { usable: usable || [], current: current, voice: voice, recents: recents || [] };
  if (slot) {
    slot.textContent = "";
    if (self.YTDS_ICONS) slot.appendChild(self.YTDS_ICONS.iconFor(current));
  }
  const label = (p) => (p.shortKey && t(p.shortKey, p.short)) || p.short || p.name;
  // One family that can speak is not a choice to offer — the translation row
  // hides its picker the same way and says the name instead.
  // …but a provider that CANNOT speak needs the picker whatever the count:
  // it is the fix, and hiding it behind "there is only one other" leaves the
  // reader a static name and no way out of the state the card is describing.
  const many = (usable || []).length > 1 || speaks === false;
  sel.hidden = !many;
  if (nameEl) {
    nameEl.hidden = many;
    if (!many && current) { nameEl.textContent = label(current); nameEl.title = nameEl.textContent; }
  }
  // Rebuilt every paint, hidden or not: a family that stopped being usable —
  // a key cleared, a host permission taken back — must not be left behind in
  // the list as an option nobody can hear.
  sel.textContent = "";
  {
    // The dead one is listed too, and selected: `sel.value = current.id`
    // below has to find it, and a picker that silently shows someone else's
    // name is how this card got into trouble in the first place.
    const offer = (usable || []).slice();
    const dead = current && !offer.includes(current) ? current : null;
    if (dead) offer.unshift(dead);
    for (const p of offer) {
      const o = document.createElement("option");
      o.value = p.id;
      // Listed so the row can show what is SET, disabled so it is not
      // something being offered: the card names the provider the engine will
      // use, and every entry you can actually reach is one that can sound.
      if (p === dead) o.disabled = true;
      // Name only. The "best for Chinese" tag rides along on the settings
      // page and in the voice list, where there is room for it; in a picker
      // capped at half a 360px row it is what gets clipped — measured, and it
      // clips mid-word ("中文推"), which reads as a bug rather than a hint.
      o.textContent = label(p);
      sel.appendChild(o);
    }
    sel.value = current ? current.id : "";
    if (many) fitPickWidth(sel);
  }
  btn.textContent = "";
  const b = document.createElement("b");
  b.textContent = voice ? ttsVoiceLabel(voice) : t("popupVoiceNone", "未选音色");
  btn.appendChild(b);
  btn.title = b.textContent;
}

// The settings page can pull the ground out from under this card while it is
// open — clearing the key of the provider in use, or filling in the region that
// was missing. Without this the popup keeps offering a switch that can only
// produce silence (or keeps hiding one that would now work).
function initTtsWatch() {
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local") {
        if (changes.ttsKeys) paintTtsCard();
        return;
      }
      if (area !== "sync") return;
      let touched = false;
      // ttsBaseUrl belongs on this list for the same reason the other three
      // do: the settings page is where a custom server's address is typed, and
      // whether the card can offer the switch at all is decided from it. Left
      // off, the popup went on answering from the address it read when it
      // opened.
      for (const k of ["ttsProvider", "ttsVoice", "ttsRegion", "ttsBaseUrl"]) {
        if (!changes[k]) continue;
        state[k] = changes[k].newValue == null ? "" : String(changes[k].newValue);
        touched = true;
      }
      // The completeness switch can be flipped on the settings page while this
      // popup is open; the cut-hint reads it, so it must follow (and so must
      // the hint's own visibility, via the same repaint).
      if (changes.ttsComplete) {
        state.ttsComplete = !!changes.ttsComplete.newValue;
        touched = true;
      }
      if (touched) { paintTtsCard(); refreshTtsStatus(); }
    });
  } catch (_e) { /* without it the card is simply as stale as it used to be */ }
  // The browser's own engine is the default, and its voice table arrives
  // AFTER this page paints — the first synchronous getVoices() is empty in
  // every Chrome. Same reason as the settings page: without this the shipped
  // default has an empty voice menu here too.
  try {
    const synth = window.speechSynthesis;
    if (synth && typeof synth.addEventListener === "function") {
      synth.addEventListener("voiceschanged", () => { paintTtsCard(); });
    }
    // The event alone is not enough — it only comes if the table was NOT
    // already built when we asked. That half is handled where the list is
    // actually drawn (see the self-healing retry at the end of paintTtsVoices).
  } catch (_e) { /* an engine without the event simply paints once */ }
}

// ---- font picker -----------------------------------------------------------
// What the font dropdown offers: "System default", then the fonts the reader
// keeps (settings page, storage.local — per machine, because two computers
// share almost no fonts: a Mac and a Windows PC can have as few as 22 in
// common), and
// the stored value itself when it is neither. Every offered font is installed
// on THIS computer (chrome.fontSettings, read through fonts.js), and one that
// cannot draw the line it is being picked for is listed but disabled — the
// reader's rule: what can be picked must really draw this line. The
// original line's language comes from the tab (engineStatus.lang), the
// translation line's from the target language.
const FONT_MORE = "__more__";  // the dropdown's last row: the settings pane
const FONT_HIDDEN = "__hidden__";  // a disabled row: how many were left out on this line
let fontsInstalled = null;   // [{id, name}] or null while unread / unavailable
let fontKept = null;         // ids kept on the settings page; null = defaults
let fontListKnown = false;   // whether fontSettings gave the installed list
const fontGone = new Set();  // imports whose copy could not be read (deleted elsewhere)
let fontImportIds = [];      // fonts the reader imported: always on offer
let fontCov = null;          // {id: {lang: true|false|null}} from the probe
let tabLang = "";            // language of the current video's original line

function fontLangFor(line) {
  return line === "orig" ? tabLang : String(state.targetLang || "");
}

function keptFontIds() {
  const F = self.YTDS_FONTS;
  if (!F || !fontsInstalled) return [];
  const have = new Set(fontsInstalled.map((f) => f.id));
  let ids;
  if (Array.isArray(fontKept)) ids = fontKept.filter((id) => have.has(id));
  else {
    let ui = "";
    try { ui = self.YTDS_I18N.effectiveLang().replace("_", "-"); } catch (_e) { /* ignore */ }
    ids = F.defaults(fontsInstalled, [state.targetLang, ui, "en"]);
  }
  // An imported font is on offer for as long as it exists (settings page
  // keeps the same rule).
  for (const id of fontImportIds) if (ids.indexOf(id) < 0 && have.has(id)) ids.push(id);
  return ids;
}

// One measurement at a time (the tab's language, the kept list and the
// imports can all change while one runs; the last to finish must not
// overwrite a newer one).
let fontProbeChain = Promise.resolve();
function probeFonts() {
  const run = fontProbeChain.then(() => probeFontsNow());
  fontProbeChain = run.catch(() => {});
  return run;
}
async function probeFontsNow() {
  const F = self.YTDS_FONTS;
  if (!F || !fontsInstalled) return;
  const ids = keptFontIds();
  for (const v of [state.origFont, state.transFont]) {
    if (F.isFont(v) && ids.indexOf(F.idOf(v)) < 0) ids.push(F.idOf(v));
  }
  const langs = [tabLang, String(state.targetLang || "")].filter(Boolean);
  // A verdict is per font and language and does not go stale: the ones the
  // settings page (or an earlier open) already has are reused, and only
  // the rest are measured — seconds on a Windows machine otherwise.
  const cached = await new Promise((res) => {
    try { chrome.storage.local.get({ fontCov: null }, (g) => res(g && g.fontCov)); } catch (_e) { res(null); }
  });
  const cov = Object.create(null);
  const need = [];
  for (const id of ids) {
    cov[id] = Object.create(null);
    for (const l of langs) {
      const old = cached && cached.cov && cached.cov[l];
      if (old && id in old && old[id] !== null) cov[id][l] = old[id];
      else if (need.indexOf(id) < 0) need.push(id);
    }
  }
  if (need.length) {
    // An imported font is measured like the rest — the rule "cannot draw
    // this line, cannot be picked" has to hold for it too.
    const got = await Promise.all(need.filter((id) => F.isImport(id)).map((id) => F.ensureImported(document, id).then((ok) => [id, ok])));
    for (const [id, ok] of got) if (!ok) fontGone.add(id); else fontGone.delete(id);
    // The yield every dozen fonts is only taken when a progress callback is
    // given; without one the popup froze for the whole first-time probe.
    const r = await F.probe(need, langs, document, () => {});
    for (const id of need) for (const l of langs) if (!(l in cov[id])) cov[id][l] = r[id] ? r[id][l] : null;
    try {
      const out = Object.assign(Object.create(null), (cached && cached.cov) || {});
      for (const l of langs) {
        const m = Object.assign(Object.create(null), out[l] || {});
        for (const id of need) if (cov[id][l] !== null) m[id] = cov[id][l];
        out[l] = m;
      }
      chrome.storage.local.set({ fontCov: { cov: out } });
    } catch (_e) { /* ignore */ }
  }
  fontCov = cov;
  // null = the rulers were not ready, not an answer. One more try, a beat
  // later; until then nothing is disabled (an unknown is offered, not hidden).
  const unknown = ids.some((id) => langs.some((l) => fontCov[id] && fontCov[id][l] === null));
  if (!unknown) probeFonts.retried = false;   // a later run may need its one retry again
  if (unknown && !probeFonts.retried) {
    probeFonts.retried = true;
    setTimeout(() => probeFonts().then(paintFontOptions), 600);
  }
}

// Text is measured in the select's own font, on a canvas kept for it.
let fontFitCanvas = null;
function fontFitCtx(sel) {
  try {
    if (!fontFitCanvas) fontFitCanvas = document.createElement("canvas");
    const ctx = fontFitCanvas.getContext("2d");
    const cs = getComputedStyle(sel);
    ctx.font = cs.font || (cs.fontSize + " " + cs.fontFamily);
    return ctx;
  } catch (_e) { return null; }
}

function paintFontOptions() {
  const sel = $("lineFont");
  const F = self.YTDS_FONTS;
  if (!sel || !F) return;
  const cur = String(state[LINE[activeLine].font] || "system");
  const lang = fontLangFor(activeLine);
  sel.textContent = "";
  // A native option is clipped by the OS however it likes; a name too long
  // for the select's own width (an imported file's, say) is cut here, with
  // an ellipsis and its note kept whole, so the clip is ours.
  // The value in force is shown in the closed select beside its arrow; the
  // other rows only in the open list, which is at least the select's width.
  // The line-style card is folded on most opens, and a hidden select has
  // no width: measure against the popup's known inner width then, and the
  // list is painted again when the card unfolds (setLineFold).
  const width = sel.clientWidth || 300;
  const fit = (name, note, selected) => {
    const max = Math.max(120, width - (selected ? 44 : 12));
    const ctx = fontFitCtx(sel);
    const w = (s) => ctx.measureText(s).width;
    if (!ctx || w(name + note) <= max) return name + note;
    // The name is what the reader recognises: it keeps at least eight
    // characters or 45% of the room, whichever is more; a long note
    // (Russian, German) is cut before the name is squeezed below that.
    const floor = Math.min(w(name), Math.max(w(name.slice(0, 8) + "…"), max * 0.45));
    let n = note;
    while (n.length > 4 && floor + w(n) > max) n = n.slice(0, -2) + "…";
    let lo = 1, hi = name.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (w(name.slice(0, mid) + "…" + n) <= max) lo = mid; else hi = mid - 1;
    }
    return name.slice(0, lo) + "…" + n;
  };
  const add = (value, name, note, disabled) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = fit(name, note || "", value === cur);
    if (disabled) o.disabled = true;
    sel.appendChild(o);
  };
  add("system", t("fontSystem", "系统默认"), "", false);
  const ids = keptFontIds();
  // A font that cannot draw THIS line is not offered on this line — the
  // kept list serves both lines, and the Latin faces kept for English
  // originals are only noise on a Chinese translation. Two exceptions: the
  // value in force stays visible (disabled, with the reason), and one
  // closing row says how many were left out, so a font the reader just
  // added does not seem to have vanished. The other line offers them.
  let hidden = 0;
  for (const id of ids) {
    const value = F.valueOf(id);
    // An import whose copy is gone is not on this computer any more — said
    // so, rather than "cannot draw", which would send the reader looking
    // for another font when the file is what went missing.
    if (fontGone.has(id)) {
      if (value === cur) add(value, F.label(value, fontsInstalled, t), " · " + t("fontNotHere", "这台电脑上没有"), true);
      continue;
    }
    const can = lang && fontCov && fontCov[id] ? fontCov[id][lang] : null;
    if (can === false && value !== cur) { hidden++; continue; }
    const name = F.label(value, fontsInstalled, t);
    add(value, name, can === false ? " · " + t("fontNoGlyphs", "显示不了") : "", can === false);
  }
  if (hidden) {
    const row = tsub("fontHiddenRow", [String(hidden)], "另有 " + hidden + " 个显示不了");
    add(FONT_HIDDEN, row, "", true);
    sel.setAttribute("aria-description", row);   // a disabled row is skipped by some readers
  } else {
    sel.removeAttribute("aria-description");
  }
  if (cur !== "system" && !(F.isFont(cur) && ids.indexOf(F.idOf(cur)) >= 0)) {
    // The stored value is not on offer — one of the keys that shipped through
    // 3.6, or a font synced from a computer that has it. It stays selected
    // and labelled as itself, so the dropdown shows what is really in force.
    // …and it is judged like the others: not on this computer, or unable
    // to draw this line, it stays selected but cannot be picked again.
    let note = "", off = false;
    if (F.isFont(cur) && fontListKnown && !fontsInstalled.some((f) => f.id === F.idOf(cur))) {
      note = " · " + t("fontNotHere", "这台电脑上没有");
      off = true;
    } else if (F.isFont(cur) && lang && fontCov && fontCov[F.idOf(cur)] && fontCov[F.idOf(cur)][lang] === false) {
      note = " · " + t("fontNoGlyphs", "显示不了");
      off = true;
    }
    add(cur, F.label(cur, fontsInstalled, t), note, off);
  }
  // The way to the settings pane, as the language dropdown has: a last row,
  // not a new control.
  add(FONT_MORE, t("fontMoreRow", "管理字体…"), "", false);
  sel.value = cur;
}

// One load at a time: the settings page importing several files in a row
// fires several fontImports changes, and two loads racing would paint
// whichever finished last.
let fontLoadChain = Promise.resolve();
function loadFonts() {
  const run = fontLoadChain.then(() => loadFontsNow());
  fontLoadChain = run.catch(() => {});
  return run;
}
async function loadFontsNow() {
  const F = self.YTDS_FONTS;
  if (!F) return;
  const [installed, loc] = await Promise.all([
    F.list(),
    new Promise((res) => {
      try { chrome.storage.local.get({ fontKept: null, fontImports: [] }, (got) => res(got || {})); }
      catch (_e) { res({}); }
    })
  ]);
  // Imported fonts join the list as themselves and are measured like the
  // rest (their bytes are read once per open when no verdict is cached).
  const imports = Array.isArray(loc.fontImports) ? loc.fontImports : [];
  // The installed list may be unavailable (the browser refused fontSettings);
  // the reader's imports need no permission and are offered regardless.
  fontListKnown = !!installed;
  fontsInstalled = (installed || []).concat(imports.map((f) => ({ id: f.id, name: f.name })));
  fontKept = Array.isArray(loc.fontKept) ? loc.fontKept : null;
  fontImportIds = imports.map((f) => f.id);
  await probeFonts();
  paintFontOptions();
  paintPreview();                          // an imported face is only now registered
}

// The tab told us which language the original line is in (engineStatus).
function noteTabLang(lang) {
  const F = self.YTDS_FONTS;
  const v = F ? F.probeLang(lang) : String(lang || "");
  if (v === tabLang) return;
  tabLang = v;
  paintPreview();                        // the original line's language just became known
  probeFonts().then(paintFontOptions);
}

function initFontWatch() {
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && (changes.fontKept || changes.fontImports)) {
        if (changes.fontKept) fontKept = Array.isArray(changes.fontKept.newValue) ? changes.fontKept.newValue : null;
        if (changes.fontImports) { loadFonts(); return; }
        probeFonts().then(paintFontOptions);
      }
    });
  } catch (_e) { /* the picker is then as static as the page load left it */ }
}

// ---- line-style card fold ----------------------------------------------------
// Folded by default; opening it sticks (storage.local, per machine — screen
// habits are not preferences worth syncing). The ten controls then only occupy
// the popup for people actually styling their lines.
// A closed <select> changes value on every arrow key (Windows, Linux): a
// keyboard user stepping down the list would fall off its last row — the
// "manage…" row — straight into the settings page. While an arrow key is
// down, that row is put back without leaving; picking it from the open
// list (Enter) or with the mouse still goes.
function guardArrows(sel) {
  if (!sel) return;
  sel.addEventListener("keydown", (e) => {
    if (/^Arrow(Up|Down|Left|Right)$|^(Home|End|PageUp|PageDown)$/.test(e.key)) sel.dataset.arrowing = "1";
  });
  sel.addEventListener("keyup", () => { delete sel.dataset.arrowing; });
  sel.addEventListener("blur", () => { delete sel.dataset.arrowing; });
}
function arrowing(sel) { return !!(sel && sel.dataset && sel.dataset.arrowing); }

const CARD_FOLDS = {
  tts:    { card: "ttsCard",    head: "ttsFold",    body: "ttsBody",    key: "uiTtsOpen",    def: true },
  layout: { card: "layoutCard", head: "layoutFold", body: "layoutBody", key: "uiLayoutOpen", def: true },
  line:   { card: "lineCard",   head: "lineFold",   body: "lineBody",   key: "uiLineOpen",   def: true },
  export: { card: "exportCard", head: "exportFold", body: "exportBody", key: "uiExportOpen", def: false }
};

function setCardFold(id, open, persist) {
  const f = CARD_FOLDS[id];
  if (!f) return;
  const card = $(f.card), head = $(f.head), body = $(f.body);
  if (card) card.classList.toggle("open", !!open);
  if (head) head.setAttribute("aria-expanded", String(!!open));
  if (body) body.hidden = !open;
  if (id === "line" && open && $("lineFont")) paintFontOptions();   // names were cut against a hidden select
  if (persist) {
    try { chrome.storage.local.set({ [f.key]: !!open }); } catch (_e) { /* ignore */ }
  }
}

function setLineFold(open, persist) {
  setCardFold("line", open, persist);
}

function initCardFolds() {
  const defaults = {};
  for (const f of Object.values(CARD_FOLDS)) defaults[f.key] = f.def;
  try {
    chrome.storage.local.get(defaults, (got) => {
      for (const [id, f] of Object.entries(CARD_FOLDS)) {
        const open = got && (f.key in got) ? !!got[f.key] : f.def;
        setCardFold(id, open, false);
      }
    });
  } catch (_e) { /* keep markup defaults */ }
}

// ---- diagnostics ------------------------------------------------------------
// One click, one plain-text bundle: exactly the facts a "translations don't
// show up" report needs and that no user ever types by hand (store reviews
// prove it). Field names stay English — the reader is the developer; values
// may be anything. Nothing here needs a new permission: version and UA are
// local, gates come from session storage, and the page names itself through
// the content script because the popup deliberately cannot read tab.url.
// The bundle itself is built in diag.js, shared with the settings page. This
// file used to carry its own older copy — the one behind the button that only
// shows up when something is already wrong.
async function buildDiagnostics() {
  return self.YTDS_DIAG.build(state);
}

// Collecting takes up to the tab-query deadline, and the answer — success or
// failure — is a label swap. Three things were missing around that:
// the button stayed live while collecting, so a second press started a second
// collection and the two restore timers then fought over the label; the
// restore text was read off the button rather than from its key; and the
// failure branch set a label and scheduled nothing, so a refused clipboard
// left "copy failed" on a settings page that stays open for hours.
let diagBusy = false;
let diagRestore = 0;

async function onDiagCopy() {
  const btn = $("diagCopy");
  if (diagBusy) return;
  diagBusy = true;
  clearTimeout(diagRestore);
  if (btn) btn.disabled = true;
  const restoreIn = (ms) => {
    diagRestore = setTimeout(() => {
      if (!btn) return;
      btn.classList.remove("ok");
      btn.textContent = t("diagCopy", "复制诊断信息");
    }, ms);
  };
  try {
    const text = await buildDiagnostics();
    await navigator.clipboard.writeText(text);
    if (btn) {
      btn.classList.add("ok");
      btn.textContent = t("diagCopied", "已复制 — 直接粘贴进邮件或 issue");
      restoreIn(2200);
    }
  } catch (_e) {
    if (btn) {
      btn.textContent = t("diagCopyFail", "复制失败 — 请改用截图");
      restoreIn(2200);
    }
  } finally {
    diagBusy = false;
    if (btn) btn.disabled = false;
  }
}

// ---- BYO-key engine row ---------------------------------------------------
// Everything configurable about an own-key engine lives on the options page
// (options.js explains why — in short, a permission prompt can dismiss a popup
// and take the callback with it). The popup only reports what is set up and
// links there; it never reads or writes the key itself.
const P = self.YTDS_PROVIDERS;

function tsub(key, subs, fb) {
  try { return self.YTDS_I18N.get(key, subs) || fb; }
  catch (_e) { return fb; }
}

function activeProvider() {
  return (P && P.get(state.byoProvider)) || null;
}

// "Set up" means a saved key — except the custom endpoint, whose whole
// configuration may be just a base URL (a keyless local server), and the
// keyless presets (Ollama), where the only proof there is anything at that
// address is a passed Save-and-test (byoOk). Keys alone answered this until
// 2026-09-01: a tested Ollama was then offered nowhere — the menu skipped it,
// the panel row called it unconfigured, and the picker sat empty at full CSS
// width because its value matched no option.
// One function because two surfaces ask: the panel row says WHETHER, the status
// line says what FOLLOWS from it. A row calling a provider configured while the
// line above it says nothing is being translated is how a reader stops
// believing either of them.
function isByoSetUp(x, keys, okMap) {
  if (!x) return false;
  return !!(keys || {})[x.id] ||
    (x.custom && !!state.byoBaseUrl) ||
    (x.noKey && !!(okMap || {})[x.id]);
}

function byoErrText(code, provider) {
  return t(P ? P.errorKey(code, provider) : "byoErrFailed",
    t("byoErrFailed", "连接失败，稍后再试。"));
}

function paintByoPanel() {
  const panel = $("byoPanel");
  if (!panel) return;
  panel.hidden = state.engine !== "byo";
  if (panel.hidden) return;

  const p = activeProvider();
  // Same tile the options list draws, so the two surfaces agree visually.
  // Guarded: this is the popup's only dependency on provider-icons.js, and a
  // missing icon must never cost us the rest of the panel.
  const slot = $("byoIcon");
  slot.textContent = "";
  if (self.YTDS_ICONS) slot.appendChild(self.YTDS_ICONS.iconFor(p));

  const sum = $("byoSummary");
  const pick = $("byoPick");
  const notSet = t("popupByoNotSet", "还没配置");
  if (!p) {
    sum.textContent = notSet;
    sum.hidden = false;
    if (pick) pick.hidden = true;
    // No provider chosen at all — the factory state, and the state a reset
    // returns to. This return used to skip paintModelBtn, so a panel that had
    // once been configured kept the model button and its hidden 配置…: after a
    // reset the row said "not set up" and offered no way in. The status line
    // now points at that button by name, which makes its being there part of
    // what this branch has to guarantee.
    paintModelBtn(null);
    return;
  }
  // Short name here: at 360px the full "Alibaba 百炼 (Qwen / DeepSeek)" would
  // eat the model name, which is the part that changes.
  const label = (p.shortKey && t(p.shortKey, p.short)) || p.short || p.name;
  // Two different questions: which providers are set up (a saved key), and
  // which of those have actually answered a request (byoOk, written by the
  // settings page when a test passes). With more than one set up, switching
  // between them is a popup-sized job — going to the settings page to click a
  // name was both slower and, until this release, a way to end up on a
  // provider with no key at all.
  chrome.storage.local.get({ byoKeys: {}, byoOk: {} }, (got) => {
    const keys = (got && got.byoKeys) || {};
    const okMap = (got && got.byoOk) || {};
    const isSetUp = (x) => isByoSetUp(x, keys, okMap);
    const configured = (P ? P.list : []).filter(isSetUp);
    const model = state.byoModel || p.defaultModel || "";
    // The model used to be half of this line's text. It is now the row's own
    // control, because it is the part that changes — and the part a reader
    // compares against a bill or a doc.
    // Only an LLM has a model to name. DeepL is a translation API with one
    // endpoint and nothing to choose, and the row offered it "未选模型" —
    // a control for a question that provider does not have. The settings page
    // has always guarded this (paintModelRow returns for kind !== "llm"); the
    // popup did not.
    paintModelBtn(isSetUp(p) && p.kind === "llm" ? model : null);

    if (!pick || configured.length < 2) {
      if (pick) pick.hidden = true;
      sum.hidden = false;
      // "Untested" is said in the dropdown when two or more are configured, and
      // was silent for the reader with exactly one — who is the likeliest to be
      // looking at a key that has never answered anything.
      sum.textContent = !isSetUp(p) ? label + " — " + notSet
        : okMap[p.id] ? label
        : label + " · " + t("popupByoUntested", "未验证");
      sum.title = sum.textContent;
      return;
    }

    sum.hidden = true;
    pick.hidden = false;
    pick.dataset.value = p.id;
    const pickLabel = pick.querySelector(".byo-pick-label");
    const activeLabel = okMap[p.id] ? label : label + " · " + t("popupByoUntested", "未验证");
    if (pickLabel) pickLabel.textContent = activeLabel;
    else pick.textContent = activeLabel;
    pick.title = activeLabel;
    byoConfiguredCache = configured.map((x) => ({
      id: x.id,
      name: (x.shortKey && t(x.shortKey, x.short)) || x.short || x.name,
      ok: !!okMap[x.id]
    }));
  });
}

let byoConfiguredCache = [];

function fitPickWidth(sel) {
  if (!sel || sel.hidden) return;
  const label = (sel.options && sel.options[sel.selectedIndex] || {}).textContent || "";
  let w = 0;
  try {
    const cs = getComputedStyle(sel);
    const c = fitPickWidth.canvas || (fitPickWidth.canvas = document.createElement("canvas"));
    const ctx = c.getContext("2d");
    ctx.font = cs.fontStyle + " " + cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily;
    w = ctx.measureText(label).width;
  } catch (_e) { /* leave as-is */ }
  sel.style.width = w ? Math.ceil(w + 39) + "px" : "";
}

function providerMenuIsOpen() {
  const menu = $("byoProviderMenu");
  return !!(menu && !menu.hidden);
}

function closeProviderMenu() {
  const menu = $("byoProviderMenu");
  const btn = $("byoPick");
  if (menu) { menu.hidden = true; menu.textContent = ""; }
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function openProviderMenu() {
  const menu = $("byoProviderMenu");
  const btn = $("byoPick");
  if (!menu || !btn || byoConfiguredCache.length < 2) return;
  closeModelMenu();
  menu.textContent = "";
  for (const item of byoConfiguredCache) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "pmenu-item" + (item.id === state.byoProvider ? " on" : "");
    row.setAttribute("role", "menuitem");
    row.setAttribute("data-id", item.id);
    if (item.id === state.byoProvider) row.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = item.name;
    row.appendChild(label);
    if (!item.ok) {
      const tag = document.createElement("small");
      tag.className = "pmenu-tag";
      tag.textContent = t("popupByoUntested", "未验证");
      row.appendChild(tag);
    }
    row.addEventListener("click", () => selectProvider(item.id));
    menu.appendChild(row);
  }
  const sep = document.createElement("div");
  sep.className = "pmenu-sep";
  menu.appendChild(sep);
  const more = document.createElement("button");
  more.type = "button";
  more.className = "pmenu-item pmenu-more";
  more.setAttribute("role", "menuitem");
  const moreLabel = document.createElement("span");
  moreLabel.textContent = t("popupByoConfigure", "配置…");
  more.appendChild(moreLabel);
  more.addEventListener("click", () => openOptionsAt("#setup"));
  menu.appendChild(more);
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  const first = menu.querySelector(".pmenu-item.on") || menu.querySelector(".pmenu-item");
  if (first) first.focus();
}

// Switching providers here changes only which of the set-up ones is in use;
// keys, models and endpoints all stay where the settings page put them. The
// model follows its own provider (byoModelBy), so going back and forth does not
// quietly reset it to the default.
function selectProvider(id) {
  closeProviderMenu();
  closeModelMenu();
  const opener = $("byoPick");
  if (opener && !opener.hidden) opener.focus();
  if (!id || id === state.byoProvider) return;
  chrome.storage.sync.get({ byoModelBy: {} }, (got) => {
    const byProvider = (got && got.byoModelBy) || {};
    state.byoProvider = id;
    state.byoModel = byProvider[id] || "";
    chrome.storage.sync.set({ byoProvider: id, byoModel: state.byoModel });
    paintByoPanel();
  });
}

// The model gets its own full-width row beneath the provider row. Before
// anything is set up there is no model to name, and the panel says so instead.
function paintModelBtn(model) {
  const btn = $("byoModelBtn");
  const mRow = $("byoModelRow");
  const cfg = $("byoConfigure");
  const sum = $("byoSummary");
  const row = sum ? sum.parentElement : null;
  const shown = model !== null;
  if (mRow) mRow.hidden = !shown;
  if (btn) {
    btn.hidden = !shown;
    if (shown) {
      const name = model || t("popupModelNone", "未选模型");
      btn.textContent = "";
      const b = document.createElement("b");
      b.textContent = name;
      btn.appendChild(b);
      btn.title = name;
    }
  }
  // Until something is set up, "配置…" is the only way in and stays. After, the
  // way to the settings page rides each menu's last row.
  if (cfg) cfg.hidden = shown;
  if (row) row.classList.toggle("has-model", shown);
  if (!shown) closeModelMenu();
}

// ---- recent picks ----------------------------------------------------------
// Newest first, at most five, in storage.LOCAL — never sync. A recent entry
// names a provider whose key lives on THIS machine, so a synced list would
// offer the other machine models it has no key for. What deserves to travel is
// the choice in force, and that already rides sync.
const RECENT_MODELS = "byoModelRecents";
const RECENT_VOICES = "ttsVoiceRecents";
const RECENT_MAX = 5;

function recentsRead(store) {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ [store]: [] }, (got) => {
        const list = (got && got[store]) || [];
        resolve(Array.isArray(list)
          ? list.filter((x) => x && typeof x.p === "string" && typeof x.id === "string")
          : []);
      });
    } catch (_e) { resolve([]); }
  });
}

function recentsPush(store, providerId, id) {
  return recentsRead(store).then((was) => new Promise((resolve) => {
    const next = [{ p: providerId, id }]
      .concat(was.filter((x) => !(x.p === providerId && x.id === id)))
      .slice(0, RECENT_MAX);
    try { chrome.storage.local.set({ [store]: next }, () => resolve()); }
    catch (_e) { resolve(); }
  }));
}

// ---- the model menu --------------------------------------------------------
// Read-only by design. Everything it offers is already on this machine: the
// short list we ship, whatever the settings page fetched with this key, and
// what was picked recently. The popup never fetches — a request from a window
// that dies the moment focus leaves it reads as a broken extension, and a
// catalogue call on a paid key is not something to spend on a glance.
const MENU_MAX = 8;

function askWorker(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) =>
        resolve(chrome.runtime.lastError ? null : r));
    } catch (_e) { resolve(null); }
  });
}

// Which stored catalogue belongs to the endpoint and key in force. The worker
// answers with the endpoint and a one-way fingerprint of the key — this window,
// like the settings page, never holds a key value.
async function cachedCatalog(kind, providerId) {
  const tag = await askWorker({ type: "catalogTag",
    kind: kind === "m" ? "byo" : "tts", provider: providerId });
  const got = await new Promise((resolve) => {
    try { chrome.storage.local.get({ byoCatalogs: {} }, resolve); }
    catch (_e) { resolve(null); }
  });
  try {
    return self.YTDS_CATALOG.pick((got && got.byoCatalogs) || {},
      kind, providerId, tag);
  } catch (_e) { return null; }
}

async function modelMenuItems(p) {
  const current = state.byoModel || p.defaultModel || "";
  const out = [];
  const seen = new Set();
  const add = (id) => { if (id && !seen.has(id)) { seen.add(id); out.push(id); } };
  // The one in use goes first and is never left out. It may have been typed on
  // the settings page, fetched by a key this machine no longer has, or chosen
  // on another machine — the choice syncs, the catalogue does not — and a menu
  // that dropped it would read as the model having been unset.
  add(current);
  for (const r of await recentsRead(RECENT_MODELS)) if (r.p === p.id) add(r.id);
  (p.models || []).forEach(add);
  const hit = await cachedCatalog("m", p.id);
  if (hit) hit.items.forEach(add);
  return { items: out.slice(0, MENU_MAX), current, cached: !!hit };
}

let modelMenuGen = 0;

function modelMenuIsOpen() {
  const menu = $("byoModelMenu");
  return !!(menu && !menu.hidden);
}

function closeModelMenu() {
  const menu = $("byoModelMenu");
  const btn = $("byoModelBtn");
  if (menu) { menu.hidden = true; menu.textContent = ""; }
  if (btn) btn.setAttribute("aria-expanded", "false");
  modelMenuGen++;          // a build still in flight must not paint over this
}

async function openModelMenu() {
  const p = activeProvider();
  const menu = $("byoModelMenu");
  const btn = $("byoModelBtn");
  if (!p || !menu || !btn) return;
  closeProviderMenu();
  const gen = ++modelMenuGen;
  const { items, current, cached } = await modelMenuItems(p);
  if (gen !== modelMenuGen) return;   // a newer open, or a close, got here first
  if (activeProvider() !== p) return; // …or the row changed provider meanwhile
  menu.textContent = "";
  for (const id of items) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "pmenu-item" + (id === current ? " on" : "");
    row.setAttribute("role", "menuitem");
    if (id === current) row.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = id;
    row.appendChild(label);
    row.title = id;
    row.addEventListener("click", () => onPickModel(id));
    menu.appendChild(row);
  }
  const sep = document.createElement("div");
  sep.className = "pmenu-sep";
  menu.appendChild(sep);
  const more = document.createElement("button");
  more.type = "button";
  more.className = "pmenu-item pmenu-more";
  more.setAttribute("role", "menuitem");
  const moreLabel = document.createElement("span");
  // Nothing here but the model in use, and nothing fetched with this key: the
  // last row says what to do about that rather than reporting an empty list.
  moreLabel.textContent = (!cached && items.length < 2)
    ? t("popupModelFetch", "到设置页拉取模型")
    : t("popupModelMore", "更多模型…");
  more.appendChild(moreLabel);
  more.addEventListener("click", () => openOptionsAt("#setup"));
  menu.appendChild(more);
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  const first = menu.querySelector(".pmenu-item.on") || menu.querySelector(".pmenu-item");
  if (first) first.focus();
}

// Storage first, screen after: a click that lands outside an extension popup
// can close the whole window with it, and a switch that only reached the screen
// is a switch that did not happen. Both keys in one write — byoModel is what
// the worker reads next, byoModelBy is what brings this model back after a hop
// to another provider and back.
async function onPickModel(id) {
  const p = activeProvider();
  closeModelMenu();
  // The row that opened the menu takes the focus back. Hiding the element the
  // focus was inside drops it on <body>, which loses a keyboard reader their
  // place entirely.
  const opener = $("byoModelBtn");
  if (opener && !opener.hidden) opener.focus();
  if (!p || !id) return;
  if (id === (state.byoModel || p.defaultModel || "")) return;
  const got = await new Promise((resolve) => {
    try { chrome.storage.sync.get({ byoModelBy: {} }, resolve); }
    catch (_e) { resolve(null); }
  });
  // The provider picker is one click away from this menu, and this read has
  // just been to storage and back. If the reader switched providers in that
  // window, byoModel now belongs to the other one — writing ours over it would
  // leave the row naming a model that provider cannot use. The per-provider
  // memory is still worth keeping, so it is written either way, below.
  const stillOurs = state.byoProvider === p.id;
  const byProvider = Object.assign({}, (got && got.byoModelBy) || {});
  byProvider[p.id] = id;
  const write = stillOurs
    ? { byoModel: id, byoModelBy: byProvider }
    : { byoModelBy: byProvider };
  await new Promise((resolve) => {
    try { chrome.storage.sync.set(write, () => resolve()); }
    catch (_e) { resolve(); }
  });
  await recentsPush(RECENT_MODELS, p.id, id);
  if (!stillOurs) return;              // the row belongs to someone else now
  state.byoModel = id;
  paintByoPanel();
  // Lines already on screen keep the translation they were given: switching
  // model means "the part coming up is hard", not "buy the last twenty minutes
  // again". The next line out is the first one the new model sees.
  showModelMsg(tsub("popupModelSwitched", [id], "此后使用 " + id));
}

// ---- the voice menu -------------------------------------------------------
// Twin of the model menu, and for the same reason: one family at a time. The
// voice in use first, then what was picked lately, then the rest of that
// family — and the last row is the settings page, which is the only place that
// can fetch a language's full catalogue and play it before you commit.
//
// Not capped the way models are: a family's voices ARE this control's subject,
// the menu scrolls, and "the one I want is not here, so I have to go to the
// settings page" is exactly the complaint this row was rebuilt to answer.
const VOICE_MENU_MAX = 60;
let voiceMenuGen = 0;

async function voiceMenuItems(p) {
  const current = ttsPick.voice || "";
  const out = [];
  const seen = new Set();
  const names = Object.create(null);
  const add = (v) => { if (v && !seen.has(v)) { seen.add(v); out.push(v); } };
  add(current);
  for (const r of ttsPick.recents) {
    if (r.p === p.id && ttsVoiceUsableHere(p, r.id)) add(r.id);
  }
  familyVoices(p).forEach(add);
  // What this key fetched on the settings page. The machine's own voices are
  // never cached — they are asked for fresh, and they belong to this machine.
  if (!p.localVoices) {
    const hit = await cachedCatalog(voiceCatalogKind(p, state.targetLang), p.id);
    if (hit) {
      (hit.items || []).forEach((v) => {
        add(v);
        if (hit.names && hit.names[v]) {
          names[v] = hit.names[v];
          cachedVoiceNames[v] = hit.names[v];
        }
      });
    }
  }
  return { items: out.slice(0, VOICE_MENU_MAX), current, names };
}

function voiceMenuIsOpen() {
  const menu = $("ttsVoiceMenu");
  return !!(menu && !menu.hidden);
}

function closeVoiceMenu() {
  const menu = $("ttsVoiceMenu");
  const btn = $("ttsVoiceBtn");
  if (menu) { menu.hidden = true; menu.textContent = ""; }
  if (btn) btn.setAttribute("aria-expanded", "false");
  voiceMenuGen++;
}

async function openVoiceMenu() {
  const p = ttsPick.current;
  const menu = $("ttsVoiceMenu");
  const btn = $("ttsVoiceBtn");
  if (!p || !menu || !btn) return;
  const gen = ++voiceMenuGen;
  const { items, current, names } = await voiceMenuItems(p);
  if (gen !== voiceMenuGen) return;          // a newer open, or a close, won
  if (ttsPick.current !== p) return;         // …or the row changed family
  menu.textContent = "";
  for (const v of items) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "pmenu-item" + (v === current ? " on" : "");
    row.setAttribute("role", "menuitem");
    if (v === current) row.setAttribute("aria-current", "true");
    const label = document.createElement("span");
    label.textContent = names[v] || ttsVoiceLabel(v);
    row.appendChild(label);
    row.title = label.textContent;
    row.addEventListener("click", () => onPickVoice(v));
    menu.appendChild(row);
  }
  const sep = document.createElement("div");
  sep.className = "pmenu-sep";
  menu.appendChild(sep);
  const more = document.createElement("button");
  more.type = "button";
  more.className = "pmenu-item pmenu-more";
  more.setAttribute("role", "menuitem");
  const moreLabel = document.createElement("span");
  moreLabel.textContent = t("popupVoiceMore", "更多音色…");
  more.appendChild(moreLabel);
  more.addEventListener("click", () => openOptionsAt("#readaloud"));
  menu.appendChild(more);
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  const first = menu.querySelector(".pmenu-item.on") || menu.querySelector(".pmenu-item");
  if (first) first.focus();
}

// Both keys in one write, the way this control has always done it: a voice
// belongs to a family, so choosing one chooses the family too.
function onPickVoice(v) {
  const p = ttsPick.current;
  closeVoiceMenu();
  const btn = $("ttsVoiceBtn");
  if (btn) { try { btn.focus(); } catch (_e) { /* ignore */ } }
  if (!p || !v) return;
  state.ttsProvider = p.id;
  state.ttsVoice = v;
  ttsPick.voice = v;
  chrome.storage.sync.set({ ttsProvider: p.id, ttsVoice: v });
  recentsPush(RECENT_VOICES, p.id, v);
  paintTtsCard();
  refreshTtsStatus();
}

// Switching family: the voice has to come with it, because a voice name means
// nothing to another provider. The one this family was last heard with comes
// back (that is what the recent list is for); failing that, its own default.
function onPickTtsProvider() {
  const sel = $("ttsProviderPick");
  const p = self.YTDS_PROVIDERS && self.YTDS_PROVIDERS.tts.get(sel && sel.value);
  if (!p || (ttsPick.current && p.id === ttsPick.current.id)) return;
  closeVoiceMenu();
  const last = ttsPick.recents.find((r) => r.p === p.id && ttsVoiceUsableHere(p, r.id));
  const voice = (last && last.id) || voiceInUse(p, "");
  state.ttsProvider = p.id;
  state.ttsVoice = voice;
  chrome.storage.sync.set({ ttsProvider: p.id, ttsVoice: voice });
  if (voice) recentsPush(RECENT_VOICES, p.id, voice);
  paintTtsCard();
  refreshTtsStatus();
}

let modelMsgTimer = 0;

function showModelMsg(text) {
  const el = $("byoModelMsg");
  if (!el) return;
  el.textContent = text || "";
  el.hidden = !text;
  clearTimeout(modelMsgTimer);
  if (text) {
    modelMsgTimer = setTimeout(() => {
      el.hidden = true;
      el.textContent = "";
    }, 2600);
  }
}

// Opening the settings page is a module-level job: the model menu's last row
// leads there too, and that row is built long after the init closure has run.
// openOptionsPage() cannot carry a hash, so a request for one section opens the
// page by URL instead.
function openOptionsAt(hash) {
  try {
    if (typeof hash === "string" && hash) {
      chrome.tabs.create({ url: chrome.runtime.getURL("options.html") + hash });
    } else {
      chrome.runtime.openOptionsPage();
    }
  } catch (_e) { /* ignore */ }
  window.close();          // hand over to the tab instead of stacking UI
}

// 要念出来的那一路。和 #exportMsg 分开，因为那个每 700ms 就被重写一次。
// 同一句话不重复写：live region 只认「变了」，重复赋同样的值在有的读屏上
// 也会再念一遍。
let lastSpoken = "";
function announceExport(text) {
  const el = $("exportLive");
  if (!el) return;
  const say = String(text || "").trim();
  if (!say || say === lastSpoken) return;
  lastSpoken = say;
  el.textContent = say;
}

function showExportMsg(text, kind) {
  if (text && $("exportBody") && $("exportBody").hidden) setCardFold("export", true, false);
  const el = $("exportMsg");
  if (!el) return;
  el.textContent = text || "";
  el.classList.remove("ok", "err");
  if (kind) el.classList.add(kind);
  el.hidden = !text;
  // 成功和失败是转折，念。进度和倒计时的 kind 是 null —— 它们一分钟来八十次，
  // 正是不能念的那一类。
  if (kind === "ok" || kind === "err") announceExport(text);
}

// ---- export with the own-key engine ---------------------------------------
// Two things separate this from the free download: it spends the user's quota,
// and it sends the WHOLE track to their provider (playback only ever sends the
// sentences actually watched). Both are said out loud before anything is sent,
// and the run can be stopped while it works.
let exportByo = false;           // transient, like exportVariant — never stored
let exportPoll = null;           // progress poll while a download runs

function byoExportOffered() {
  return state.engine === "byo" && exportVariant !== "orig";
}

function paintExportEngine() {
  const row = $("exportByoRow");
  const note = $("exportEngineNote");
  if (!row || !note) return;
  const offered = byoExportOffered();
  // "Original only" has nothing to translate — the choice would be a no-op.
  if (!offered) exportByo = false;
  row.hidden = !offered;
  $("exportByo").checked = exportByo;
  note.hidden = !offered;
  note.textContent = exportByo
    ? t("exportByoNote", "整片字幕会交给你的服务商、用你的 Key 翻译，消耗额度；点导出后会先给出预估。")
    : t("exportUsesYouTube", "导出用的是 YouTube 自带的整轨翻译——免费，不消耗你的 API。");
  note.classList.toggle("warn", exportByo);
}

// The one panel whose whole job is to tell you what something will cost before
// you agree to it. It used to appear with no role, no name and no focus move:
// a keyboard user pressed Download, focus stayed on the button, and the
// estimate was announced to nobody. Escape now cancels it too — there was no
// keydown handler anywhere in this popup.
// The two opacity sliders run 0..1 and their badges read as a percentage, so
// a screen reader announced "0.6" beside a label that says 60%. One helper
// writes both, and the value a reader hears is the value on screen.
function setPct(id, v) {
  const pct = Math.round(v * 100) + "%";
  const badge = $(id + "V");
  if (badge) badge.textContent = pct;
  const input = $(id);
  if (input) input.setAttribute("aria-valuetext", pct);
}

function showConfirm(text) {
  $("exportConfirmText").textContent = text;
  $("exportConfirm").hidden = false;
  const go = $("exportGo");
  if (go) { try { go.focus(); } catch (_e) { /* ignore */ } }
}
// dismissed: the READER closed this — Escape, or the back link. Then focus
// belongs on the control that opened it, rather than falling to the top of the
// document. Most callers are not that: they close the panel because the
// estimate on it went stale (the engine changed, the variant changed, the
// own-key box was ticked), and the reader is still on the control they just
// used. Moving them off it mid-thought is the opposite of what putting focus
// back is for. The export path is not a dismissal either — it focuses the
// button it is about to disable, which drops focus to the body.
// Same contract as hideConfirm: dismissed = the reader backed out, so focus
// returns to the button that opened it.
function hideResetConfirm(dismissed) {
  const panel = $("resetConfirm");
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  if (!dismissed) return;
  const btn = $("reset");
  if (btn) { try { btn.focus(); } catch (_e) { /* ignore */ } }
}

function hideConfirm(dismissed) {
  const panel = $("exportConfirm");
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  if (!dismissed) return;
  const back = $("exportBtn");
  if (back && !back.disabled) { try { back.focus(); } catch (_e) { /* ignore */ } }
}

// Busy state covers both buttons: the export button says what is happening and
// the stop button appears only while there is something to stop.
function setExportBusy(on, canStop) {
  const btn = $("exportBtn");
  btn.disabled = on;
  btn.textContent = on
    ? t("exportWorking", "正在生成…")
    : t("exportSrt", "下载 SRT");
  const stop = $("exportStop");
  stop.hidden = !(on && canStop);
  stop.disabled = false;
  stop.textContent = t("exportStop", "停止");
}

function stopPoll() {
  if (exportPoll) { clearInterval(exportPoll); exportPoll = null; }
}

function startPoll(tabId) {
  stopPoll();
  exportPoll = setInterval(async () => {
    const s = await sendToTab(tabId, { type: "exportStatus" });
    if (!s || !s.ok) return;
    if (!s.running) { stopPoll(); return; }
    // Rate-limit waits get a live countdown — a frozen "generating…" over a
    // 2-minute gate reads as a hang. The seconds come from the
    // run's own waitUntil (whole-track gate) or the BYO lane's session gate.
    const waitUntil = Number(s.waitUntil) || 0;
    if (waitUntil > Date.now()) {
      const secs = Math.max(1, Math.ceil((waitUntil - Date.now()) / 1000));
      showExportMsg(tsub("exportWaiting", [String(secs)],
        "翻译接口正在限流，约 " + secs + " 秒后继续"), "warn");
      // 秒数每 0.7 秒变一次，但状态只转折了一次。念那一次，不念秒数。
      announceExport(t("exportWaitingLive", "翻译接口正在限流，请稍候"));
      return;
    }
    if (s.total > 0) {
      showExportMsg(tsub("exportProgress", [String(s.done), String(s.total)],
        "翻译中… " + s.done + "/" + s.total), null);
    }
  }, 700);
}

function exportErrText(resp) {
  if (resp.reason === "cancelled") return t("exportCancelled", "已取消导出。");
  if (resp.reason === "byofail") return byoErrText(resp.code || "failed", activeProvider());
  if (resp.reason === "same") return t("backendStatusSame", "本视频字幕已是译文语言，无需翻译。");
  if (resp.reason === "limited") {
    return t("exportLimited",
      "YouTube 暂时限制了整轨翻译，过一会儿再试。把「翻译引擎」切到「自带 Key」之后，导出卡片上会多一个勾选，可以绕开它。");
  }
  if (resp.reason === "notrans") {
    return t("exportNoTrans", "这个视频拿不到译文，试试「整轨翻译」或换个译文语言。");
  }
  return t("exportNoCues", "没有可下载的字幕，先播放几秒让字幕加载，再试一次。");
}

const NOT_YOUTUBE = () => t("exportNotYoutube", "请在 YouTube 视频页面使用导出。");

// The download itself. useByo has already been confirmed by the caller.
async function runExport(useByo) {
  hideConfirm();
  showExportMsg("", null);
  lastSpoken = "";                       // 新的一次导出，从头开始报
  announceExport(t("exportWorking", "正在生成…"));
  setExportBusy(true, useByo);
  let tabId = null;
  try {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) { showExportMsg(NOT_YOUTUBE(), "err"); return; }
    tabId = tab.id;
    // Both paths poll now: the whole-track path can sit inside a rate-limit
    // wait, and a wait without a countdown or a stop button reads as a hang.
    startPoll(tabId);
    setExportBusy(true, true);
    const resp = await sendToTab(tabId, {
      type: "exportSrt", variant: exportVariant, byo: !!useByo
    });
    if (resp == null) {
      showExportMsg(NOT_YOUTUBE(), "err");
    } else if (resp.ok) {
      let msg = t("exportDone", "已下载字幕") + " (" + (resp.count || 0) + ")";
      // A partial fall back to YouTube's lines changes what is in the file, so
      // it is reported rather than quietly accepted.
      if (resp.failedChunks) {
        msg += " · " + tsub("exportPartial", [String(resp.failedChunks)],
          resp.failedChunks + " 段回落到 YouTube 译文");
      }
      showExportMsg(msg, "ok");
    } else {
      showExportMsg(exportErrText(resp), "err");
    }
  } catch (_e) {
    showExportMsg(t("exportFailed", "导出失败，刷新页面后重试。"), "err");
  } finally {
    stopPoll();
    setExportBusy(false, false);
  }
}

async function onExportClick() {
  hideResetConfirm(false);                         // one question at a time (the reset panel closes ours)
  hideConfirm();
  if (!byoExportOffered() || !exportByo) return runExport(false);

  // Price it first: the estimate is the whole point of the confirmation.
  showExportMsg("", null);
  setExportBusy(true, false);
  try {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) { showExportMsg(NOT_YOUTUBE(), "err"); return; }
    const plan = await sendToTab(tab.id, { type: "exportPlan" });
    if (plan == null) { showExportMsg(NOT_YOUTUBE(), "err"); return; }
    if (!plan.ok) { showExportMsg(exportErrText(plan), "err"); return; }
    // Everything already translated while watching: nothing leaves the browser
    // and nothing is spent, so there is nothing to confirm.
    if (!plan.requests) { setExportBusy(false, false); return runExport(true); }
    const p = activeProvider();
    // Through the shortKey like every other place a short name is shown: the
    // bare `p.short` put 「百炼」 into nineteen locales' confirm sentence.
    const name = (p && ((p.shortKey && t(p.shortKey, p.short)) || p.short || p.name)) || "";
    showConfirm(tsub("exportConfirm",
      [name, String(plan.lines), String(plan.requests)],
      "将用「" + name + "」翻译 " + plan.lines + " 条字幕，约 " + plan.requests +
      " 次请求，消耗你的 API 额度。整片字幕会离开浏览器发给该服务商——播放时只发送你看过的片段。"));
  } catch (_e) {
    showExportMsg(t("exportFailed", "导出失败，刷新页面后重试。"), "err");
  } finally {
    setExportBusy(false, false);
  }
}

async function onExportStop() {
  const stop = $("exportStop");
  stop.disabled = true;
  stop.textContent = t("exportStopping", "正在停止…");
  const tab = await getActiveTab();
  if (tab && tab.id != null) await sendToTab(tab.id, { type: "exportCancel" });
}

// A popup that was closed while a download ran must re-attach to it, not offer
// to start a second one. Also picks up the result of a run that finished while
// the popup was shut.
async function resumeExport() {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) return;
  const s = await sendToTab(tab.id, { type: "exportStatus" });
  if (!s || !s.ok) return;
  if (s.running) {
    setExportBusy(true, true);
    showExportMsg(tsub("exportProgress", [String(s.done), String(s.total)],
      "翻译中… " + s.done + "/" + s.total), null);
    startPoll(tab.id);
    return;
  }
  // Stale results are worse than none: a line from ten minutes ago reads as if
  // it described the click just made.
  const r = s.result;
  if (!r || !r.ts || Date.now() - r.ts > 60000) return;
  if (r.ok) {
    showExportMsg(t("exportDone", "已下载字幕") + " (" + (r.count || 0) + ")", "ok");
  } else {
    showExportMsg(exportErrText(r), "err");
  }
}

// ---- per-line tab editor -------------------------------------------------
// 一组 role="tablist" 的键盘约定：Tab 进出这一组，方向键在组内走，
// Home / End 跳两端。声明了 role 却不接键，是对读屏许一个做不到的承诺：
// 它会念「这是一组标签」，而方向键什么都不会发生。
//
// roving tabindex（只有当前那个 tabindex=0）是规范里配套的另一半，这里
// **不做**：这两组标签都只有可见的两三项到十几项，Tab 逐个走过去并不难受，
// 而 roving 会让「Tab 进来落在哪一个」变成一件要维护的状态。先补方向键，
// 那是缺了就骗人的一半。
// options.js 里有一份逐字相同的，改这里记得改那边。
function wireTablistKeys(listEl, tabSelector) {
  if (!listEl) return;
  listEl.addEventListener("keydown", (e) => {
    const keys = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"];
    if (keys.indexOf(e.key) < 0) return;
    const tabs = [...listEl.querySelectorAll(tabSelector)]
      .filter((el) => !el.disabled && el.offsetParent !== null);
    if (tabs.length < 2) return;
    const at = tabs.indexOf(document.activeElement);
    if (at < 0) return;                       // 焦点不在这一组里，不抢键
    e.preventDefault();
    let to = at;
    if (e.key === "Home") to = 0;
    else if (e.key === "End") to = tabs.length - 1;
    else if (e.key === "ArrowRight" || e.key === "ArrowDown") to = (at + 1) % tabs.length;
    else to = (at - 1 + tabs.length) % tabs.length;
    try { tabs[to].focus(); } catch (_e) { /* ignore */ }
  });
}

function bindLineControls() {
  const m = LINE[activeLine];
  $("lineShowLabel").textContent =
    t("lineShow", activeLine === "trans" ? "显示译文" : "显示原文");
  $("lineShow").checked = !!state[m.show];
  paintFontOptions();
  $("lineSize").value = state[m.size];
  $("lineSizeV").textContent = state[m.size] + "px";
  $("lineColor").value = state[m.color];
  $("lineBg").value = state[m.bg];
  $("lineStroke").value = state[m.stroke];
  $("lineBgOpacity").value = state[m.bgOpacity];
  setPct("lineBgOpacity", state[m.bgOpacity]);
  $("lineStrokeOpacity").value = state[m.strokeOpacity];
  setPct("lineStrokeOpacity", state[m.strokeOpacity]);

  let activeTabId = "";
  document.querySelectorAll("#lineTabs .tab").forEach((b) => {
    const on = b.dataset.line === activeLine;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on)); // expose tab state to screen readers
    if (on) activeTabId = b.id;
  });
  // point the panel at whichever tab is now active
  const panel = $("lineEditor");
  if (panel && activeTabId) panel.setAttribute("aria-labelledby", activeTabId);
}

// ---- bind whole UI from state -------------------------------------------
function paintHandleHint() {
  const hint = $("posHintText"), sep = $("posHintSep"), tryBtn = $("tryDrag");
  if (!hint) return;
  const hidden = !!state.hideHandle;
  if (hidden) clearTimeout(posHintTimer);
  if (sep) sep.hidden = hidden;
  if (tryBtn) tryBtn.hidden = hidden;
  hint.textContent = hidden
    ? t("posHintHidden", "拖动手柄已隐藏，可在此切换或重置位置")
    : t("posHint", "也可直接在视频上拖动字幕框");
}

function paintLayoutMoreCount() {
  const badge = $("layoutMoreCount");
  if (!badge) return;
  const n = (state.scaleWithPlayer ? 1 : 0) + (state.lockCenterX ? 1 : 0) + (state.hideHandle ? 1 : 0);
  badge.textContent = String(n);
  badge.hidden = n === 0;
}

function initLayoutMoreFold() {
  const btn = $("layoutMoreBtn"), body = $("layoutMoreBody");
  if (!btn || !body) return;
  const apply = (open) => {
    btn.classList.toggle("open", open);
    btn.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
  };
  apply(false);
  try {
    chrome.storage.local.get({ uiLayoutMoreOpen: false }, (got) => {
      if (got && got.uiLayoutMoreOpen === true) apply(true);
    });
  } catch (_e) { /* ignore */ }
  btn.addEventListener("click", () => {
    const open = body.hidden;
    apply(open);
    try { chrome.storage.local.set({ uiLayoutMoreOpen: open }); } catch (_e) { /* ignore */ }
  });
}

let freeNoteDismissed = null;

function paintFreeNote() {
  const el = $("backendFreeNote");
  if (!el) return;
  el.hidden = (freeNoteDismissed !== false) || state.engine === "byo";
}

function initFreeNote() {
  const dismiss = $("backendFreeDismiss");
  if (dismiss) {
    dismiss.addEventListener("click", () => {
      freeNoteDismissed = true;
      try { chrome.storage.local.set({ ytdsFreeNoteOff: 1 }); } catch (_e) { /* ignore */ }
      paintFreeNote();
    });
  }
  try {
    chrome.storage.local.get({ ytdsFreeNoteOff: 0 }, (got) => {
      freeNoteDismissed = !!(got && got.ytdsFreeNoteOff);
      paintFreeNote();
    });
  } catch (_e) {
    freeNoteDismissed = false;
    paintFreeNote();
  }
}

function bindUI() {
  $("enabled").checked = state.enabled;
  $("updateNotes").checked = !!state.updateNotes;
  $("scaleWithPlayer").checked = !!state.scaleWithPlayer;
  $("lockCenterX").checked = !!state.lockCenterX;
  $("hideHandle").checked = !!state.hideHandle;
  $("selectText").checked = !!state.selectText;
  paintLayoutMoreCount();
  paintHandleHint();
  paintLangs();
  $("backend").value = state.engine;
  $("backendGtxHint").hidden = state.engine !== "gtx";
  paintFreeNote();
  paintExportEngine();
  $("rowGap").value = state.rowGap;
  $("rowGapV").textContent = state.rowGap + "px";
  paintSegs();
  paintExportSeg();
  bindLineControls();
  paintPreview();
  // Last on purpose: it is the only part of the paint that depends on another
  // script, so if it ever throws the rest of the popup is already drawn.
  paintByoPanel();
  paintReviewPrompt();
}

// ---- wire events ---------------------------------------------------------
let posHintTimer = 0;

function wire() {
  wireTablistKeys(document.getElementById("lineTabs"), ".tab");
  $("enabled").addEventListener("change", (e) => setKey("enabled", e.target.checked));
  $("diagCopy").addEventListener("click", onDiagCopy);
  $("updateNotes").addEventListener("change", (e) => setKey("updateNotes", e.target.checked));
  $("scaleWithPlayer").addEventListener("change", (e) => {
    const on = e.target.checked;
    setKey("scaleWithPlayer", on);
    paintLayoutMoreCount();
    if (!on) {
      try { chrome.storage.local.set({ scaleBaseW: 0, scaleBaseH: 0 }); } catch (_e) { /* ignore */ }
    }
  });
  $("lockCenterX").addEventListener("change", (e) => {
    setKey("lockCenterX", e.target.checked);
    paintLayoutMoreCount();
  });
  $("hideHandle").addEventListener("change", (e) => {
    setKey("hideHandle", e.target.checked);
    paintLayoutMoreCount();
    paintHandleHint();
  });
  $("selectText").addEventListener("change", (e) => setKey("selectText", e.target.checked));
  $("targetLang").addEventListener("change", (e) => {
    if (e.target.value === MANAGE) {
      e.target.value = state.targetLang;   // put it back before leaving
      if (!arrowing(e.target)) openOptionsAt("#langs");
      return;
    }
    setKey("targetLang", e.target.value);
    probeFonts().then(paintFontOptions);   // the translation line's language just changed
  });
  guardArrows($("targetLang"));

  // backend info tooltip
  $("sumOpen").addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) return;
    await sendToTab(tab.id, { type: "openSummary" }, 800);
    // The panel opens inside the player, and a 360px popup sits on top of it.
    window.close();
  });

  $("backendInfo").addEventListener("click", () => {
    const tip = $("backendTip");
    const open = tip.hidden;
    tip.hidden = !open;
    $("backendInfo").setAttribute("aria-expanded", String(open));
  });
  const freeCta = $("backendFreeCta");
  if (freeCta) freeCta.addEventListener("click", () => openOptionsAt("#setup"));
  const poolCta = $("backendPoolCta");
  if (poolCta) poolCta.addEventListener("click", () => openOptionsAt("#pool"));
  // Escape closes it too, the way it closes the two inline menus, and gives
  // the button its focus back so the keyboard is not left in a closed box.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const tip = $("backendTip");
    if (!tip || tip.hidden) return;
    tip.hidden = true;
    $("backendInfo").setAttribute("aria-expanded", "false");
    $("backendInfo").focus();
  });

  // engine select: write the v3.4 key AND mirror the legacy one, in a single
  // set() so content.js sees one change event (one re-cue, not two).
  $("backend").addEventListener("change", (e) => {
    const v = e.target.value;
    state.engine = v;
    // Legacy mirror for pre-3.4 devices: they cannot do "byo", and the closest
    // thing they understand is client-side translation, i.e. gtx.
    state.backend = (v === "gtx" || v === "byo") ? "gtx" : "tlang";
    chrome.storage.sync.set({ engine: state.engine, backend: state.backend });
    $("backendGtxHint").hidden = v !== "gtx";
    paintFreeNote();
    paintByoPanel();
    // The export card is derived from the engine too, and it was drawn once at
    // boot. Switching engines inside the popup therefore left it describing the
    // engine that used to be selected: the own-key download unreachable after
    // switching to it, and — worse — a warning about spending your own quota
    // standing over a download that had just become free. A note about money
    // and about where the whole track gets sent is the last thing that may go
    // stale while the user is looking at it.
    paintExportEngine();
    // An estimate on screen was calculated for the old engine. It is not an
    // answer to the question the card now asks.
    hideConfirm();
    refreshEngineStatus();
  });

  // ---- the settings page -------------------------------------------------
  // Two ways in, and the header gear is the one that always exists: the BYO row
  // only appears once the own-key engine is chosen, which used to leave Getting
  // started and About unreachable for everyone on the default engine.
  // The opener lives at module level (openOptionsAt) because four painters
  // outside this function build doors of their own — the About door on the
  // no-track line, the read-aloud pane's, the model menu's last row. There
  // used to be a `toOptions` alias declared here and called from all of them:
  // inside this function it worked, and every button written elsewhere threw
  // ReferenceError the moment it was pressed. Nothing caught it because the
  // assertions checked that those buttons EXISTED. Call the real name.
  // Bare handlers: a click event as the first argument must not be mistaken
  // for a hash.
  const openTourBtn = $("openTour");
  if (openTourBtn) {
    openTourBtn.addEventListener("click", () => openPopupTour(true));
  }
  wirePopupTour();
  $("openOptions").addEventListener("click", () => openOptionsAt());
  // …and this one names its pane. Without the hash it calls openOptionsPage(),
  // which FOCUSES a settings tab that is already open — leaving the reader on
  // whichever pane they last used (fonts, About) after pressing Configure on
  // the translation card.
  $("byoConfigure").addEventListener("click", () => openOptionsAt("#setup"));
  const pick = $("byoPick");
  if (pick) {
    pick.addEventListener("click", () => {
      if (providerMenuIsOpen()) { closeProviderMenu(); pick.focus(); }
      else openProviderMenu();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (!providerMenuIsOpen()) return;
    if (e.key === "Escape") {
      closeProviderMenu();
      if (pick) pick.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.prototype.slice.call(
      $("byoProviderMenu").querySelectorAll(".pmenu-item"));
    if (!rows.length) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1)
      : (at + step + rows.length) % rows.length;
    rows[next].focus();
  });
  document.addEventListener("click", (e) => {
    if (!providerMenuIsOpen()) return;
    const menu = $("byoProviderMenu");
    if (menu && menu.contains(e.target)) return;
    if (pick && pick.contains(e.target)) return;
    closeProviderMenu();
  });

  // ---- the model menu ----
  // The row is the entry — status is the door. One hit area,
  // one menu, and the settings page on its last row.
  const modelBtn = $("byoModelBtn");
  if (modelBtn) {
    modelBtn.addEventListener("click", () => {
      if (modelMenuIsOpen()) { closeModelMenu(); modelBtn.focus(); }
      else openModelMenu();
    });
  }
  // The voice menu is the same layer over a different row, so it gets the same
  // two rules: arrows walk it, Escape gives the button back its focus.
  const voiceBtn = $("ttsVoiceBtn");
  document.addEventListener("keydown", (e) => {
    if (!voiceMenuIsOpen()) return;
    if (e.key === "Escape") {
      closeVoiceMenu();
      if (voiceBtn) voiceBtn.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.prototype.slice.call(
      $("ttsVoiceMenu").querySelectorAll(".pmenu-item"));
    if (!rows.length) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1)
      : (at + step + rows.length) % rows.length;
    rows[next].focus();
  });
  document.addEventListener("click", (e) => {
    if (!voiceMenuIsOpen()) return;
    const menu = $("ttsVoiceMenu");
    if (menu && menu.contains(e.target)) return;
    if (voiceBtn && voiceBtn.contains(e.target)) return;
    closeVoiceMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (!modelMenuIsOpen()) return;
    if (e.key === "Escape") {
      closeModelMenu();
      if (modelBtn) modelBtn.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.prototype.slice.call(
      $("byoModelMenu").querySelectorAll(".pmenu-item"));
    if (!rows.length) return;
    e.preventDefault();
    const at = rows.indexOf(document.activeElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = at < 0 ? (step > 0 ? 0 : rows.length - 1)
      : (at + step + rows.length) % rows.length;
    rows[next].focus();
  });
  // Anywhere else closes it: this is a layer over one row, not a mode. The
  // click that opened it is excluded by the two contains() checks.
  document.addEventListener("click", (e) => {
    if (!modelMenuIsOpen()) return;
    const menu = $("byoModelMenu");
    if (menu && menu.contains(e.target)) return;
    if (modelBtn && modelBtn.contains(e.target)) return;
    closeModelMenu();
  });

  // ---- read-aloud card ---
  // Both doors land on the read-aloud pane: the empty state to set it up, the
  // status line for the low-frequency knobs (voice, region, ducking).
  $("ttsConfigure").addEventListener("click", () => openOptionsAt("#readaloud"));
  $("ttsStatus").addEventListener("click", () => openOptionsAt("#readaloud"));
  $("ttsEnabledChk").addEventListener("change", (e) => {
    setKey("ttsEnabled", e.target.checked);
    paintTtsCard();                // the volume row follows the switch
    refreshTtsStatus();            // and the status line follows both
  });
  $("ttsVol").addEventListener("input", (e) => {
    $("ttsVolV").textContent = e.target.value + "%";
    setKey("ttsVolume", +e.target.value);   // content.js re-levels a playing line
  });
  $("ttsDuck").addEventListener("input", (e) => {
    $("ttsDuckV").textContent = e.target.value + "%";
    setKey("ttsDuckPct", +e.target.value);  // rides the next duck message
  });
  // One change, both keys, one write: the engine reads them together and the
  // options page follows through its storage listener.
  $("ttsProviderPick").addEventListener("change", onPickTtsProvider);
  $("ttsVoiceBtn").addEventListener("click", () => {
    if (voiceMenuIsOpen()) { closeVoiceMenu(); return; }
    openVoiceMenu();
  });

  // collapsible popup cards (read-aloud, layout, line style, export)
  for (const [id, f] of Object.entries(CARD_FOLDS)) {
    const head = $(f.head);
    const body = $(f.body);
    if (head && body) {
      head.addEventListener("click", () => setCardFold(id, body.hidden, true));
    }
  }

  // segmented: order
  document.querySelectorAll("#order button").forEach((b) =>
    b.addEventListener("click", () => { setKey("order", b.dataset.val); paintSegs(); }));

  // position presets also force posMode = "preset"
  document.querySelectorAll("#position button").forEach((b) =>
    b.addEventListener("click", () => {
      state.position = b.dataset.val;
      state.posMode = "preset";
      chrome.storage.sync.set({ position: state.position, posMode: "preset" });
      paintSegs(); paintPreview();
    }));
  $("resetPos").addEventListener("click", () => {
    setKey("posMode", "preset"); paintSegs();
  });

  // "try dragging": flash the grip on the page. Answering with the label itself
  // when there is no YouTube tab — a button that does nothing feels dead.
  $("tryDrag").addEventListener("click", async () => {
    const tab = await getActiveTab();
    const resp = tab && tab.id != null
      ? await sendToTab(tab.id, { type: "flashHandle" })
      : null;
    if (resp && resp.ok) return;
    // Report in the explanation slot, not on the button: the button is three
    // characters wide and a sentence there would break the row.
    const hint = $("posHintText");
    // Restore from the key, not from whatever is on screen. Read back inside
    // the 2.6s window, "what was there" is the previous ANSWER, so a second
    // press — which is exactly what someone does when they miss a reply this
    // quiet — wrote the answer back permanently and the line never returned to
    // being an explanation. Clearing the pending timer stops the two from
    // racing as well.
    clearTimeout(posHintTimer);
    hint.textContent = t("posTryNoVideo", "请先打开 YouTube 视频页");
    posHintTimer = setTimeout(() => {
      paintHandleHint();
    }, 2600);
  });

  // A popup can be dismissed the moment a gesture ends, taking any pending
  // timer with it. `change` fires on release for range and colour inputs and
  // on the click itself for checkboxes — for all of them it IS the end of the
  // gesture, so flush there and the last value is written even if the
  // debounce never fires. Checkboxes were missing from this list: tick one,
  // close the popup inside 180ms, and the tick silently never happened.
  document.querySelectorAll(
    'input[type="range"], input[type="color"], input[type="checkbox"]').forEach((el) =>
    el.addEventListener("change", () => flushWrites(1)));

  // row gap
  $("rowGap").addEventListener("input", (e) => {
    $("rowGapV").textContent = e.target.value + "px";
    setKey("rowGap", +e.target.value);
  });

  // tabs
  document.querySelectorAll("#lineTabs .tab").forEach((b) =>
    b.addEventListener("click", () => { activeLine = b.dataset.line; bindLineControls(); }));

  // per-line controls write to the ACTIVE line's keys
  $("lineShow").addEventListener("change", (e) => setKey(LINE[activeLine].show, e.target.checked));
  $("lineFont").addEventListener("change", (e) => {
    if (e.target.value === FONT_MORE) {
      e.target.value = state[LINE[activeLine].font];   // put it back before leaving
      if (!arrowing(e.target)) openOptionsAt("#fonts");
      return;
    }
    setKey(LINE[activeLine].font, e.target.value);
  });
  guardArrows($("lineFont"));
  $("lineSize").addEventListener("input", (e) => {
    $("lineSizeV").textContent = e.target.value + "px";
    setKey(LINE[activeLine].size, +e.target.value);
  });
  $("lineColor").addEventListener("input", (e) => setKey(LINE[activeLine].color, e.target.value));
  $("lineBg").addEventListener("input", (e) => setKey(LINE[activeLine].bg, e.target.value));
  $("lineStroke").addEventListener("input", (e) => setKey(LINE[activeLine].stroke, e.target.value));
  $("lineBgOpacity").addEventListener("input", (e) => {
    setPct("lineBgOpacity", +e.target.value);
    setKey(LINE[activeLine].bgOpacity, +e.target.value);
  });
  $("lineStrokeOpacity").addEventListener("input", (e) => {
    setPct("lineStrokeOpacity", +e.target.value);
    setKey(LINE[activeLine].strokeOpacity, +e.target.value);
  });

  // export (SRT download)
  document.querySelectorAll("#exportVariant button").forEach((b) =>
    b.addEventListener("click", () => {
      exportVariant = b.dataset.val;
      paintExportSeg();
      paintExportEngine();          // "original only" has nothing to translate
      hideConfirm();                // the estimate was for the other variant
    }));
  $("exportByo").addEventListener("change", (e) => {
    exportByo = e.target.checked;
    hideConfirm();
    paintExportEngine();
  });
  $("exportBtn").addEventListener("click", onExportClick);
  $("exportGo").addEventListener("click", () => runExport(true));
  $("exportBack").addEventListener("click", () => hideConfirm(true));
  // Escape cancels the spend confirmation. There was no keydown handler in
  // this popup at all, so the only way out of that panel was to find the
  // Cancel button — which is also the only place the estimate is announced.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // Whichever panel holds the focus closes first; with neither focused, the
    // reset panel (the later one) goes first.
    const reset = $("resetConfirm"), panel = $("exportConfirm");
    const inExport = panel && !panel.hidden && panel.contains(document.activeElement);
    if (inExport) { e.preventDefault(); hideConfirm(true); return; }
    if (reset && !reset.hidden) { e.preventDefault(); hideResetConfirm(true); return; }
    if (!panel || panel.hidden) return;
    e.preventDefault();
    hideConfirm(true);
  });
  $("exportStop").addEventListener("click", onExportStop);

  // reset all — behind an inline confirm. A native confirm() closes the popup
  // (the export card's panel is the precedent), and the text says
  // what goes: every setting, the keys on this machine, and the per-provider
  // model/voice memory, which used to vanish without a word. Focus lands on
  // the SAFE button: Enter must not be the destructive path.
  $("reset").addEventListener("click", () => {
    hideConfirm(false);                              // the export panel, if open
    const panel = $("resetConfirm");
    if (!panel) return;
    panel.hidden = false;
    const back = $("resetBack");
    if (back) { try { back.focus(); } catch (_e) { /* ignore */ } }
  });
  $("resetBack").addEventListener("click", () => hideResetConfirm(true));
  $("resetGo").addEventListener("click", () => {
    hideResetConfirm(true);                          // focus back on the button, not on body
    state = { ...DEFAULTS };
    chrome.storage.sync.set(DEFAULTS);   // engine:"auto" + backend:"tlang" mirror included
    // Reset means reset: don't leave orphan API keys on the machine. Both
    // stores, not just the translation one — read-aloud keys were surviving a
    // reset that had already switched the feature off, so turning it back on
    // silently resumed spending an account the user thought they had cleared.
    // The panels also have their own "clear" buttons for doing this alone.
    try {
      // byoOk goes with them. It records which providers have PROVEN a key by
      // answering a request; kept after the keys are gone, the next key typed
      // into that provider inherits a tick it never earned and the panel calls
      // it verified without anything having been tested.
      // ytdsCompleteHintOff goes too: it is the "don't show again" on the
      // cut-tail hint, a preference and not a secret, and a reset that keeps
      // it leaves a door shut that the reset claims to reopen.
      chrome.storage.local.remove(["byoKeys", "ttsKeys", "byoOk", "ytdsCompleteHintOff", "ytdsFreeNoteOff",
        "byoCatalogs",                   // fetched model lists are a cache, not a setting
        "fontKept", "fontCov",           // the popup's font list goes back to this computer's
      // defaults and the which-font-draws-which-language cache is rebuilt on demand. fontImports
      // stays: those are files the reader put in, not settings, and the dialog says they stay.
        "fontLangsSeen",                 // the last five videos' original languages: what was watched
        // The five most recent models and voices, which the menus offer at the
        // top. The dialog promises "the model and voice remembered for each
        // provider" — these are remembered models and voices, so a reset that
        // left them re-opened the menu with the old choices still listed.
        "byoModelRecents", "ttsVoiceRecents",
        "scaleBaseW", "scaleBaseH",
        "uiLayoutMoreOpen",
        "tourDoneVer", "popupTourDoneVer", "optionsTourDoneVer",
        "uiLineOpen"]);                  // the line-style card's open/closed memory
      // "Back to how it was when first installed" — so the first-run hints come
      // back too: the drag grip's and the corner arrow's budgets are re-seeded
      // exactly as background.js seeds them on install.
      chrome.storage.local.set({ handleHintsLeft: 3, menuHintsLeft: 3 });
      // ttsComplete and the two per-provider memories are written straight to
      // sync by other surfaces and are not in this file's DEFAULTS, so
      // set(DEFAULTS) above cannot reach them. They survived a reset that says
      // it resets everything: "finish every line" stayed on, and each provider
      // still remembered the model and voice last used with it.
      chrome.storage.sync.remove(["ttsProvider", "ttsVoice", "ttsRegion",
        "ttsComplete", "byoModelBy", "ttsModelBy", "byoSiteBy",
        "tourDoneVer", "popupTourDoneVer", "optionsTourDoneVer",
        "byoPromptExtra", "byoPromptOverride", "byoPromptSystem",
        "reviewPromptDismissed"]);
      freeNoteDismissed = false;
      reviewState.dismissed = false;
      paintByoPanel();               // the summary must stop claiming a key
      paintTtsCard();                // …and so must the read-aloud card
      paintReviewPrompt();
    } catch (_e) { /* ignore */ }
    bindUI();
    refreshEngineStatus();
    refreshTtsStatus();              // reset turned read-aloud off: hide its line
    paintTtsCard();                  // …and put the switch row back to unchecked
    // DEFAULTS carries zh-CN because a file has to carry something; the value
    // a fresh install actually gets is derived from the browser's languages.
    // Reset says "back to how it was when first installed", so it asks for
    // that same guess rather than leaving everyone on Chinese.
    try {
      chrome.runtime.sendMessage({ type: "guessTargetLang" }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) return;
        state.targetLang = resp.targetLang;
        bindUI();
      });
    } catch (_e) { /* ignore */ }
  });
}

// ---- version footer ------------------------------------------------------
function showVersion() {
  try {
    const v = chrome.runtime.getManifest().version;
    if (v && $("version")) $("version").textContent = v;
  } catch (_e) { /* ignore */ }
}

// ---- update badge + what's new row ---------------------------------------
// Opening the popup clears the "NEW" badge; the row links to the release
// notes and stays until opened once (per announced version).
const SITE_URL = "https://gythiro.github.io/yt-dual-subs/";

function popupLang() {
  try {
    const ui = self.YTDS_I18N.effectiveLang();
    if (ui.toLowerCase().indexOf("zh") === 0) return "zh";
  } catch (_e) { /* ignore */ }
  return "en";
}

// Footer links. Built here rather than hard-coded in the markup so the site
// links carry the UI language (a Chinese user landing on the English page was a
// real bug once) and everything stays in one place.
const CHROME_EXT_ID = "ndifcigakimmibkgeabchfaolhjpcmge";
const STORE_URL =
  "https://chromewebstore.google.com/detail/dual-subtitles-for-youtub/" + CHROME_EXT_ID;
const EDGE_STORE_URL = "";

function isEdgeStoreBuild() {
  try {
    const m = chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
    const upd = (m && typeof m.update_url === "string") ? m.update_url : "";
    return /edge\.microsoft\.com/i.test(upd);
  } catch (_e) { return false; }
}

function activeStoreUrl() {
  const id = (chrome.runtime && typeof chrome.runtime.id === "string") ? chrome.runtime.id : "";
  if (isEdgeStoreBuild()) {
    if (EDGE_STORE_URL) return EDGE_STORE_URL;
    if (/^[a-p]{32}$/.test(id)) return "https://microsoftedge.microsoft.com/addons/detail/" + id;
  }
  if (EDGE_STORE_URL && /\bEdg\//.test(navigator.userAgent || "") && id !== CHROME_EXT_ID) {
    return EDGE_STORE_URL;
  }
  return STORE_URL + "/reviews";
}

function initFooterLinks() {
  const lang = popupLang();
  const set = (id, href) => { const el = $(id); if (el) el.href = href; };
  const fb = SITE_URL + "feedback.html?src=popup&lang=" + lang;
  set("lnkSite", SITE_URL + "?src=popup&lang=" + lang);
  set("lnkGithub", "https://github.com/Gythiro/yt-dual-subs");
  set("lnkFeedback", fb);
  set("lnkReview", activeStoreUrl());
  set("reviewRateBtn", activeStoreUrl());
  set("reviewFeedbackBtn", fb);
}

const REVIEW_MIN_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const REVIEW_MIN_VIDEOS = 15;
const reviewState = { loaded: false, firstSeenAt: 0, count: 0, dismissed: false };

function paintReviewPrompt() {
  const el = $("reviewPrompt");
  if (!el) return;
  const diag = $("diagCopy");
  const wn = $("whatsNew");
  const pp = $("poolPrompt");
  const st = $("backendStatus");
  const eligible = reviewState.loaded && !reviewState.dismissed &&
    reviewState.firstSeenAt > 0 &&
    (Date.now() - reviewState.firstSeenAt) >= REVIEW_MIN_AGE_MS &&
    reviewState.count >= REVIEW_MIN_VIDEOS;
  const healthy = !!(state && state.enabled === true) &&
    (!diag || diag.hidden) &&
    (!wn || wn.hidden) &&
    (!pp || pp.hidden) &&
    !(st && !st.hidden && st.classList.contains("warn"));
  el.hidden = !(eligible && healthy);
}

function dismissReviewPrompt() {
  reviewState.dismissed = true;
  try { chrome.storage.sync.set({ reviewPromptDismissed: true }); } catch (_e) { /* ignore */ }
  paintReviewPrompt();
}

function initReviewPrompt() {
  for (const id of ["reviewRateBtn", "reviewFeedbackBtn", "reviewDismissBtn"]) {
    const btn = $(id);
    if (btn) btn.addEventListener("click", dismissReviewPrompt);
  }
  try {
    chrome.storage.local.get({ reviewFirstSeenAt: 0, reviewRenderCount: 0 }, (lg) => {
      reviewState.firstSeenAt = (lg && Number(lg.reviewFirstSeenAt)) || 0;
      reviewState.count = (lg && Number(lg.reviewRenderCount)) || 0;
      try {
        chrome.storage.sync.get({ reviewPromptDismissed: false }, (sg) => {
          reviewState.dismissed = !!(sg && sg.reviewPromptDismissed);
          reviewState.loaded = true;
          paintReviewPrompt();
        });
      } catch (_e) {
        reviewState.loaded = true;
        paintReviewPrompt();
      }
    });
  } catch (_e) {
    reviewState.loaded = true;
    paintReviewPrompt();
  }
}

function initWhatsNew() {
  try { chrome.action.setBadgeText({ text: "" }); } catch (_e) { /* ignore */ }
  try {
    chrome.storage.local.get({ updWhatsNew: "", updRowSeen: "" }, (got) => {
      const ver = got && got.updWhatsNew;
      if (!ver || got.updRowSeen === ver) return;
      const el = $("whatsNew");
      if (!el) return;
      const lang = popupLang();
      let label = "";
      try { label = self.YTDS_I18N.get("whatsNewRow", [ver]); } catch (_e) { /* ignore */ }
      el.textContent = label || ("See what's new in v" + ver + " →");
      el.href = SITE_URL + "updated.html?ver=" + ver + "&lang=" + lang + "&src=popup";
      el.hidden = false;
      paintReviewPrompt();
      el.addEventListener("click", () => {
        try { chrome.storage.local.set({ updRowSeen: ver }); } catch (_e) { /* ignore */ }
        el.hidden = true;
        paintReviewPrompt();
      });
    });
  } catch (_e) { /* ignore */ }
}

// ---- popup interactive 5-step spotlight tour ----------------------------
const POPUP_TOUR_VER = 4;
let popupTourStep = 0;
let popupTourReplay = false;
let popupTourDone = false;
let popupTourFocusEl = null;

const POPUP_TOUR_STEPS = [
  {
    sel: ".hd",
    top: false,
    title: () => t("ptourS1Title", "总开关、设置与引导"),
    body: () => t("ptourS1Body", "• 顶栏开关：一键开启或暂停双语字幕。 • 齿轮图标：进入完整设置页（服务商、字体、朗读、快捷键）。 • 问号 ?：随时重看这份引导。")
  },
  {
    sel: "#transCard",
    top: false,
    title: () => t("ptourS2Title", "译文语言、引擎与总结"),
    body: () => t("ptourS2Body", "• 译文语言：随时切换当前视频的翻译目标语言。 • 翻译引擎：免费模式由 YouTube / Google 翻译提供；也可开启「共享 AI 译文」或切到「自带 Key」（两行菜单方便切换服务商与模型）。 • 总结此视频：打开 YouTube 视频时，下方会出现一键 AI 总结。")
  },
  {
    sel: "#layoutCard",
    top: false,
    title: () => t("ptourS3Title", "位置、间距与行为开关"),
    body: () => t("ptourS3Body", "• 位置与间距：调译文上下顺序、位置、最大 160px 行间距与选中复制。 • 缩放与拖动选项：展开折叠区可开窗口等比缩放、水平居中或隐藏手柄。")
  },
  {
    sel: "#lineCard",
    top: false,
    title: () => t("ptourS4Title", "行样式：字体、字号与颜色"),
    body: () => t("ptourS4Body", "• 双行独立调：切「译文」与「原文」标签，分别设字体、字号、颜色、背景和描边。 • 实时预览：改动即时同步到顶部预览卡与视频画面。")
  },
  {
    sel: "#exportCard",
    top: true,
    title: () => t("ptourS5Title", "导出 SRT 与视频页引导"),
    body: () => t("ptourS5Body", "• 导出字幕：一键下载双语、原文或译文 SRT 文件。 • 视频页引导：点下方「视频页引导」查看播放器内的快捷操作演示。")
  }
];

function clearPopupTourFocus() {
  if (popupTourFocusEl) {
    popupTourFocusEl.classList.remove("tour-focus");
    popupTourFocusEl = null;
  }
}

function closePopupTour() {
  clearPopupTourFocus();
  const root = $("popupTour");
  if (root) root.hidden = true;
}

function completePopupTour() {
  popupTourDone = true;
  closePopupTour();
  try { chrome.storage.local.set({ popupTourDoneVer: POPUP_TOUR_VER }); } catch (_e) { /* ignore */ }
  try { chrome.storage.sync.set({ popupTourDoneVer: POPUP_TOUR_VER }); } catch (_e) { /* ignore */ }
  maybeShowPoolPrompt();
}

function renderPopupTourBody(box, raw) {
  if (!box) return;
  box.textContent = "";
  const text = String(raw || "").trim();
  if (!text) return;
  const parts = text.split(/\s*•\s+/);
  const lead = parts[0].trim();
  const items = parts.slice(1).map((s) => s.trim()).filter(Boolean);
  if (lead) {
    const p = document.createElement("p");
    p.className = "ptour-lead";
    p.textContent = lead;
    box.appendChild(p);
  }
  if (items.length) {
    const ul = document.createElement("ul");
    ul.className = "ptour-list";
    for (const item of items) {
      const li = document.createElement("li");
      li.className = "ptour-item";
      const m = /^([^:\uFF1A\n]{1,64}?)(\s*[:\uFF1A]\s*)(.+)$/.exec(item);
      if (m) {
        const key = document.createElement("strong");
        key.className = "ptour-key";
        key.textContent = m[1].trim();
        const desc = document.createElement("span");
        desc.className = "ptour-desc";
        desc.textContent = m[2] + m[3];
        li.appendChild(key);
        li.appendChild(desc);
      } else {
        const desc = document.createElement("span");
        desc.className = "ptour-desc";
        desc.textContent = item;
        li.appendChild(desc);
      }
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
}

function renderPopupTour() {
  const root = $("popupTour");
  const card = $("popupTourCard");
  if (!root || !card) return;
  const total = POPUP_TOUR_STEPS.length;
  const step = POPUP_TOUR_STEPS[popupTourStep];
  clearPopupTourFocus();
  const target = step && step.sel ? document.querySelector(step.sel) : null;
  if (step && step.sel === "#ttsCard") setCardFold("tts", true, false);
  else if (step && step.sel === "#layoutCard") setCardFold("layout", true, false);
  else if (step && step.sel === "#lineCard") setCardFold("line", true, false);
  else if (step && step.sel === "#exportCard") setCardFold("export", true, false);
  if (target) {
    target.classList.add("tour-focus");
    popupTourFocusEl = target;
    try {
      if (step.sel === ".hd") window.scrollTo(0, 0);
      else target.scrollIntoView({ block: "center", behavior: "instant" });
    } catch (_e) { /* ignore */ }
  }
  card.classList.toggle("ptour-top", !!(step && step.top));
  const prog = $("popupTourProgressFill");
  if (prog) prog.style.width = (((popupTourStep + 1) / total) * 100).toFixed(2) + "%";
  $("popupTourBadge").textContent = t("tourBadge", "新手引导");
  $("popupTourStep").textContent = tsub("tourStepNum", [String(popupTourStep + 1), String(total)], "$1$ / $2$");
  $("popupTourClose").hidden = !popupTourReplay;
  $("popupTourTitle").textContent = step.title();
  renderPopupTourBody($("popupTourBody"), step.body());
  const dots = $("popupTourDots");
  dots.textContent = "";
  for (let i = 0; i < total; i++) {
    const d = document.createElement("span");
    d.className = "ptour-dot" + (i === popupTourStep ? " active" : "");
    dots.appendChild(d);
  }
  const prev = $("popupTourPrev"), next = $("popupTourNext");
  prev.textContent = t("tourPrev", "上一步");
  prev.disabled = popupTourStep <= 0;
  const isLast = popupTourStep >= total - 1;
  next.textContent = isLast
    ? (popupTourReplay && popupTourDone ? t("tourDone", "完成") : t("tourFinish", "开始使用"))
    : t("tourNext", "下一步");
  if (target && step && step.top) {
    try {
      const cr = card.getBoundingClientRect();
      const tr = target.getBoundingClientRect();
      const need = Math.ceil(cr.bottom + 12 - tr.top);
      if (need > 0 && window.scrollY > 0) window.scrollBy(0, -Math.min(need, window.scrollY));
    } catch (_e) { /* ignore */ }
  }
}

function openPopupTour(replay) {
  const root = $("popupTour");
  if (!root) return;
  popupTourReplay = !!replay;
  popupTourStep = 0;
  root.hidden = false;
  renderPopupTour();
  try { $("popupTourCard").focus({ preventScroll: true }); } catch (_e) { /* ignore */ }
}

function wirePopupTour() {
  const root = $("popupTour");
  if (!root) return;
  $("popupTourScrim").addEventListener("click", () => {
    if (popupTourReplay) closePopupTour();
  });
  $("popupTourClose").addEventListener("click", closePopupTour);
  $("popupTourPrev").addEventListener("click", () => {
    if (popupTourStep > 0) { popupTourStep--; renderPopupTour(); }
  });
  $("popupTourNext").addEventListener("click", () => {
    if (popupTourStep < POPUP_TOUR_STEPS.length - 1) {
      popupTourStep++;
      renderPopupTour();
      return;
    }
    if (popupTourReplay && popupTourDone) closePopupTour();
    else completePopupTour();
  });
  $("popupTourVideo").addEventListener("click", async () => {
    const tab = await getActiveTab();
    const resp = (tab && tab.id != null)
      ? await sendToTab(tab.id, { type: "openTour" }, 500)
      : null;
    if (resp && resp.ok) {
      window.close();
      return;
    }
    openOptionsAt("#start");
  });
  document.addEventListener("keydown", (e) => {
    if (root.hidden) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (popupTourReplay) closePopupTour();
      return;
    }
    if (e.key === "Tab") {
      const focusables = [...root.querySelectorAll("button:not(:disabled)")].filter((b) => !b.hidden);
      if (focusables.length) {
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (!focusables.includes(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
        else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
  }, true);
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if ((area === "local" || area === "sync") && changes.popupTourDoneVer &&
          Number(changes.popupTourDoneVer.newValue || 0) >= POPUP_TOUR_VER) {
        popupTourDone = true;
        if (!root.hidden && !popupTourReplay) closePopupTour();
      }
    });
  } catch (_e) { /* ignore */ }
}

function maybeStartPopupTour() {
  Promise.all([
    new Promise((res) => {
      try {
        chrome.storage.local.get({ popupTourDoneVer: 0 }, (g) => res(Number((g && g.popupTourDoneVer) || 0)));
      } catch (_e) { res(POPUP_TOUR_VER); }
    }),
    new Promise((res) => {
      try {
        chrome.storage.sync.get({ popupTourDoneVer: 0 }, (g) => res(Number((g && g.popupTourDoneVer) || 0)));
      } catch (_e) { res(POPUP_TOUR_VER); }
    })
  ]).then(([lv, sv]) => {
    const doneVer = Math.max(lv, sv);
    if (doneVer >= POPUP_TOUR_VER) {
      popupTourDone = true;
      if (lv < POPUP_TOUR_VER) { try { chrome.storage.local.set({ popupTourDoneVer: POPUP_TOUR_VER }); } catch (_e) {} }
      if (sv < POPUP_TOUR_VER) { try { chrome.storage.sync.set({ popupTourDoneVer: POPUP_TOUR_VER }); } catch (_e) {} }
      maybeShowPoolPrompt();
      return;
    }
    openPopupTour(false);
  });
}

let poolPromptWired = false;
function markPoolPromptSeen() {
  const el = $("poolPrompt");
  if (el) el.hidden = true;
  paintReviewPrompt();
  try { chrome.storage.local.set({ poolPromptSeen: true }); } catch (_e) { /* ignore */ }
  try { chrome.storage.sync.set({ poolPromptSeen: true }); } catch (_e) { /* ignore */ }
}

function maybeShowPoolPrompt() {
  const el = $("poolPrompt");
  if (!el || !popupTourDone) return;
  const P = self.YTDS_POOL || null;
  if (!P) return;
  Promise.all([
    new Promise((res) => {
      try {
        chrome.storage.local.get({ poolPromptSeen: false, byoKeys: {} }, (g) => res(g || {}));
      } catch (_e) { res({ poolPromptSeen: true, byoKeys: {} }); }
    }),
    new Promise((res) => {
      try {
        chrome.storage.sync.get({
          poolPromptSeen: false, poolRead: false, poolShare: false, poolEndpoint: "",
          engine: "auto", byoProvider: "", byoPromptOverride: false, byoPromptExtra: ""
        }, (g) => res(g || {}));
      } catch (_e) { res({ poolPromptSeen: true }); }
    })
  ]).then(([lg, sg]) => {
    if ((lg && lg.poolPromptSeen) || sg.poolPromptSeen || sg.poolRead || sg.poolShare) {
      el.hidden = true;
      return;
    }
    const ep = P.parsePoolEndpoint(sg.poolEndpoint || P.DEFAULT_POOL_ENDPOINT);
    if (!ep) { el.hidden = true; return; }
    const keys = (lg && lg.byoKeys && typeof lg.byoKeys === "object") ? lg.byoKeys : {};
    const provId = String(sg.byoProvider || (state && state.byoProvider) || "").toLowerCase();
    const eng = String(sg.engine || (state && state.engine) || "auto");
    const hasCustomPrompt = !!(sg.byoPromptOverride || String(sg.byoPromptExtra || "").trim());
    const canUploadNow = eng === "byo" && P.ALLOWED_PROVIDERS.has(provId) &&
      !!keys[provId] && !hasCustomPrompt;

    const bodyEl = $("poolPromptBody");
    const btnRead = $("poolPromptRead");
    const btnBoth = $("poolPromptBoth");
    const btnNo = $("poolPromptNo");
    if (bodyEl) {
      bodyEl.textContent = canUploadNow
        ? t("poolPromptBody", "可选免费功能：直接复用他人共享的公开视频 AI 译文；自带 Key 时也可顺手共享译文（绝不上传原字幕、标题或 Key）。")
        : t("poolPromptBodyReadOnly", "可选免费功能：直接复用他人共享的公开视频 AI 译文（绝不上传原字幕、标题或任何个人数据）。");
    }
    if (btnBoth && btnRead) {
      btnBoth.hidden = !canUploadNow;
      btnBoth.classList.toggle("primary", canUploadNow);
      btnRead.classList.toggle("primary", !canUploadNow);
      btnRead.textContent = canUploadNow
        ? t("poolPromptRead", "仅使用")
        : t("poolPromptEnable", "开启使用");
    }

    if (!poolPromptWired) {
      poolPromptWired = true;
      const msg = $("poolPromptMsg");
      const showPromptErr = (txt) => {
        if (!msg) return;
        msg.textContent = txt || "";
        msg.hidden = !txt;
      };
      const enablePool = (shareAlso) => {
        const curEp = P.parsePoolEndpoint((state && state.poolEndpoint) || sg.poolEndpoint || P.DEFAULT_POOL_ENDPOINT);
        if (!curEp) { el.hidden = true; return; }
        try {
          chrome.permissions.request({ origins: [curEp.origin + "/*"] }, (granted) => {
            if (chrome.runtime.lastError || !granted) {
              showPromptErr(t("poolErrNoPerm", "需要授予该域名访问权限才能启用。"));
              return;
            }
            const patch = { poolRead: true, poolShare: !!shareAlso, poolPromptSeen: true };
            state.poolRead = true;
            state.poolShare = !!shareAlso;
            try { chrome.storage.sync.set(patch); } catch (_e) { /* ignore */ }
            const localPatch = { poolPromptSeen: true };
            if (shareAlso) localPatch.poolShareLocalAck = true;
            try { chrome.storage.local.set(localPatch); } catch (_e) { /* ignore */ }
            el.hidden = true;
            paintReviewPrompt();
          });
        } catch (_e) {
          showPromptErr(t("poolErrNoPerm", "需要授予该域名访问权限才能启用。"));
        }
      };
      if (btnRead) btnRead.addEventListener("click", () => enablePool(false));
      if (btnBoth) btnBoth.addEventListener("click", () => enablePool(true));
      if (btnNo) btnNo.addEventListener("click", () => markPoolPromptSeen());
    }
    el.hidden = false;
    paintReviewPrompt();
  });
}

// ---- boot ----------------------------------------------------------------
// The i18n override has to be known before anything paints text — one storage
// read (and, only under an override, one fetch of a packaged file).
self.YTDS_I18N.init().then(() => {
  applyI18n();                     // localize static markup before first paint
  const hdEl = document.querySelector(".hd");
  if (hdEl && hdEl.offsetHeight) {
    document.documentElement.style.setProperty("--hd-h", hdEl.offsetHeight + "px");
  }
  initFooterLinks();
  initWhatsNew();
  initCompleteHint();
  initFreeNote();
  initReviewPrompt();
  // get(null): fetch only what is actually stored, so normalizeEngine can tell
  // "engine never set" apart from an explicit value (see content.js).
  chrome.storage.sync.get(null, (got) => {
    got = got || {};
    state = { ...DEFAULTS, ...got };
    state.engine = normalizeEngine(got);
    // migrate legacy global bgOpacity onto per-line defaults
    if (typeof got.bgOpacity === "number") {
      if (typeof got.origBgOpacity !== "number") state.origBgOpacity = got.bgOpacity;
      if (typeof got.transBgOpacity !== "number") state.transBgOpacity = got.bgOpacity;
    }
    showVersion();
    bindUI();
    wire();
    initCardFolds();
    initLayoutMoreFold();
    initTtsWatch();
    initFontWatch();
    maybeStartPopupTour();
    loadFonts();
    refreshEngineStatus();
    refreshTtsStatus();
    paintTtsCard();
    resumeExport();
  });
});
