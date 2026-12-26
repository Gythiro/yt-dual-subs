// pool.js — pure client-side helpers for the optional community AI subtitle
// pool (fingerprinting, k-anonymity bucket addressing, strict public-video
// privacy gate, spam pre-filtering, bound PoW, and multi-variant ranking).
// Loaded via importScripts() in background.js, content_scripts, popup, options,
// and directly in unit tests.

(function (root) {
  "use strict";

  const SCHEMA_VERSION = 1;
  // Empty by default until a public workers.dev endpoint is configured; users
  // can also point at their own self-hosted https://*.workers.dev pool.
  const DEFAULT_POOL_ENDPOINT = "https://ytds-subtitle-pool.gythiro.workers.dev";
  const DEFAULT_POW_BITS = 15;

  const ALLOWED_PROVIDERS = new Set([
    "deepseek", "openai", "gemini", "claude", "grok", "kimi",
    "glm", "qwen", "doubao", "siliconflow", "openrouter", "tokenhub", "vertex"
  ]);

  const SPAM_RE = /(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/|discord\.gg\/|<script|javascript:|加微|vx[:：]|微信[:：]|威信|赌博|博彩|代购)/i;
  const PURE_PUNCT_RE = /^[\s.\u2026…\-_~!?。！？,，、:;；：'"“”‘’()（）[\]【】]+$/;
  const SCRIPT_RE = {
    zh: /[\u4e00-\u9fff]/,
    ja: /[\u3040-\u30ff\u4e00-\u9fff]/,
    ko: /[\uac00-\ud7af\u1100-\u11ff]/,
    th: /[\u0e00-\u0e7f]/,
    ru: /[\u0400-\u04ff]/,
    uk: /[\u0400-\u04ff]/,
    bg: /[\u0400-\u04ff]/,
    sr: /[\u0400-\u04ff]/,
    el: /[\u0370-\u03ff]/,
    hi: /[\u0900-\u097f]/,
    mr: /[\u0900-\u097f]/,
    bn: /[\u0980-\u09ff]/,
    ta: /[\u0b80-\u0bff]/,
    te: /[\u0c00-\u0c7f]/
  };

  function normalizeCaptionText(text) {
    return String(text || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  // Only Cloudflare Workers (*.workers.dev over https) and loopback addresses
  // are accepted so the extension never needs broad host permissions.
  function parsePoolEndpoint(raw) {
    const s = String(raw || "").trim().replace(/\/+$/, "");
    if (!s) return null;
    let u;
    try { u = new URL(s); } catch (_e) { return null; }
    if (u.username || u.password) return null;
    const h = u.hostname.toLowerCase();
    const isWorkers = u.protocol === "https:" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev$/.test(h);
    const isLoopback = u.protocol === "http:" && (h === "localhost" || h === "127.0.0.1");
    if (!isWorkers && !isLoopback) return null;
    return { baseUrl: u.origin + u.pathname.replace(/\/+$/, ""), origin: u.origin };
  }

  async function sha256Hex(str) {
    const text = String(str || "");
    if (typeof crypto !== "undefined" && crypto.subtle) {
      const buf = new TextEncoder().encode(text);
      const dig = await crypto.subtle.digest("SHA-256", buf);
      return [...new Uint8Array(dig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    // Node.js unit-test environment fallback.
    if (typeof require === "function") {
      return require("crypto").createHash("sha256").update(text, "utf8").digest("hex");
    }
    throw new Error("sha256 unavailable");
  }

  function hasLeadingZeroBits(hex, bits) {
    let rem = bits;
    for (let i = 0; i < hex.length && rem > 0; i++) {
      const nib = parseInt(hex[i], 16);
      if (Number.isNaN(nib)) return false;
      if (rem >= 4) {
        if (nib !== 0) return false;
        rem -= 4;
      } else {
        const mask = (0xf << (4 - rem)) & 0xf;
        return (nib & mask) === 0;
      }
    }
    return true;
  }

  // 40ms quantization absorbs minor timing jitter without colliding across cues.
  async function cueFingerprint(startMs, origText) {
    const bucket = Math.max(0, Math.round((Number(startMs) || 0) / 40) * 40);
    const norm = normalizeCaptionText(origText);
    const h = await sha256Hex(norm);
    return bucket + ":" + h.slice(0, 16);
  }

  async function trackFingerprint(cues) {
    if (!Array.isArray(cues) || !cues.length) return "";
    const parts = [];
    // Sample up to 600 cues evenly so very long lectures stay fast while still
    // detecting re-timed or edited tracks reliably.
    const step = cues.length > 600 ? cues.length / 600 : 1;
    for (let idx = 0; idx < cues.length; idx += step) {
      const c = cues[Math.floor(idx)];
      if (!c) continue;
      parts.push(await cueFingerprint(c.start, c.text));
    }
    const dig = await sha256Hex(parts.join("\n"));
    return dig.slice(0, 24);
  }

  async function videoHashAndPrefix(videoId) {
    const vid = String(videoId || "").trim();
    if (!vid) return null;
    const videoHash = await sha256Hex(vid);
    return { videoHash, prefix: videoHash.slice(0, 4) };
  }

  async function computePackKey(videoHash, srcLang, trackKind, trackFp, targetLang) {
    const raw = [
      String(videoHash || "").toLowerCase(),
      String(srcLang || "").toLowerCase(),
      String(trackKind || ""),
      String(trackFp || "").toLowerCase(),
      String(targetLang || ""),
      "v" + SCHEMA_VERSION
    ].join("|");
    return (await sha256Hex(raw)).slice(0, 32);
  }

  async function cuesDigest(cues) {
    const rows = (Array.isArray(cues) ? cues : [])
      .filter((c) => c && c.fp && typeof c.text === "string")
      .map((c) => [String(c.fp), normalizeCaptionText(c.text)])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([fp, txt]) => fp + "=" + txt);
    return (await sha256Hex(rows.join("\n"))).slice(0, 16);
  }

  function contribPowKey(packKey, cuesDig) {
    return String(packKey || "").toLowerCase() + ":" + String(cuesDig || "").toLowerCase();
  }

  function reportPowKey(packKey, variantId) {
    return String(packKey || "").toLowerCase() + ":" + String(variantId || "") + ":report";
  }

  function upvotePowKey(packKey, variantId) {
    return String(packKey || "").toLowerCase() + ":" + String(variantId || "") + ":upvote";
  }

  // First-line client privacy & quality gate (fail-closed): any missing
  // metadata, non-public, age-restricted, live, paid, members-only, free-engine,
  // scraped, or custom-prompt translation is strictly rejected.
  function isPublicEligibleVideo(meta) {
    if (!meta || typeof meta !== "object") return false;
    if (meta.metaComplete !== true) return false;
    if (meta.playableOk !== true) return false;
    if (meta.isPrivate !== false || meta.isUnlisted !== false) return false;
    if (meta.isLive !== false || meta.isUpcoming !== false) return false;
    if (meta.isMembersOnly !== false || meta.isPaid !== false) return false;
    if (meta.isAgeRestricted !== false) return false;
    if (meta.isScrapeFallback) return false;
    if (!String(meta.srcLang || "").trim()) return false;
    if (meta.trackKind !== "asr" && meta.trackKind !== "manual") return false;
    if (meta.engine !== "byo") return false;
    if (!ALLOWED_PROVIDERS.has(String(meta.provider || "").toLowerCase())) return false;
    if (meta.hasCustomPrompt) return false;
    return true;
  }

  function sanitizeContribCues(items, targetLang) {
    const out = [];
    const seen = new Set();
    const freq = new Map();
    const langBase = String(targetLang || "").toLowerCase().split("-")[0];
    const scriptRe = SCRIPT_RE[langBase] || null;
    let scriptHits = 0;
    for (const it of (items || [])) {
      if (!it || typeof it !== "object") continue;
      const fp = String(it.fp || "");
      const text = String(it.text || "").trim();
      const orig = String(it.origText || "").trim();
      if (!fp || seen.has(fp) || !text || text.length > 400) continue;
      if (PURE_PUNCT_RE.test(text)) continue;
      if (orig && normalizeCaptionText(text) === normalizeCaptionText(orig)) continue;
      if (orig && ((orig.length >= 12 && text.length > orig.length * 6) ||
          (orig.length >= 30 && text.length < 2))) continue;
      if (SPAM_RE.test(text)) continue;
      seen.add(fp);
      const norm = normalizeCaptionText(text);
      if (norm) freq.set(norm, (freq.get(norm) || 0) + 1);
      if (scriptRe && scriptRe.test(text)) scriptHits++;
      out.push({ fp, text });
    }
    if (out.length >= 6) {
      let maxFreq = 0;
      for (const v of freq.values()) if (v > maxFreq) maxFreq = v;
      if (maxFreq / out.length >= 0.35) return [];
    }
    if (scriptRe && out.length >= 5 && scriptHits / out.length < 0.35) {
      return [];
    }
    return out;
  }

  async function solvePow(deviceHash, challengeKey, bits) {
    const targetBits = Number(bits) || DEFAULT_POW_BITS;
    const prefix = String(deviceHash || "") + ":" + String(challengeKey || "") + ":";
    let randPrefix = "";
    try {
      const buf = new Uint8Array(4);
      crypto.getRandomValues(buf);
      randPrefix = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
    } catch (_e) {
      randPrefix = Math.random().toString(16).slice(2, 10);
    }
    for (let n = 0; n < 1000000; n++) {
      const nonce = randPrefix + "-" + n.toString(36);
      const dig = await sha256Hex(prefix + nonce);
      if (hasLeadingZeroBits(dig, targetBits)) return nonce;
    }
    return "";
  }

  async function verifyPow(deviceHash, challengeKey, nonce, bits) {
    const dig = await sha256Hex(String(deviceHash || "") + ":" + String(challengeKey || "") + ":" + String(nonce || ""));
    return hasLeadingZeroBits(dig, Number(bits) || DEFAULT_POW_BITS);
  }

  // Pick the highest-trust active variant that the viewer has not dismissed.
  function pickBestVariant(variants, dismissedSet) {
    const skip = dismissedSet instanceof Set ? dismissedSet : new Set(dismissedSet || []);
    const alive = (variants || []).filter((v) =>
      v && v.variantId && !skip.has(v.variantId) &&
      (v.status === "verified" || v.status === "community") &&
      v.cues && typeof v.cues === "object"
    );
    if (!alive.length) return null;
    alive.sort((a, b) => {
      const sa = a.status === "verified" ? 2 : 1;
      const sb = b.status === "verified" ? 2 : 1;
      if (sa !== sb) return sb - sa;
      const netA = Number(a.votesUp || 0) - Number(a.votesDown || 0);
      const netB = Number(b.votesUp || 0) - Number(b.votesDown || 0);
      if (netA !== netB) return netB - netA;
      const va = Number(a.votesDown || 0), vb = Number(b.votesDown || 0);
      if (va !== vb) return va - vb;
      const ca = Number(a.coverage || 0), cb = Number(b.coverage || 0);
      if (Math.abs(ca - cb) > 0.05) return cb - ca;
      return Number(b.cueCount || 0) - Number(a.cueCount || 0);
    });
    return alive[0];
  }

  // Merge a delta into a per-device sync map so two signed-in browsers never
  // overwrite each other's counts. Capping active device buckets at 16 (folding
  // older ones into _arch) keeps the chrome.storage.sync item well under 1 KB.
  const MAX_STATS_DEVICES = 16;

  function toNonNegInt(v) {
    const n = Math.floor(Number(v) || 0);
    return n > 0 && Number.isFinite(n) ? n : 0;
  }

  function sanitizePoolStatsMap(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [k, entry] of Object.entries(raw)) {
      if (!/^(?:_arch|[0-9a-f]{4,16})$/.test(k)) continue;
      if (!entry || typeof entry !== "object") continue;
      const s = toNonNegInt(entry.s);
      const v = toNonNegInt(entry.v);
      const w = toNonNegInt(entry.w);
      const t = toNonNegInt(entry.t);
      if (s || v || w || k === "_arch") out[k] = { s, v, w, t };
    }
    return out;
  }

  function sumPoolStats(syncMap, legacyLocal) {
    const clean = sanitizePoolStatsMap(syncMap);
    const keys = Object.keys(clean);
    if (!keys.length && legacyLocal && typeof legacyLocal === "object") {
      return {
        sharedLines: toNonNegInt(legacyLocal.sharedLines),
        savedLines: toNonNegInt(legacyLocal.savedLines),
        sharedVideos: toNonNegInt(legacyLocal.sharedVideos)
      };
    }
    let sharedLines = 0;
    let savedLines = 0;
    let sharedVideos = 0;
    for (const k of keys) {
      sharedLines += clean[k].s;
      savedLines += clean[k].v;
      sharedVideos += clean[k].w;
    }
    return { sharedLines, savedLines, sharedVideos };
  }

  function mergePoolStats(syncMap, devKey, addShared, addSaved, nowSec, addVideos) {
    const out = sanitizePoolStatsMap(syncMap);
    const key = /^[0-9a-f]{4,16}$/.test(String(devKey || "")) ? String(devKey) : "00000000";
    const ds = toNonNegInt(addShared);
    const dv = toNonNegInt(addSaved);
    const dw = toNonNegInt(addVideos);
    const ts = toNonNegInt(nowSec);
    const prev = out[key] || { s: 0, v: 0, w: 0, t: 0 };
    out[key] = { s: prev.s + ds, v: prev.v + dv, w: prev.w + dw, t: Math.max(prev.t, ts) };

    const devKeys = Object.keys(out).filter((k) => k !== "_arch");
    if (devKeys.length > MAX_STATS_DEVICES) {
      devKeys.sort((a, b) => out[a].t - out[b].t || (a < b ? -1 : 1));
      const arch = out._arch ? Object.assign({ w: 0 }, out._arch) : { s: 0, v: 0, w: 0, t: 0 };
      const overflow = devKeys.slice(0, devKeys.length - MAX_STATS_DEVICES);
      for (const oldK of overflow) {
        arch.s += out[oldK].s;
        arch.v += out[oldK].v;
        arch.w += out[oldK].w;
        arch.t = Math.max(arch.t, out[oldK].t);
        delete out[oldK];
      }
      out._arch = arch;
    }
    return { map: out, totals: sumPoolStats(out, null) };
  }

  root.YTDS_POOL = {
    SCHEMA_VERSION,
    DEFAULT_POOL_ENDPOINT,
    DEFAULT_POW_BITS,
    ALLOWED_PROVIDERS,
    normalizeCaptionText,
    parsePoolEndpoint,
    sha256Hex,
    cueFingerprint,
    trackFingerprint,
    videoHashAndPrefix,
    computePackKey,
    cuesDigest,
    contribPowKey,
    reportPowKey,
    upvotePowKey,
    isPublicEligibleVideo,
    sanitizeContribCues,
    solvePow,
    verifyPow,
    pickBestVariant,
    sanitizePoolStatsMap,
    sumPoolStats,
    mergePoolStats
  };
})(typeof self !== "undefined" ? self : this);
