// ytds-subtitle-pool — Cloudflare Worker + R2 + D1 backend for optional
// community AI subtitle sharing.
//
// Design invariants:
// - Reader lookup uses 4-hex k-anonymity buckets served as static JSON from R2
//   and cached at the Cloudflare edge.
// - Only translated lines + cue fingerprints are stored; never raw YouTube
//   source captions, video titles, user accounts, API keys, or raw IP addresses.
// - packKey is recomputed and strictly bound to videoHash, srcLang, trackKind,
//   trackFp, and targetLang on every write so poisoned entries cannot evade
//   takedowns or collide across videos.
// - Writes enforce bounded body reads, strict Origin checks, salt-required
//   hashing, bound one-time PoW nonces, per-device and per-IP daily limits,
//   exact-text corroboration, and optimistic revision locking.

const SCHEMA_VERSION = 1;
const ALLOWED_PROVIDERS = new Set([
  "deepseek", "openai", "gemini", "claude", "grok", "kimi",
  "glm", "qwen", "doubao", "siliconflow", "openrouter", "tokenhub", "vertex"
]);

const PREFIX_RE = /^[0-9a-f]{4}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const PACK_KEY_RE = /^[0-9a-f]{32}$/;
const TRACK_FP_RE = /^[0-9a-f]{24}$/;
const LANG_RE = /^[a-zA-Z]{2,3}(?:-[A-Za-z0-9]{2,4})?$/;
const KIND_RE = /^(?:asr|manual)$/;
const MODEL_RE = /^[a-zA-Z0-9._:@/-]{2,96}$/;
const VARIANT_RE = /^[a-z0-9_-]{3,48}$/;
const CUE_FP_RE = /^\d{1,9}:[0-9a-f]{12,24}$/;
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
const DEVICE_AGE_FULL_MS = 24 * 60 * 60 * 1000;

const MAX_CONTRIB_BYTES = 98304;
const MAX_SMALL_POST_BYTES = 4096;
const NONCE_TTL_MS = 24 * 60 * 60 * 1000;
const STATS_TTL_MS = 30 * 60 * 1000;
const KEEP_REVS = 3;

const READ_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

const DEFAULT_ALLOWED_WRITE_ORIGINS = [
  "chrome-extension://ndifcigakimmibkgeabchfaolhjpcmge"
];

function isReadOnly(env) {
  const v = env && env.READ_ONLY;
  return v === "1" || v === "true" || v === true;
}

function allowedWriteOriginsSet(env) {
  const set = new Set(DEFAULT_ALLOWED_WRITE_ORIGINS);
  const extra = env && typeof env.ALLOWED_WRITE_ORIGINS === "string"
    ? env.ALLOWED_WRITE_ORIGINS : "";
  if (extra) {
    for (const part of extra.split(",")) {
      const o = part.trim().replace(/\/+$/, "").toLowerCase();
      if (/^(?:chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(o)) {
        set.add(o);
      }
    }
  }
  return set;
}

function isAllowedWriteOrigin(origin, env) {
  const norm = String(origin || "").trim().replace(/\/+$/, "").toLowerCase();
  if (!norm) return false;
  return allowedWriteOriginsSet(env).has(norm);
}

function writeCorsHeaders(req, env) {
  const origin = req.headers.get("origin") || "";
  const out = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin"
  };
  if (origin && isAllowedWriteOrigin(origin, env)) {
    out["Access-Control-Allow-Origin"] = origin;
  }
  return out;
}

async function recordPackContributor(env, packKey, variantId, devHash, ipHash, now) {
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO pack_contributors (pack_key, variant_id, device_hash, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(packKey, variantId, devHash, ipHash || "", now).run();
  } catch (_e) { /* allow pre-migration D1 */ }
}

async function isGlobalDailyLimitReached(env, dayKey) {
  const limit = Number((env && env.GLOBAL_DAILY_WRITE_LIMIT) || 5000);
  if (!Number.isFinite(limit) || limit <= 0) return false;
  const row = await env.DB.prepare(
    "SELECT writes FROM daily_global WHERE day_key = ?"
  ).bind(dayKey).first();
  return !!(row && Number(row.writes || 0) >= limit);
}

async function checkAndBumpGlobalDailyLimit(env, dayKey) {
  const limit = Number((env && env.GLOBAL_DAILY_WRITE_LIMIT) || 5000);
  if (!Number.isFinite(limit) || limit <= 0) return { ok: true };
  await env.DB.prepare(
    "INSERT OR IGNORE INTO daily_global (day_key, writes) VALUES (?, 0)"
  ).bind(dayKey).run();
  const res = await env.DB.prepare(
    "UPDATE daily_global SET writes = writes + 1 WHERE day_key = ? AND writes < ?"
  ).bind(dayKey, limit).run();
  if (!res.meta || res.meta.changes === 0) {
    return { ok: false, error: "global_daily_limit" };
  }
  return { ok: true };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, extraHeaders)
  });
}

function normalizeText(text) {
  return String(text || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function sha256Bytes(str) {
  const buf = new TextEncoder().encode(String(str || ""));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

async function sha256Hex(str) {
  const bytes = await sha256Bytes(str);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function timingSafeEqualStr(a, b) {
  const ba = await sha256Bytes(String(a || ""));
  const bb = await sha256Bytes(String(b || ""));
  if (typeof crypto !== "undefined" && crypto.subtle && typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function randomHex(byteLen = 4) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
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

async function computeCuesDigest(cleanMap) {
  const entries = Object.entries(cleanMap || {})
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([fp, txt]) => fp + "=" + normalizeText(txt));
  return (await sha256Hex(entries.join("\n"))).slice(0, 16);
}

async function readJsonBounded(req, maxBytes) {
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > maxBytes) return { error: "payload_too_large", status: 413 };
  let buf;
  try {
    if (req.body && typeof req.body.getReader === "function") {
      const reader = req.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch (_e) { /* ignore */ }
            return { error: "payload_too_large", status: 413 };
          }
          chunks.push(value);
        }
      }
      if (total === 0) return { error: "empty_body", status: 400 };
      const merged = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) { merged.set(ch, off); off += ch.byteLength; }
      buf = merged.buffer;
    } else {
      buf = await req.arrayBuffer();
      if (buf.byteLength > maxBytes) return { error: "payload_too_large", status: 413 };
      if (buf.byteLength === 0) return { error: "empty_body", status: 400 };
    }
  } catch (_e) {
    return { error: "bad_body", status: 400 };
  }
  try {
    const txt = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    const data = JSON.parse(txt);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "bad_json", status: 400 };
    }
    return { data };
  } catch (_e) {
    return { error: "bad_json", status: 400 };
  }
}

