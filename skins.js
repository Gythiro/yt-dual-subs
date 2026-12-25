// skins.js — which look the extension's own two pages wear.
//
// Loaded FIRST in the <head> of popup.html and options.html, before the
// stylesheets have anything to paint. It does three things, in this order:
//
//   1. Reads the last-known choice from localStorage — synchronously, which is
//      the whole reason this file exists. chrome.storage is async, and a popup
//      that paints in one skin and switches to another 80ms later flashes on
//      every single open. localStorage is the cache; it is never the truth.
//   2. Reconciles against chrome.storage.sync, which IS the truth, and writes
//      the cache back. A first open on a second machine flashes once and then
//      never again.
//   3. Follows later changes, so the settings page and an open popup agree
//      without either being reloaded.
//
// Built-in skins live in skins.css under `html[data-skin="<id>"]`.
// User-defined and community skins use pure-color JSON tokens validated and
// applied through CSSOM (`style.setProperty`) so arbitrary CSS is never parsed.

(function (root) {
  "use strict";

  const KEY = "uiSkin";                 // chrome.storage.sync
  const CUSTOM_KEY = "uiCustomSkin";    // chrome.storage.sync (active custom/community pack)
  const CACHE = "ytdsSkin";             // localStorage, fast path
  const CUSTOM_CACHE = "ytdsSkinCustom";// localStorage JSON cache for custom pack
  const DEFAULT = "default";
  const CUSTOM_ID = "custom";

  const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

  const UI_TOKEN_MAP = [
    ["bg", "--bg"],
    ["surface", "--surface"],
    ["surface2", "--surface-2"],
    ["line", "--line"],
    ["txt", "--txt"],
    ["muted", "--muted"],
    ["muted2", "--muted-2"],
    ["scroll", "--scroll"],
    ["lineHi", "--line-hi"],
    ["screenLo", "--screen-lo"],
    ["screenHi", "--screen-hi"],
    ["accent", "--accent"],
    ["accentDim", "--accent-dim"],
    ["hot", "--hot"],
    ["hotDim", "--hot-dim"]
  ];

  const OVERLAY_COLOR_KEYS = [
    "origColor", "origBg", "origStroke", "transColor", "transBg", "transStroke"
  ];

  // Fixed semantic status colours shared across all skins (never overridden by
  // a skin so state remains unmistakable). Used here to check accent separation.
  const STATUS_COLORS = {
    ok: "#5fd38a",
    warn: "#ffc24b",
    err: "#ff8a8a"
  };

  const SKINS = [
    { id: "default", nameKey: "skinDefault", name: "Default",
      swatch: ["#0e0f11", "#3ea6ff", "#f1f1f1"] },
    { id: "neon", nameKey: "skinNeon", name: "Neon Terminal",
      swatch: ["#07080c", "#38e8ff", "#ff4d8d"] },
    { id: "ember", nameKey: "skinEmber", name: "Ember",
      swatch: ["#140e0a", "#ec9e5d", "#e06b4f"] },
    { id: "mocha", nameKey: "skinMocha", name: "Mocha",
      swatch: ["#1a1815", "#8ba876", "#eaddcf"] },
    { id: "ink", nameKey: "skinInk", name: "Ink",
      swatch: ["#000000", "#8ba3c7", "#ececf1"] },
    { id: "dusk", nameKey: "skinDusk", name: "Dusk",
      swatch: ["#121018", "#b794f6", "#e089c0"] }
  ];
  const BY_ID = {};
  for (const s of SKINS) BY_ID[s.id] = s;

  function normHex(raw) {
    const s = String(raw || "").trim();
    if (!HEX_RE.test(s)) return "";
    if (s.length === 4) {
      return ("#" + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
    }
    return s.toLowerCase();
  }

  function hexToRgb(hex) {
    const h = normHex(hex);
    if (!h) return null;
    return [
      parseInt(h.slice(1, 3), 16),
      parseInt(h.slice(3, 5), 16),
      parseInt(h.slice(5, 7), 16)
    ];
  }

  function rgbToHex(r, g, b) {
    const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
    return "#" + [clamp(r), clamp(g), clamp(b)]
      .map((n) => n.toString(16).padStart(2, "0")).join("");
  }

  function mixHex(hexA, hexB, t) {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    if (!a || !b) return normHex(hexA) || normHex(hexB) || "#000000";
    const k = Math.max(0, Math.min(1, Number(t) || 0));
    return rgbToHex(
      a[0] + (b[0] - a[0]) * k,
      a[1] + (b[1] - a[1]) * k,
      a[2] + (b[2] - a[2]) * k
    );
  }

  function hexToRgba(hex, alpha) {
    const rgb = hexToRgb(hex);
    if (!rgb) return "rgba(62, 166, 255, 0.16)";
    return "rgba(" + rgb[0] + ", " + rgb[1] + ", " + rgb[2] + ", " + alpha + ")";
  }

  function relLuminance(hex) {
    const rgb = hexToRgb(hex);
    if (!rgb) return 0;
    const lin = rgb.map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }

  function contrastRatio(fgHex, bgHex) {
    const l1 = relLuminance(fgHex);
    const l2 = relLuminance(bgHex);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  // Approximate Machado 2009 matrices for severe red-green colour vision
  // deficiency (deuteranopia & protanopia) to keep interactive accents distinct
  // from fixed semantic ok/warn/err badges.
  function simCvd(rgb, mode) {
    const [r, g, b] = rgb;
    if (mode === "deutan") {
      return [
        0.367322 * r + 0.860646 * g - 0.227968 * b,
        0.280085 * r + 0.672501 * g + 0.047413 * b,
        -0.011820 * r + 0.042940 * g + 0.968881 * b
      ];
    }
    return [
      0.152286 * r + 1.052583 * g - 0.204868 * b,
      0.114503 * r + 0.786281 * g + 0.099216 * b,
      -0.003882 * r - 0.048116 * g + 1.051998 * b
    ];
  }

  function rgbDist(a, b) {
    // Redmean perceptual approximation in [0..765].
    const rm = (a[0] + b[0]) / 2;
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
  }

  function statusSeparation(accentHex) {
    const acc = hexToRgb(accentHex);
    if (!acc) return { ok: false, minNormal: 0, minCvd: 0, closest: "" };
    let minNormal = Infinity;
    let minCvd = Infinity;
    let closest = "";
    for (const [label, stHex] of Object.entries(STATUS_COLORS)) {
      const st = hexToRgb(stHex);
      const dN = rgbDist(acc, st);
      const dD = rgbDist(simCvd(acc, "deutan"), simCvd(st, "deutan"));
      const dP = rgbDist(simCvd(acc, "protan"), simCvd(st, "protan"));
      const worstCvd = Math.min(dD, dP);
      if (dN < minNormal) { minNormal = dN; closest = label; }
      if (worstCvd < minCvd) minCvd = worstCvd;
    }
    // Keep clear separation from semantic status hues in normal and red-green CVD.
    return {
      ok: minNormal >= 75 && minCvd >= 42,
      minNormal: Math.round(minNormal),
      minCvd: Math.round(minCvd),
      closest
    };
  }

  // Derive the complete 13-token palette (plus optional hot/hotDim) from 4 core
  // colours so users never have to hand-tune 15 CSS variables, while honouring
  // explicit advanced overrides when supplied in a full theme pack.
  function derivePalette(uiIn) {
    if (!uiIn || typeof uiIn !== "object") return null;
    const bg = normHex(uiIn.bg);
    const surface = normHex(uiIn.surface);
    const txt = normHex(uiIn.txt);
    const accent = normHex(uiIn.accent);
    if (!bg || !surface || !txt || !accent) return null;

    const light = relLuminance(bg) > 0.35;
    const surface2 = normHex(uiIn.surface2) || mixHex(surface, txt, light ? 0.06 : 0.07);
    const line = normHex(uiIn.line) || mixHex(surface2, txt, light ? 0.14 : 0.12);
    const lineHi = normHex(uiIn.lineHi) || mixHex(line, txt, 0.18);
    const scroll = normHex(uiIn.scroll) || mixHex(surface2, txt, 0.22);
    const screenLo = normHex(uiIn.screenLo) || (light ? mixHex(bg, "#000000", 0.08) : mixHex(bg, "#000000", 0.45));
    const screenHi = normHex(uiIn.screenHi) || mixHex(surface2, accent, 0.08);

    // Push muted and muted2 toward txt until they clear 4.5:1 on surface.
    let muted = normHex(uiIn.muted) || mixHex(txt, surface, 0.28);
    if (!normHex(uiIn.muted)) {
      for (let step = 0; step < 6 && contrastRatio(muted, surface) < 4.7; step++) {
        muted = mixHex(muted, txt, 0.25);
      }
    }
    let muted2 = normHex(uiIn.muted2) || mixHex(txt, surface, 0.36);
    if (!normHex(uiIn.muted2)) {
      for (let step = 0; step < 6 && contrastRatio(muted2, surface) < 4.55; step++) {
        muted2 = mixHex(muted2, txt, 0.25);
      }
    }

    const hot = normHex(uiIn.hot);
    const out = {
      bg,
      surface,
      surface2,
      line,
      txt,
      muted,
      muted2,
      scroll,
      lineHi,
      screenLo,
      screenHi,
      accent,
      accentDim: hexToRgba(accent, 0.16)
    };
    if (hot) {
      out.hot = hot;
      out.hotDim = hexToRgba(hot, 0.14);
    }
    return out;
  }

  function validateThemePack(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "invalid_object" };
    }
    const ui = raw.ui;
    if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
      return { ok: false, error: "missing_ui" };
    }
    const allowedUiKeys = new Set([
      "bg", "surface", "surface2", "line", "txt", "muted", "muted2",
      "scroll", "lineHi", "screenLo", "screenHi", "accent", "hot"
    ]);
    const cleanUi = {};
    for (const [k, v] of Object.entries(ui)) {
      if (!allowedUiKeys.has(k)) continue;
      if (v === "" || v == null) continue;
      const h = normHex(v);
      if (!h) return { ok: false, error: "bad_color:" + k };
      cleanUi[k] = h;
    }
    const palette = derivePalette(cleanUi);
    if (!palette) return { ok: false, error: "missing_core_colors" };

    const rawId = String(raw.id || "my-custom-skin").trim().toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    const id = ID_RE.test(rawId) ? rawId : "my-custom-skin";
    const name = String(raw.name || "Custom").trim().slice(0, 40) || "Custom";
    const author = String(raw.author || "").trim().slice(0, 40);

    let cleanOverlay = null;
    if (raw.overlay && typeof raw.overlay === "object" && !Array.isArray(raw.overlay)) {
      const ov = {};
      for (const k of OVERLAY_COLOR_KEYS) {
        if (raw.overlay[k] == null || raw.overlay[k] === "") continue;
        const h = normHex(raw.overlay[k]);
        if (!h) return { ok: false, error: "bad_overlay_color:" + k };
        ov[k] = h;
      }
      if (Object.keys(ov).length) cleanOverlay = ov;
    }

    const txtBg = contrastRatio(palette.txt, palette.bg);
    const txtSurf = contrastRatio(palette.txt, palette.surface);
    const mutedSurf = contrastRatio(palette.muted, palette.surface);
    const accentSurf = contrastRatio(palette.accent, palette.surface);
    const accentBg = contrastRatio(palette.accent, palette.bg);
    const sep = statusSeparation(palette.accent);
    const checks = {
      txtRatio: Number(Math.min(txtBg, txtSurf).toFixed(2)),
      mutedRatio: Number(mutedSurf.toFixed(2)),
      accentRatio: Number(Math.min(accentSurf, accentBg).toFixed(2)),
      txtOk: txtBg >= 4.5 && txtSurf >= 4.5,
      mutedOk: mutedSurf >= 4.5,
      accentOk: accentSurf >= 4.5 && accentBg >= 4.5,
      statusDistinct: sep.ok,
      statusSep: sep
    };
    checks.allPass = checks.txtOk && checks.mutedOk && checks.accentOk && checks.statusDistinct;

    const pack = {
      schema: 1,
      id,
      name,
      ui: cleanUi
    };
    if (author) pack.author = author;
    if (cleanOverlay) pack.overlay = cleanOverlay;

    return {
      ok: true,
      pack,
      palette,
      swatch: [palette.bg, palette.accent, palette.hot || palette.txt],
      checks
    };
  }

  let activeCustomPack = null;

  const known = (id) => {
    if (id === CUSTOM_ID) return CUSTOM_ID;
    return (typeof id === "string" && BY_ID[id]) ? id : DEFAULT;
  };

  function clearCustomVars(el) {
    for (const pair of UI_TOKEN_MAP) {
      el.style.removeProperty(pair[1]);
    }
    el.removeAttribute("data-skin-custom");
    el.removeAttribute("data-skin-hot");
  }

  function applyCustomPack(el, pack) {
    const v = validateThemePack(pack);
    if (!v.ok) {
      clearCustomVars(el);
      return false;
    }
    el.removeAttribute("data-skin");
    for (const pair of UI_TOKEN_MAP) {
      const val = v.palette[pair[0]];
      if (val) el.style.setProperty(pair[1], val);
      else el.style.removeProperty(pair[1]);
    }
    el.setAttribute("data-skin-custom", "1");
    if (v.palette.hot) el.setAttribute("data-skin-hot", "1");
    else el.removeAttribute("data-skin-hot");
    return true;
  }

  // The default skin is the stylesheets as written, so it carries NO attribute
  // at all. Custom skins apply via CSSOM variables on <html>.
  function apply(id, customPackOverride) {
    const el = document.documentElement;
    if (!el) return;
    const use = known(id);
    if (use === CUSTOM_ID) {
      const pack = customPackOverride !== undefined ? customPackOverride : activeCustomPack;
      if (applyCustomPack(el, pack)) return;
      el.removeAttribute("data-skin");
      return;
    }
    clearCustomVars(el);
    if (use === DEFAULT) el.removeAttribute("data-skin");
    else el.setAttribute("data-skin", use);
  }

  function cacheWrite(id) {
    try { localStorage.setItem(CACHE, known(id)); } catch (_e) { /* private mode: skip */ }
  }
  function cacheRead() {
    try { return known(localStorage.getItem(CACHE)); } catch (_e) { return DEFAULT; }
  }
  function customCacheWrite(pack) {
    try {
      if (pack) localStorage.setItem(CUSTOM_CACHE, JSON.stringify(pack));
      else localStorage.removeItem(CUSTOM_CACHE);
    } catch (_e) { /* ignore */ }
  }
  function customCacheRead() {
    try {
      const raw = localStorage.getItem(CUSTOM_CACHE);
      return raw ? JSON.parse(raw) : null;
    } catch (_e) { return null; }
  }

  // ---- 1. the synchronous first paint --------------------------------------
  activeCustomPack = customCacheRead();
  apply(cacheRead(), activeCustomPack);

  // ---- 2. reconcile with the truth ----------------------------------------
  try {
    chrome.storage.sync.get({ [KEY]: DEFAULT, [CUSTOM_KEY]: null }, (got) => {
      const pack = got && got[CUSTOM_KEY] ? got[CUSTOM_KEY] : null;
      const v = pack ? validateThemePack(pack) : null;
      activeCustomPack = (v && v.ok) ? v.pack : null;
      customCacheWrite(activeCustomPack);
      const id = known(got && got[KEY]);
      cacheWrite(id);
      apply(id, activeCustomPack);
    });
  } catch (_e) { /* no extension APIs (a mock-up page): the cache stands */ }

  // ---- 3. follow later changes --------------------------------------------
  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== "sync") return;
      if (!ch[KEY] && !ch[CUSTOM_KEY]) return;
      if (ch[CUSTOM_KEY]) {
        const v = ch[CUSTOM_KEY].newValue ? validateThemePack(ch[CUSTOM_KEY].newValue) : null;
        activeCustomPack = (v && v.ok) ? v.pack : null;
        customCacheWrite(activeCustomPack);
      }
      const nextId = ch[KEY] ? known(ch[KEY].newValue) : current();
      cacheWrite(nextId);
      apply(nextId, activeCustomPack);
    });
  } catch (_e) { /* ditto */ }

  function current() {
    const el = document.documentElement;
    if (el && el.getAttribute("data-skin-custom") === "1") return CUSTOM_ID;
    return known(el && el.getAttribute("data-skin"));
  }

  function set(id) {
    const use = known(id);
    cacheWrite(use);
    apply(use, activeCustomPack);
    return new Promise((resolve) => {
      try { chrome.storage.sync.set({ [KEY]: use }, resolve); }
      catch (_e) { resolve(); }
    });
  }

  function setCustom(rawPack) {
    const v = validateThemePack(rawPack);
    if (!v.ok) return Promise.resolve({ ok: false, error: v.error });
    activeCustomPack = v.pack;
    customCacheWrite(activeCustomPack);
    cacheWrite(CUSTOM_ID);
    apply(CUSTOM_ID, activeCustomPack);
    return new Promise((resolve) => {
      try {
        chrome.storage.sync.set({ [KEY]: CUSTOM_ID, [CUSTOM_KEY]: activeCustomPack }, () =>
          resolve({ ok: true, pack: activeCustomPack, checks: v.checks }));
      } catch (_e) {
        resolve({ ok: true, pack: activeCustomPack, checks: v.checks });
      }
    });
  }

  function previewCustom(rawPack) {
    const el = document.documentElement;
    if (!el) return null;
    const v = validateThemePack(rawPack);
    if (!v.ok) return v;
    applyCustomPack(el, v.pack);
    return v;
  }

  root.YTDS_SKINS = {
    list: SKINS,
    get: (id) => (id === CUSTOM_ID
      ? { id: CUSTOM_ID, name: (activeCustomPack && activeCustomPack.name) || "Custom",
          swatch: (activeCustomPack && validateThemePack(activeCustomPack).swatch) || ["#0e0f11", "#3ea6ff", "#f1f1f1"] }
      : BY_ID[known(id)]),
    getCustom: () => activeCustomPack,
    DEFAULT,
    CUSTOM_ID,
    KEY,
    CUSTOM_KEY,
    OVERLAY_COLOR_KEYS,
    current,
    apply,
    set,
    setCustom,
    previewCustom,
    derivePalette,
    validateThemePack,
    contrastRatio,
    statusSeparation,
    normHex
  };
})(typeof self !== "undefined" ? self : this);
