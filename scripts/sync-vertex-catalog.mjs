#!/usr/bin/env node
// sync-vertex-catalog.mjs — builds the read-only Vertex AI Express Mode text
// model candidate catalog from public registries without hard-coding model
// name prefixes (like "gemini-*"). Run on a schedule by GitHub Actions and
// published to gh-pages at catalog/vertex-models.json.
//
// Usage: node scripts/sync-vertex-catalog.mjs --out vertex-models.json

import fs from "node:fs";
import path from "node:path";

const MODELS_DEV_URL = "https://models.dev/api.json";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/models";

const AUX_REJECT =
  /embed|rerank|tts|audio|speech|image|imagen|veo|lyria|ocr|video|guard|moderation|whisper|live|realtime|chirp|medlm|translation|codex|gemma|(?:^|[-/])(?:hi|hy-?)3d\b/i;

function normalizeId(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/^publishers\/google\/models\//i, "");
  s = s.replace(/^models\//i, "");
  s = s.replace(/^google\//i, "");
  s = s.replace(/:(?:free|nitro|thinking|exacto|floor|extended|beta)$/i, "");
  if (!/^[a-z0-9][a-z0-9._-]{1,127}$/i.test(s)) return "";
  return s;
}

function isTextOnlyModalities(inputMods, outputMods) {
  const ins = Array.isArray(inputMods) ? inputMods.map((x) => String(x || "").toLowerCase()).filter(Boolean) : [];
  const outs = Array.isArray(outputMods) ? outputMods.map((x) => String(x || "").toLowerCase()).filter(Boolean) : [];
  if (!ins.length && !outs.length) return null;
  if (ins.length && !ins.includes("text")) return false;
  if (!outs.length) return null;
  if (!outs.includes("text")) return false;
  return outs.every((m) => m === "text");
}

function parseModalityString(mod) {
  const s = String(mod || "").toLowerCase();
  const idx = s.indexOf("->");
  if (idx < 0) return { ins: [], outs: [] };
  const ins = s.slice(0, idx).split("+").map((x) => x.trim()).filter(Boolean);
  const outs = s.slice(idx + 2).split("+").map((x) => x.trim()).filter(Boolean);
  return { ins, outs };
}

function inferThinking(id, reasoningFlag) {
  const lower = String(id || "").toLowerCase();
  if (/^gemini-[34]/i.test(lower)) return "level";
  if (/^gemini-(?:1\.|2\.0|2\.5-flash-lite)/i.test(lower)) return "none";
  if (/^gemini-2\.5-(flash|pro)/i.test(lower)) return "budget";
  if (reasoningFlag === true) return "level";
  return "";
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "yt-dual-subs-catalog-sync/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(url + " HTTP " + res.status);
  return res.json();
}

function collectFromModelsDev(doc) {
  const out = new Map();
  const prov = doc && (doc["google-vertex"] || doc.google_vertex);
  const models = prov && prov.models;
  if (!models || typeof models !== "object") return out;
  for (const [key, m] of Object.entries(models)) {
    if (!m || typeof m !== "object") continue;
    const rawId = m.id || key;
    const id = normalizeId(rawId);
    if (!id || AUX_REJECT.test(id)) continue;
    // Skip deprecated or third-party publisher entries hosted on Vertex.
    if (m.status === "deprecated" || m.deprecated === true) continue;
    if (/^(claude|llama|mistral|deepseek|qwen|meta|anthropic|cohere|ai21)/i.test(id)) continue;
    const mod = m.modalities || {};
    const ok = isTextOnlyModalities(mod.input, mod.output);
    if (ok === false) continue;
    out.set(id, {
      id,
      thinking: inferThinking(id, m.reasoning),
      releaseDate: String(m.release_date || "")
    });
  }
  return out;
}

function collectFromOpenRouter(doc) {
  const out = new Map();
  const rows = (doc && Array.isArray(doc.data)) ? doc.data : [];
  for (const m of rows) {
    if (!m || typeof m.id !== "string" || !m.id.startsWith("google/")) continue;
    const id = normalizeId(m.id);
    if (!id || AUX_REJECT.test(id)) continue;
    const arch = m.architecture || {};
    let ins = arch.input_modalities;
    let outs = arch.output_modalities;
    if ((!Array.isArray(ins) || !Array.isArray(outs)) && arch.modality) {
      const parsed = parseModalityString(arch.modality);
      ins = parsed.ins;
      outs = parsed.outs;
    }
    const ok = isTextOnlyModalities(ins, outs);
    if (ok === false) continue;
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    const hasReason = params.includes("reasoning") || params.includes("include_reasoning");
    if (!out.has(id)) {
      out.set(id, {
        id,
        thinking: inferThinking(id, hasReason),
        releaseDate: m.created ? new Date(Number(m.created) * 1000).toISOString().slice(0, 10) : ""
      });
    }
  }
  return out;
}

function rankModels(entries) {
  return entries.sort((a, b) => {
    const da = a.releaseDate || "";
    const db = b.releaseDate || "";
    if (da !== db) return db.localeCompare(da);
    const fa = /flash/i.test(a.id) ? 0 : 1;
    const fb = /flash/i.test(b.id) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return a.id.localeCompare(b.id);
  });
}

async function main() {
  const args = process.argv.slice(2);
  let outPath = "vertex-models.json";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outPath = args[++i];
  }

  const merged = new Map();
  const sources = [];

  try {
    const md = await fetchJson(MODELS_DEV_URL);
    const fromMd = collectFromModelsDev(md);
    for (const [k, v] of fromMd) merged.set(k, v);
    if (fromMd.size) sources.push("models.dev");
  } catch (e) {
    console.warn("models.dev fetch failed:", String(e));
  }

  try {
    const or = await fetchJson(OPENROUTER_URL);
    const fromOr = collectFromOpenRouter(or);
    for (const [k, v] of fromOr) {
      if (!merged.has(k)) merged.set(k, v);
    }
    if (fromOr.size) sources.push("openrouter");
  } catch (e) {
    console.warn("openrouter fetch failed:", String(e));
  }

  if (merged.size === 0) {
    console.error("Refusing to overwrite catalog: 0 models collected from all sources.");
    process.exit(1);
  }

  const ranked = rankModels([...merged.values()])
    .slice(0, 24)
    .map(({ id, thinking }) => ({ id, thinking }));

  const payload = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    sources,
    models: ranked
  };

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  console.log("Wrote " + ranked.length + " Vertex candidates from [" + sources.join(", ") + "] -> " + outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