function getSaltOrNull(env) {
  const salt = env && typeof env.DEVICE_SALT === "string" ? env.DEVICE_SALT.trim() : "";
  return salt.length >= 8 ? salt : null;
}

async function hashWithSalt(prefix, value, salt) {
  return sha256Hex(`${salt}:${prefix}:${String(value || "")}`);
}

function getClientIp(req) {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return cfIp;
  return "";
}

function bucketR2Key(targetLang, trackKind, prefix) {
  return `buckets/${targetLang}/${trackKind}/${prefix}.json`;
}

function bucketCacheUrl(reqUrl, targetLang, trackKind, prefix) {
  const u = new URL(reqUrl);
  u.pathname = `/v1/bucket/${encodeURIComponent(targetLang)}/${trackKind}/${prefix}.json`;
  u.search = "";
  return u.toString();
}

function sanitizeCues(cues, targetLang) {
  if (!Array.isArray(cues) || cues.length === 0 || cues.length > 500) {
    return { error: "invalid_cues" };
  }
  const clean = {};
  const freq = new Map();
  let count = 0;
  let spamHits = 0;
  let longHits = 0;
  let scriptHits = 0;
  const langBase = String(targetLang || "").toLowerCase().split("-")[0];
  const scriptRe = SCRIPT_RE[langBase] || null;
  for (const item of cues) {
    if (!item || typeof item !== "object") continue;
    const fp = String(item.fp || "");
    const text = String(item.text || "").trim();
    if (!CUE_FP_RE.test(fp) || !text || text.length > 400) continue;
    if (PURE_PUNCT_RE.test(text)) continue;
    if (SPAM_RE.test(text)) {
      spamHits++;
      continue;
    }
    clean[fp] = text;
    count++;
    if (text.length > 260) longHits++;
    if (scriptRe && scriptRe.test(text)) scriptHits++;
    const norm = normalizeText(text);
    if (norm) freq.set(norm, (freq.get(norm) || 0) + 1);
  }
  if (count === 0 || spamHits > Math.max(2, Math.floor(cues.length * 0.1))) {
    return { error: "cues_rejected" };
  }
  if (count >= 6) {
    let maxFreq = 0;
    for (const v of freq.values()) if (v > maxFreq) maxFreq = v;
    if (maxFreq / count >= 0.35) return { error: "low_quality_repetition" };
  }
  if (count >= 5 && longHits / count > 0.35) {
    return { error: "low_quality_length" };
  }
  if (scriptRe && count >= 5 && scriptHits / count < 0.35) {
    return { error: "low_quality_script" };
  }
  return { clean, count };
}

function rankVariantRows(rows) {
  return rows.slice().sort((a, b) => {
    const sa = a.status === "verified" ? 2 : a.status === "community" ? 1 : 0;
    const sb = b.status === "verified" ? 2 : b.status === "community" ? 1 : 0;
    if (sa !== sb) return sb - sa;
    const netA = Number(a.votes_up || 0) - Number(a.votes_down || 0);
    const netB = Number(b.votes_up || 0) - Number(b.votes_down || 0);
    if (netA !== netB) return netB - netA;
    if (a.votes_down !== b.votes_down) return a.votes_down - b.votes_down;
    if (Math.abs(a.coverage - b.coverage) > 0.05) return b.coverage - a.coverage;
    return b.updated_at - a.updated_at;
  });
}

async function consumePowNonce(env, powDigest, now) {
  const nonceHash = await sha256Hex("nonce:" + powDigest);
  const res = await env.DB.prepare(
    "INSERT OR IGNORE INTO pow_nonces (nonce_hash, created_at) VALUES (?, ?)"
  ).bind(nonceHash, now).run();
  if (!res.meta || res.meta.changes === 0) return false;
  // Best-effort opportunistic pruning of expired nonces (~2% of writes).
  if ((now & 63) === 0) {
    try {
      await env.DB.prepare("DELETE FROM pow_nonces WHERE created_at < ?")
        .bind(now - NONCE_TTL_MS).run();
    } catch (_e) { /* best-effort */ }
  }
  return true;
}

async function checkAndBumpIpLimit(env, ipHash, kind, dayKey, now) {
  if (!ipHash) return { ok: true };
  const dailyMax = kind === "report"
    ? Number(env.DAILY_IP_REPORT_LIMIT || 20)
    : kind === "upvote"
      ? Number(env.DAILY_IP_UPVOTE_LIMIT || 40)
      : Number(env.DAILY_IP_CONTRIB_LIMIT || 80);
  const tsCol = kind === "report" ? "last_report" : (kind === "upvote" ? "last_upvote" : "last_write");
  const cooldownMs = kind === "contrib" ? 5000 : 2000;

  await env.DB.prepare(
    "INSERT OR IGNORE INTO ip_limits (ip_hash, day_key, day_contribs, day_reports, day_upvotes, last_write, last_report, last_upvote) VALUES (?, ?, 0, 0, 0, 0, 0, 0)"
  ).bind(ipHash, dayKey).run();

  const col = kind === "report" ? "day_reports" : (kind === "upvote" ? "day_upvotes" : "day_contribs");
  const res = await env.DB.prepare(
    `UPDATE ip_limits
     SET day_contribs = CASE WHEN day_key = ? THEN day_contribs ELSE 0 END + ?,
         day_reports  = CASE WHEN day_key = ? THEN day_reports  ELSE 0 END + ?,
         day_upvotes  = CASE WHEN day_key = ? THEN day_upvotes  ELSE 0 END + ?,
         day_key = ?,
         ${tsCol} = ?
     WHERE ip_hash = ?
       AND (day_key != ? OR ${col} < ?)
       AND (? - ${tsCol} >= ?)`
  ).bind(
    dayKey, kind === "contrib" ? 1 : 0,
    dayKey, kind === "report" ? 1 : 0,
    dayKey, kind === "upvote" ? 1 : 0,
    dayKey,
    now,
    ipHash,
    dayKey, dailyMax,
    now, cooldownMs
  ).run();

  if (!res.meta || res.meta.changes === 0) {
    return { ok: false, error: "ip_rate_limited" };
  }
  return { ok: true };
}

// Object-store adapter: uses the bound R2 bucket when present, or falls back
// to D1's blob_store table so the Worker deploys on the card-free free tier.
function getStore(env) {
  if (env && env.BUCKET) return env.BUCKET;
  const db = env.DB;
  return {
    async get(key) {
      const row = await db.prepare("SELECT body FROM blob_store WHERE key = ?").bind(key).first();
      if (!row || typeof row.body !== "string") return null;
      return {
        async text() { return row.body; },
        async json() { return JSON.parse(row.body); }
      };
    },
    async put(key, val) {
      const body = typeof val === "string" ? val : JSON.stringify(val);
      await db.prepare(
        `INSERT INTO blob_store (key, body, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`
      ).bind(key, body, Date.now()).run();
    },
    async delete(key) {
      await db.prepare("DELETE FROM blob_store WHERE key = ?").bind(key).run();
    },
    async list({ prefix = "" } = {}) {
      const safePrefix = String(prefix || "").replace(/[%_\\]/g, "\\$&");
      const { results } = await db.prepare(
        "SELECT key, updated_at FROM blob_store WHERE key LIKE ? ESCAPE '\\'"
      ).bind(safePrefix + "%").all();
      return {
        objects: (results || []).map((r) => ({
          key: r.key,
          uploaded: new Date(Number(r.updated_at || 0)).toISOString()
        }))
      };
    }
  };
}

async function pruneOldRevs(env, packKey, variantId, keepKey) {
  const store = getStore(env);
  if (typeof store.list !== "function" || typeof store.delete !== "function") return;
  try {
    const listed = await store.list({ prefix: `packs/${packKey}/${variantId}/` });
    const objs = (listed && Array.isArray(listed.objects)) ? listed.objects.slice() : [];
    if (objs.length <= KEEP_REVS) return;
    objs.sort((a, b) => Number(new Date(b.uploaded || 0)) - Number(new Date(a.uploaded || 0)));
    for (const o of objs.slice(KEEP_REVS)) {
      if (o && o.key && o.key !== keepKey) {
        await store.delete(o.key);
      }
    }
  } catch (_e) { /* best-effort */ }
}

async function rebuildBucket(env, reqUrl, targetLang, trackKind, prefix) {
  const maxVariants = Number(env.MAX_VARIANTS_PER_PACK || 3);
  const maxPacks = Number(env.MAX_PACKS_PER_BUCKET || 60);
  const maxBytes = Number(env.MAX_BUCKET_BYTES || 1500000);

  const { results } = await env.DB.prepare(
    `SELECT pack_key, variant_id, provider, model, status, coverage, cue_count, total_cues,
            rev, r2_key, votes_down, votes_up, contributors, updated_at
     FROM packs
     WHERE target_lang = ? AND track_kind = ? AND prefix = ? AND status IN ('community', 'verified')`
  ).bind(targetLang, trackKind, prefix).all();

  const byPack = new Map();
  for (const row of (results || [])) {
    if (!byPack.has(row.pack_key)) byPack.set(row.pack_key, []);
    byPack.get(row.pack_key).push(row);
  }

  // Keep verified, higher-coverage, most-recently-updated packs first when a
  // bucket approaches its pack cap.
  const rankedPacks = [...byPack.entries()].sort((a, b) => {
    const ta = rankVariantRows(a[1])[0];
    const tb = rankVariantRows(b[1])[0];
    const sa = ta.status === "verified" ? 2 : 1;
    const sb = tb.status === "verified" ? 2 : 1;
    if (sa !== sb) return sb - sa;
    return tb.updated_at - ta.updated_at;
  }).slice(0, maxPacks);

  const entries = {};
  let approxBytes = 64;
  for (const [packKey, rows] of rankedPacks) {
    const top = rankVariantRows(rows).slice(0, maxVariants);
    const variants = [];
    for (const r of top) {
      const obj = await getStore(env).get(r.r2_key);
      if (!obj) continue;
      let doc;
      try { doc = await obj.json(); } catch (_e) { continue; }
      if (!doc || !doc.cues || typeof doc.cues !== "object") continue;
      variants.push({
        variantId: r.variant_id,
        provider: r.provider,
        model: r.model,
        status: r.status,
        coverage: Number(Number(r.coverage || 0).toFixed(3)),
        cueCount: r.cue_count,
        rev: r.rev,
        votesDown: r.votes_down,
        votesUp: Number(r.votes_up || 0),
        contributors: r.contributors,
        cues: doc.cues
      });
    }
    if (!variants.length) continue;
    const entrySize = JSON.stringify(variants).length + packKey.length + 24;
    if (approxBytes + entrySize > maxBytes && Object.keys(entries).length > 0) break;
    entries[packKey] = { variants };
    approxBytes += entrySize;
  }

  const payload = JSON.stringify({
    schema: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    entries
  });
  await getStore(env).put(bucketR2Key(targetLang, trackKind, prefix), payload, {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  });
  try {
    await caches.default.delete(bucketCacheUrl(reqUrl, targetLang, trackKind, prefix));
  } catch (_e) { /* edge cache purge is best-effort */ }
}

async function handleBucketGet(req, env, targetLang, trackKind, prefix) {
  if (!LANG_RE.test(targetLang) || !KIND_RE.test(trackKind) || !PREFIX_RE.test(prefix)) {
    return jsonResponse({ error: "bad_bucket_params" }, 400, READ_CORS_HEADERS);
  }
  const cacheKey = new Request(bucketCacheUrl(req.url, targetLang, trackKind, prefix), { method: "GET" });
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const obj = await getStore(env).get(bucketR2Key(targetLang, trackKind, prefix));
  const body = obj ? await obj.text() : JSON.stringify({ schema: SCHEMA_VERSION, entries: {} });
  const res = new Response(body, {
    status: 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=60"
    }, READ_CORS_HEADERS)
  });
  try { await caches.default.put(cacheKey, res.clone()); } catch (_e) { /* ignore */ }
  return res;
}

async function handleContrib(req, env) {
  const cors = writeCorsHeaders(req, env);
  if (isReadOnly(env)) {
    return jsonResponse({ error: "read_only" }, 503, cors);
  }
  if (!isAllowedWriteOrigin(req.headers.get("origin") || "", env)) {
    return jsonResponse({ error: "origin_not_allowed" }, 403, cors);
  }
  const salt = getSaltOrNull(env);
  if (!salt) return jsonResponse({ error: "server_misconfigured" }, 503, cors);

  const read = await readJsonBounded(req, MAX_CONTRIB_BYTES);
  if (read.error) return jsonResponse({ error: read.error }, read.status, cors);
  const body = read.data;

  const videoHash = String(body.videoHash || "").toLowerCase();
  const srcLang = String(body.srcLang || "").trim().toLowerCase();
  const trackFp = String(body.trackFp || "").toLowerCase();
  const packKey = String(body.packKey || "").toLowerCase();
  const targetLang = String(body.targetLang || "");
  const trackKind = String(body.trackKind || "");
  const provider = String(body.provider || "").toLowerCase();
  const model = String(body.model || "").trim();
  const deviceId = String(body.deviceId || "").trim();
  const powNonce = String(body.powNonce || "");
  const rawTotalCues = Number(body.totalCues) || 0;

  if (!HEX64_RE.test(videoHash) || !LANG_RE.test(srcLang) || !TRACK_FP_RE.test(trackFp) ||
      !PACK_KEY_RE.test(packKey) || !LANG_RE.test(targetLang) || !KIND_RE.test(trackKind) ||
      !ALLOWED_PROVIDERS.has(provider) || !MODEL_RE.test(model) ||
      deviceId.length < 16 || deviceId.length > 96 || !powNonce || powNonce.length > 64) {
    return jsonResponse({ error: "invalid_fields" }, 400, cors);
  }

  // Strictly bind packKey and bucket prefix to the video + track metadata.
  const expectedPackKey = await computePackKey(videoHash, srcLang, trackKind, trackFp, targetLang);
  if (expectedPackKey !== packKey) {
    return jsonResponse({ error: "pack_key_mismatch" }, 400, cors);
  }

  const parsed = sanitizeCues(body.cues, targetLang);
  if (!parsed || parsed.error) {
    return jsonResponse({ error: (parsed && parsed.error) || "cues_rejected" }, 400, cors);
  }

  const cuesDig = await computeCuesDigest(parsed.clean);
  const powBits = Number(env.POW_BITS || 15);
  const clientDeviceHash = await sha256Hex(deviceId);
  const powDigest = await sha256Hex(`${clientDeviceHash}:${packKey}:${cuesDig}:${powNonce}`);
  if (!hasLeadingZeroBits(powDigest, powBits)) {
    return jsonResponse({ error: "bad_pow" }, 403, cors);
  }

  const blocked = await env.DB.prepare("SELECT video_hash FROM takedowns WHERE video_hash = ?")
    .bind(videoHash).first();
  if (blocked) return jsonResponse({ error: "takedown" }, 451, cors);

  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const devHash = await hashWithSalt("dev", deviceId, salt);
  const rawIp = getClientIp(req);
  const ipHash = rawIp ? await hashWithSalt("ip", rawIp, salt) : "";

  // Read-only replay & device eligibility checks BEFORE consuming nonce or IP quota.
  const nonceHash = await sha256Hex("nonce:" + powDigest);
  const seenNonce = await env.DB.prepare(
    "SELECT 1 AS hit FROM pow_nonces WHERE nonce_hash = ?"
  ).bind(nonceHash).first();
  if (seenNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  const dailyLimit = Number(env.DAILY_CONTRIB_LIMIT || 40);
  const devState = await env.DB.prepare(
    "SELECT report_strikes, day_key, day_contribs, last_contrib FROM devices WHERE device_hash = ?"
  ).bind(devHash).first();
  if (devState && devState.report_strikes >= 5) {
    return jsonResponse({ error: "device_suspended" }, 403, cors);
  }
  if (devState && ((devState.day_key === dayKey && devState.day_contribs >= dailyLimit) ||
      (now - Number(devState.last_contrib || 0) < 10000))) {
    return jsonResponse({ error: "daily_limit_or_cooldown" }, 429, cors);
  }

  const ipCheck = await checkAndBumpIpLimit(env, ipHash, "contrib", dayKey, now);
  if (!ipCheck.ok) return jsonResponse({ error: ipCheck.error }, 429, cors);

  if (await isGlobalDailyLimitReached(env, dayKey)) {
    return jsonResponse({ error: "global_daily_limit" }, 503, cors);
  }

  const freshNonce = await consumePowNonce(env, powDigest, now);
  if (!freshNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  const globalCheck = await checkAndBumpGlobalDailyLimit(env, dayKey);
  if (!globalCheck.ok) return jsonResponse({ error: globalCheck.error }, 503, cors);

  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (device_hash, first_seen, good_count, report_strikes, day_key, day_contribs, report_day_key, day_reports, last_contrib)
     VALUES (?, ?, 0, 0, ?, 0, '', 0, 0)`
  ).bind(devHash, now, dayKey).run();

  const devBump = await env.DB.prepare(
    `UPDATE devices
     SET day_contribs = CASE WHEN day_key = ? THEN day_contribs ELSE 0 END + 1,
         day_key = ?,
         last_contrib = ?,
         good_count = good_count + 1
     WHERE device_hash = ?
       AND report_strikes < 5
       AND (day_key != ? OR day_contribs < ?)
       AND (? - last_contrib >= 10000)`
  ).bind(dayKey, dayKey, now, devHash, dayKey, dailyLimit, now).run();

  if (!devBump.meta || devBump.meta.changes === 0) {
    return jsonResponse({ error: "daily_limit_or_cooldown" }, 429, cors);
  }

  const prefix = videoHash.slice(0, 4);
  const variantSlug = (provider + "_" + model.toLowerCase().replace(/[^a-z0-9]+/g, "-"))
    .replace(/^-+|-+$/g, "").slice(0, 44);
  const variantId = VARIANT_RE.test(variantSlug) ? variantSlug : provider;
  const maxCuesPerPack = Number(env.MAX_CUES_PER_PACK || 4000);
  const maxVariants = Number(env.MAX_VARIANTS_PER_PACK || 3);

  const existing = await env.DB.prepare(
    "SELECT * FROM packs WHERE pack_key = ? AND variant_id = ?"
  ).bind(packKey, variantId).first();

  let mergedCues = {};
  let rev = 1;
  let contributors = 1;
  let status = "community";
  let effectiveTotal = Math.max(20, Math.min(20000, rawTotalCues || 0), parsed.count);

  if (existing) {
    if (existing.status === "takedown" || existing.status === "flagged") {
      return jsonResponse({ error: "variant_closed" }, 409, cors);
    }
    if (existing.video_hash !== videoHash || existing.prefix !== prefix ||
        existing.target_lang !== targetLang || existing.track_kind !== trackKind ||
        (existing.src_lang && existing.src_lang !== srcLang) ||
        (existing.track_fp && existing.track_fp !== trackFp)) {
      return jsonResponse({ error: "pack_binding_conflict" }, 409, cors);
    }
    const prevObj = await getStore(env).get(existing.r2_key);
    if (prevObj) {
      try {
        const prevDoc = await prevObj.json();
        if (prevDoc && prevDoc.cues && typeof prevDoc.cues === "object") {
          mergedCues = Object.assign({}, prevDoc.cues);
        }
      } catch (_e) { /* start fresh */ }
    }
    let added = 0;
    let exactMatches = 0;
    const isDifferentDevice = existing.last_device_hash !== devHash;
    const isDifferentIp = !ipHash || !existing.last_ip_hash || existing.last_ip_hash !== ipHash;
    for (const [fp, txt] of Object.entries(parsed.clean)) {
      if (!(fp in mergedCues)) {
        if (Object.keys(mergedCues).length < maxCuesPerPack) {
          mergedCues[fp] = txt;
          added++;
        }
      } else if (isDifferentDevice && normalizeText(mergedCues[fp]) === normalizeText(txt)) {
        exactMatches++;
      }
    }
    const cueCount = Object.keys(mergedCues).length;
    effectiveTotal = Math.max(20, existing.total_cues || 0, Math.min(20000, rawTotalCues || 0), cueCount);
    const coverage = Math.min(1, cueCount / effectiveTotal);
    const neededMatches = Math.max(5, Math.ceil(Math.min(cueCount, parsed.count) * 0.2));
    const canCorroborate = isDifferentDevice && isDifferentIp && exactMatches >= neededMatches;

    rev = existing.rev + 1;
    contributors = existing.contributors + (canCorroborate ? 1 : 0);
    status = (contributors >= 2 && coverage >= 0.5) ? "verified" : existing.status;

    if (added === 0 && contributors === existing.contributors && status === existing.status) {
      return jsonResponse({ ok: true, merged: 0, added: 0, status, variantId }, 200, cors);
    }

    const r2Key = `packs/${packKey}/${variantId}/rev-${rev}-${randomHex(4)}.json`;
    await getStore(env).put(r2Key, JSON.stringify({
      schema: SCHEMA_VERSION,
      packKey,
      variantId,
      provider,
      model,
      rev,
      updatedAt: new Date(now).toISOString(),
      cues: mergedCues
    }), { httpMetadata: { contentType: "application/json; charset=utf-8" } });

    const upd = await env.DB.prepare(
      `UPDATE packs
       SET status = ?, coverage = ?, cue_count = ?, total_cues = ?, rev = ?, r2_key = ?,
           contributors = ?, last_device_hash = ?, last_ip_hash = ?, updated_at = ?,
           src_lang = CASE WHEN src_lang = '' THEN ? ELSE src_lang END,
           track_fp = CASE WHEN track_fp = '' THEN ? ELSE track_fp END
       WHERE pack_key = ? AND variant_id = ? AND rev = ? AND status IN ('community', 'verified')`
    ).bind(
      status, coverage, cueCount, effectiveTotal, rev, r2Key,
      contributors, devHash, ipHash, now,
      srcLang, trackFp,
      packKey, variantId, existing.rev
    ).run();

    if (!upd.meta || upd.meta.changes === 0) {
      try { const st = getStore(env); if (typeof st.delete === "function") await st.delete(r2Key); } catch (_e) { /* ignore */ }
      return jsonResponse({ error: "conflict_retry" }, 409, cors);
    }
    await recordPackContributor(env, packKey, variantId, devHash, ipHash, now);

    await pruneOldRevs(env, packKey, variantId, r2Key);
    await rebuildBucket(env, req.url, targetLang, trackKind, prefix);
    return jsonResponse({ ok: true, added, variantId, status, cueCount, coverage, rev }, 200, cors);
  }

  // New variant path: enforce bucket pack cap & per-pack variant cap.
  const bucketPackCount = await env.DB.prepare(
    `SELECT COUNT(DISTINCT pack_key) AS n FROM packs
     WHERE target_lang = ? AND track_kind = ? AND prefix = ? AND status IN ('community', 'verified')`
  ).bind(targetLang, trackKind, prefix).first();
  const maxPacks = Number(env.MAX_PACKS_PER_BUCKET || 60);
  const existingForPack = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM packs WHERE pack_key = ? AND status IN ('community', 'verified')"
  ).bind(packKey).first();

  if (existingForPack && existingForPack.n >= maxVariants) {
    return jsonResponse({ ok: true, skipped: "variants_full" }, 200, cors);
  }
  if ((!existingForPack || existingForPack.n === 0) &&
      bucketPackCount && bucketPackCount.n >= maxPacks) {
    return jsonResponse({ error: "bucket_full" }, 429, cors);
  }

  mergedCues = parsed.clean;
  const cueCount = Object.keys(mergedCues).length;
  const coverage = Math.min(1, cueCount / effectiveTotal);
  const r2Key = `packs/${packKey}/${variantId}/rev-1-${randomHex(4)}.json`;

  await getStore(env).put(r2Key, JSON.stringify({
    schema: SCHEMA_VERSION,
    packKey,
    variantId,
    provider,
    model,
    rev: 1,
    updatedAt: new Date(now).toISOString(),
    cues: mergedCues
  }), { httpMetadata: { contentType: "application/json; charset=utf-8" } });

  const ins = await env.DB.prepare(
    `INSERT OR IGNORE INTO packs (pack_key, variant_id, video_hash, prefix, src_lang, track_fp,
       target_lang, track_kind, provider, model, status, coverage, cue_count, total_cues,
       rev, r2_key, votes_down, contributors, last_device_hash, last_ip_hash, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'community', ?, ?, ?, 1, ?, 0, 1, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM takedowns WHERE video_hash = ?)`
  ).bind(
    packKey, variantId, videoHash, prefix, srcLang, trackFp,
    targetLang, trackKind, provider, model, coverage, cueCount, effectiveTotal,
    r2Key, devHash, ipHash, now,
    videoHash
  ).run();

  if (!ins.meta || ins.meta.changes === 0) {
    try { const st = getStore(env); if (typeof st.delete === "function") await st.delete(r2Key); } catch (_e) { /* ignore */ }
    const tdNow = await env.DB.prepare("SELECT video_hash FROM takedowns WHERE video_hash = ?")
      .bind(videoHash).first();
    if (tdNow) return jsonResponse({ error: "takedown" }, 451, cors);
    return jsonResponse({ error: "conflict_retry" }, 409, cors);
  }
  await recordPackContributor(env, packKey, variantId, devHash, ipHash, now);

  await rebuildBucket(env, req.url, targetLang, trackKind, prefix);
  return jsonResponse({ ok: true, added: cueCount, variantId, status: "community", cueCount, coverage, rev: 1 }, 200, cors);
}

async function handleReport(req, env) {
  const cors = writeCorsHeaders(req, env);
  if (isReadOnly(env)) {
    return jsonResponse({ error: "read_only" }, 503, cors);
  }
  if (!isAllowedWriteOrigin(req.headers.get("origin") || "", env)) {
    return jsonResponse({ error: "origin_not_allowed" }, 403, cors);
  }
  const salt = getSaltOrNull(env);
  if (!salt) return jsonResponse({ error: "server_misconfigured" }, 503, cors);

  const read = await readJsonBounded(req, MAX_SMALL_POST_BYTES);
  if (read.error) return jsonResponse({ error: read.error }, read.status, cors);
  const body = read.data;

  const packKey = String(body.packKey || "").toLowerCase();
  const variantId = String(body.variantId || "");
  const deviceId = String(body.deviceId || "").trim();
  const powNonce = String(body.powNonce || "");
  const reason = String(body.reason || "quality").slice(0, 64);

  if (!PACK_KEY_RE.test(packKey) || !VARIANT_RE.test(variantId) ||
      deviceId.length < 16 || deviceId.length > 96 || !powNonce || powNonce.length > 64) {
    return jsonResponse({ error: "invalid_fields" }, 400, cors);
  }

  const row = await env.DB.prepare(
    "SELECT * FROM packs WHERE pack_key = ? AND variant_id = ?"
  ).bind(packKey, variantId).first();
  if (!row || row.status === "takedown") {
    return jsonResponse({ error: "not_found" }, 404, cors);
  }

  const powBits = Number(env.POW_BITS || 15);
  const clientDeviceHash = await sha256Hex(deviceId);
  const powDigest = await sha256Hex(`${clientDeviceHash}:${packKey}:${variantId}:report:${powNonce}`);
  if (!hasLeadingZeroBits(powDigest, powBits)) {
    return jsonResponse({ error: "bad_pow" }, 403, cors);
  }

  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const devHash = await hashWithSalt("dev", deviceId, salt);
  const rawIp = getClientIp(req);
  const ipHash = rawIp ? await hashWithSalt("ip", rawIp, salt) : "";

  const repNonceHash = await sha256Hex("nonce:" + powDigest);
  const seenRepNonce = await env.DB.prepare(
    "SELECT 1 AS hit FROM pow_nonces WHERE nonce_hash = ?"
  ).bind(repNonceHash).first();
  if (seenRepNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  // Idempotency BEFORE quotas/cooldowns: repeat flags from the same device
  // must return 200 deduped without burning daily quota or IP cooldown.
  const existingRep = await env.DB.prepare(
    "SELECT 1 AS hit FROM reports WHERE pack_key = ? AND variant_id = ? AND device_hash = ?"
  ).bind(packKey, variantId, devHash).first();
  if (existingRep) {
    return jsonResponse({ ok: true, deduped: true }, 200, cors);
  }

  if (await isGlobalDailyLimitReached(env, dayKey)) {
    return jsonResponse({ error: "global_daily_limit" }, 503, cors);
  }

  const freshNonce = await consumePowNonce(env, powDigest, now);
  if (!freshNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  const globalRepCheck = await checkAndBumpGlobalDailyLimit(env, dayKey);
  if (!globalRepCheck.ok) return jsonResponse({ error: globalRepCheck.error }, 503, cors);

  const ipCheck = await checkAndBumpIpLimit(env, ipHash, "report", dayKey, now);
  if (!ipCheck.ok) return jsonResponse({ error: ipCheck.error }, 429, cors);

  const dailyReportMax = Number(env.DAILY_REPORT_LIMIT || 10);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (device_hash, first_seen, good_count, report_strikes, day_key, day_contribs, report_day_key, day_reports, last_contrib)
     VALUES (?, ?, 0, 0, ?, 0, ?, 0, 0)`
  ).bind(devHash, now, dayKey, dayKey).run();

  const devRepBump = await env.DB.prepare(
    `UPDATE devices
     SET day_reports = CASE WHEN report_day_key = ? THEN day_reports ELSE 0 END + 1,
         report_day_key = ?
     WHERE device_hash = ?
       AND (report_day_key != ? OR day_reports < ?)`
  ).bind(dayKey, dayKey, devHash, dayKey, dailyReportMax).run();
  if (!devRepBump.meta || devRepBump.meta.changes === 0) {
    return jsonResponse({ error: "daily_report_limit" }, 429, cors);
  }

  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO reports (pack_key, variant_id, device_hash, ip_hash, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(packKey, variantId, devHash, ipHash, reason, now).run();

  if (!inserted.meta || inserted.meta.changes === 0) {
    return jsonResponse({ ok: true, deduped: true }, 200, cors);
  }

  const counts = await env.DB.prepare(
    `SELECT COUNT(DISTINCT r.device_hash) AS devs,
            COUNT(DISTINCT NULLIF(r.ip_hash, '')) AS ips,
            SUM(CASE WHEN d.first_seen IS NOT NULL AND (? - d.first_seen) >= ? THEN 1.0 ELSE 0.5 END) AS weighted_downs
     FROM reports r
     LEFT JOIN devices d ON d.device_hash = r.device_hash
     WHERE r.pack_key = ? AND r.variant_id = ?`
  ).bind(now, DEVICE_AGE_FULL_MS, packKey, variantId).first();
  const upRow = await env.DB.prepare(
    "SELECT COUNT(DISTINCT device_hash) AS ups FROM upvotes WHERE pack_key = ? AND variant_id = ?"
  ).bind(packKey, variantId).first();
  const distinctDevs = Number((counts && counts.devs) || 1);
  const distinctIps = Number((counts && counts.ips) || 0);
  const weightedDowns = Number((counts && counts.weighted_downs) || 0.5);
  const votesUp = Number((upRow && upRow.ups) || 0);
  const isVerified = row.status === "verified";
  const hideThreshold = isVerified
    ? Number(env.VERIFIED_REPORT_HIDE_THRESHOLD || 10)
    : Number(env.REPORT_HIDE_THRESHOLD || 5);
  const minIps = isVerified ? 4 : 2;
  const minNet = isVerified ? 6 : 3;
  const minRatio = isVerified ? 0.65 : 0.60;
  const meetsIpDiversity = distinctIps === 0 || distinctIps >= minIps;
  const netDown = weightedDowns - votesUp;
  const downRatio = weightedDowns / Math.max(1, weightedDowns + votesUp);
  const shouldFlag = row.status !== "flagged" &&
    weightedDowns >= hideThreshold &&
    meetsIpDiversity &&
    netDown >= minNet &&
    downRatio >= minRatio;
  const nextStatus = shouldFlag ? "flagged" : row.status;

  const upd = await env.DB.prepare(
    `UPDATE packs SET votes_down = ?, votes_up = ?, status = ?, updated_at = ?
     WHERE pack_key = ? AND variant_id = ? AND status != 'takedown'`
  ).bind(distinctDevs, votesUp, nextStatus, now, packKey, variantId).run();

  // Strike the contributor only on the single transition into flagged.
  if (shouldFlag && upd.meta && upd.meta.changes > 0 && row.last_device_hash) {
    await env.DB.prepare(
      "UPDATE devices SET report_strikes = report_strikes + 1 WHERE device_hash = ?"
    ).bind(row.last_device_hash).run();
  }

  await rebuildBucket(env, req.url, row.target_lang, row.track_kind, row.prefix);
  return jsonResponse({ ok: true, votesDown: distinctDevs, weightedDowns, votesUp, status: nextStatus }, 200, cors);
}

async function handleUpvote(req, env) {
  const cors = writeCorsHeaders(req, env);
  if (isReadOnly(env)) {
    return jsonResponse({ error: "read_only" }, 503, cors);
  }
  if (!isAllowedWriteOrigin(req.headers.get("origin") || "", env)) {
    return jsonResponse({ error: "origin_not_allowed" }, 403, cors);
  }
  const salt = getSaltOrNull(env);
  if (!salt) return jsonResponse({ error: "server_misconfigured" }, 503, cors);

  const read = await readJsonBounded(req, MAX_SMALL_POST_BYTES);
  if (read.error) return jsonResponse({ error: read.error }, read.status, cors);
  const body = read.data;

  const packKey = String(body.packKey || "").toLowerCase();
  const variantId = String(body.variantId || "");
  const deviceId = String(body.deviceId || "").trim();
  const powNonce = String(body.powNonce || "");

  if (!PACK_KEY_RE.test(packKey) || !VARIANT_RE.test(variantId) ||
      deviceId.length < 16 || deviceId.length > 96 || !powNonce || powNonce.length > 64) {
    return jsonResponse({ error: "invalid_fields" }, 400, cors);
  }

  const row = await env.DB.prepare(
    "SELECT * FROM packs WHERE pack_key = ? AND variant_id = ?"
  ).bind(packKey, variantId).first();
  if (!row || (row.status !== "community" && row.status !== "verified")) {
    return jsonResponse({ error: "not_found" }, 404, cors);
  }

  const powBits = Number(env.POW_BITS || 15);
  const clientDeviceHash = await sha256Hex(deviceId);
  const powDigest = await sha256Hex(`${clientDeviceHash}:${packKey}:${variantId}:upvote:${powNonce}`);
  if (!hasLeadingZeroBits(powDigest, powBits)) {
    return jsonResponse({ error: "bad_pow" }, 403, cors);
  }

  const now = Date.now();
  const dayKey = new Date(now).toISOString().slice(0, 10);
  const devHash = await hashWithSalt("dev", deviceId, salt);
  const rawIp = getClientIp(req);
  const ipHash = rawIp ? await hashWithSalt("ip", rawIp, salt) : "";

  const upNonceHash = await sha256Hex("nonce:" + powDigest);
  const seenUpNonce = await env.DB.prepare(
    "SELECT 1 AS hit FROM pow_nonces WHERE nonce_hash = ?"
  ).bind(upNonceHash).first();
  if (seenUpNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  // Idempotency BEFORE quotas/cooldowns: repeat upvotes from the same device
  // must return 200 deduped without burning daily quota or IP cooldown.
  const existingUp = await env.DB.prepare(
    "SELECT 1 AS hit FROM upvotes WHERE pack_key = ? AND variant_id = ? AND device_hash = ?"
  ).bind(packKey, variantId, devHash).first();
  if (existingUp) {
    return jsonResponse({ ok: true, deduped: true, votesUp: Number(row.votes_up || 0) }, 200, cors);
  }

  let isSelf = row.last_device_hash === devHash ||
    !!(ipHash && row.last_ip_hash && row.last_ip_hash === ipHash);
  if (!isSelf) {
    try {
      const hit = await env.DB.prepare(
        `SELECT 1 AS hit FROM pack_contributors
         WHERE pack_key = ? AND variant_id = ?
           AND (device_hash = ? OR (? != '' AND ip_hash = ?))
         LIMIT 1`
      ).bind(packKey, variantId, devHash, ipHash || "", ipHash || "").first();
      if (hit) isSelf = true;
    } catch (_e) { /* pre-migration D1 */ }
  }
  if (isSelf) {
    return jsonResponse({ error: "self_upvote_not_allowed" }, 403, cors);
  }

  if (await isGlobalDailyLimitReached(env, dayKey)) {
    return jsonResponse({ error: "global_daily_limit" }, 503, cors);
  }

  const freshNonce = await consumePowNonce(env, powDigest, now);
  if (!freshNonce) return jsonResponse({ error: "pow_replayed" }, 403, cors);

  const globalUpCheck = await checkAndBumpGlobalDailyLimit(env, dayKey);
  if (!globalUpCheck.ok) return jsonResponse({ error: globalUpCheck.error }, 503, cors);

  const ipCheck = await checkAndBumpIpLimit(env, ipHash, "upvote", dayKey, now);
  if (!ipCheck.ok) return jsonResponse({ error: ipCheck.error }, 429, cors);

  const dailyUpMax = Number(env.DAILY_UPVOTE_LIMIT || 20);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO devices (device_hash, first_seen, good_count, report_strikes, day_key, day_contribs, report_day_key, day_reports, up_day_key, day_upvotes, last_contrib)
     VALUES (?, ?, 0, 0, ?, 0, '', 0, ?, 0, 0)`
  ).bind(devHash, now, dayKey, dayKey).run();

  const devUpBump = await env.DB.prepare(
    `UPDATE devices
     SET day_upvotes = CASE WHEN up_day_key = ? THEN day_upvotes ELSE 0 END + 1,
         up_day_key = ?
     WHERE device_hash = ?
       AND (up_day_key != ? OR day_upvotes < ?)`
  ).bind(dayKey, dayKey, devHash, dayKey, dailyUpMax).run();
  if (!devUpBump.meta || devUpBump.meta.changes === 0) {
    return jsonResponse({ error: "daily_upvote_limit" }, 429, cors);
  }

  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO upvotes (pack_key, variant_id, device_hash, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(packKey, variantId, devHash, ipHash, now).run();

  if (!inserted.meta || inserted.meta.changes === 0) {
    return jsonResponse({ ok: true, deduped: true, votesUp: Number(row.votes_up || 0) }, 200, cors);
  }

  const upCount = await env.DB.prepare(
    "SELECT COUNT(DISTINCT device_hash) AS ups FROM upvotes WHERE pack_key = ? AND variant_id = ?"
  ).bind(packKey, variantId).first();
  const votesUp = Number((upCount && upCount.ups) || 1);

  await env.DB.prepare(
    "UPDATE packs SET votes_up = ?, updated_at = ? WHERE pack_key = ? AND variant_id = ?"
  ).bind(votesUp, now, packKey, variantId).run();

  await rebuildBucket(env, req.url, row.target_lang, row.track_kind, row.prefix);
  return jsonResponse({ ok: true, votesUp }, 200, cors);
}

async function handleTakedown(req, env) {
  const cors = writeCorsHeaders(req, env);
  if (!env.ADMIN_TOKEN || String(env.ADMIN_TOKEN).length < 16) {
    return jsonResponse({ error: "server_misconfigured" }, 503, cors);
  }
  const auth = req.headers.get("authorization") || "";
  const okAuth = await timingSafeEqualStr(auth, "Bearer " + env.ADMIN_TOKEN);
  if (!okAuth) return jsonResponse({ error: "unauthorized" }, 401, cors);

  const read = await readJsonBounded(req, MAX_SMALL_POST_BYTES);
  if (read.error) return jsonResponse({ error: read.error }, read.status, cors);
  const body = read.data;

  const videoHash = HEX64_RE.test(String(body.videoHash || "").toLowerCase())
    ? String(body.videoHash).toLowerCase()
    : (body.videoId ? await sha256Hex(String(body.videoId)) : "");
  if (!HEX64_RE.test(videoHash)) return jsonResponse({ error: "invalid_video" }, 400, cors);

  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO takedowns (video_hash, reason, created_at) VALUES (?, ?, ?)"
  ).bind(videoHash, String(body.reason || "takedown").slice(0, 120), now).run();

  const { results } = await env.DB.prepare(
    "SELECT DISTINCT target_lang, track_kind, prefix FROM packs WHERE video_hash = ?"
  ).bind(videoHash).all();

  await env.DB.prepare("UPDATE packs SET status = 'takedown', updated_at = ? WHERE video_hash = ?")
    .bind(now, videoHash).run();

  for (const b of (results || [])) {
    await rebuildBucket(env, req.url, b.target_lang, b.track_kind, b.prefix);
  }
  return jsonResponse({ ok: true, videoHash, rebuiltBuckets: (results || []).length }, 200, cors);
}

async function handleStatsGet(req, env) {
  const u = new URL(req.url);
  u.pathname = "/v1/stats";
  u.search = "";
  const cacheKey = new Request(u.toString(), { method: "GET" });
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit;

  const now = Date.now();
  let doc = null;
  const obj = await getStore(env).get("meta/stats.json");
  if (obj) {
    try { doc = await obj.json(); } catch (_e) { doc = null; }
  }
  if (!doc || typeof doc.ts !== "number" || typeof doc.contributors !== "number" || now - doc.ts >= STATS_TTL_MS) {
    const row = await env.DB.prepare(
      `SELECT COUNT(DISTINCT video_hash) AS videos,
              COUNT(*) AS packs,
              COALESCE(SUM(cue_count), 0) AS cues
       FROM packs
       WHERE status IN ('community', 'verified')`
    ).first();
    const devRow = await env.DB.prepare(
      `SELECT COUNT(*) AS contributors
       FROM devices
       WHERE good_count > 0 AND report_strikes < 5`
    ).first();
    doc = {
      schema: SCHEMA_VERSION,
      ok: true,
      videos: Number((row && row.videos) || 0),
      packs: Number((row && row.packs) || 0),
      cues: Number((row && row.cues) || 0),
      contributors: Number((devRow && devRow.contributors) || 0),
      ts: now,
      updatedAt: new Date(now).toISOString()
    };
    await getStore(env).put("meta/stats.json", JSON.stringify(doc), {
      httpMetadata: { contentType: "application/json; charset=utf-8" }
    });
  }
  const res = new Response(JSON.stringify(doc), {
    status: 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=1800, s-maxage=1800"
    }, READ_CORS_HEADERS)
  });
  try { await caches.default.put(cacheKey, res.clone()); } catch (_e) { /* ignore */ }
  return res;
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (req.method === "OPTIONS") {
      if (u.pathname.startsWith("/v1/bucket/") || u.pathname === "/v1/health" || u.pathname === "/v1/stats") {
        return new Response(null, { status: 204, headers: READ_CORS_HEADERS });
      }
      return new Response(null, { status: 204, headers: writeCorsHeaders(req, env) });
    }
    if (req.method === "GET" && u.pathname === "/v1/health") {
      return jsonResponse({
        ok: true,
        schema: SCHEMA_VERSION,
        powBits: Number(env.POW_BITS || 15)
      }, 200, READ_CORS_HEADERS);
    }
    if (req.method === "GET" && u.pathname === "/v1/stats") {
      return handleStatsGet(req, env);
    }
    const bucketMatch = /^\/v1\/bucket\/([^/]+)\/(asr|manual)\/([0-9a-f]{4})\.json$/.exec(u.pathname);
    if (req.method === "GET" && bucketMatch) {
      return handleBucketGet(req, env, decodeURIComponent(bucketMatch[1]), bucketMatch[2], bucketMatch[3]);
    }
    if (req.method === "POST" && u.pathname === "/v1/contrib") {
      return handleContrib(req, env);
    }
    if (req.method === "POST" && u.pathname === "/v1/report") {
      return handleReport(req, env);
    }
    if (req.method === "POST" && u.pathname === "/v1/upvote") {
      return handleUpvote(req, env);
    }
    if (req.method === "POST" && u.pathname === "/v1/admin/takedown") {
      return handleTakedown(req, env);
    }
    return jsonResponse({ error: "not_found" }, 404, READ_CORS_HEADERS);
  }
};
