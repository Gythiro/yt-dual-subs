#!/usr/bin/env node
// validate-skin.mjs — validates community skin JSON packs against the exact
// same schema, WCAG 4.5:1 contrast, and red-green CVD separation rules as
// skins.js, and optionally compiles a signed index.json with sha256 digests.
//
// Usage:
//   node scripts/validate-skin.mjs --file path/to/skin.json
//   node scripts/validate-skin.mjs --build-index skins/ --out /tmp/index.json

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadSkinsEngine() {
  const ctx = {
    self: {},
    document: { documentElement: null },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    chrome: { storage: { sync: { get: () => {}, set: () => {} }, onChanged: { addListener: () => {} } } }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "skins.js"), "utf8"), ctx);
  return ctx.self.YTDS_SKINS;
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function canonicalPackJson(pack) {
  return JSON.stringify(pack);
}

function validateFile(S, filePath) {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const res = S.validateThemePack(raw);
  if (!res.ok) {
    return { ok: false, reasons: ["Schema error: " + res.error] };
  }
  const reasons = [];
  if (!res.checks.txtOk) {
    reasons.push("Text contrast ratio " + res.checks.txtRatio + ":1 is below 4.5:1");
  }
  if (!res.checks.mutedOk) {
    reasons.push("Muted text contrast ratio " + res.checks.mutedRatio + ":1 is below 4.5:1");
  }
  if (!res.checks.accentOk) {
    reasons.push("Accent contrast ratio " + res.checks.accentRatio + ":1 is below 4.5:1");
  }
  if (!res.checks.statusDistinct) {
    reasons.push("Accent is too close to semantic status colour (" + res.checks.statusSep.closest +
      ", normal=" + res.checks.statusSep.minNormal + ", cvd=" + res.checks.statusSep.minCvd + ")");
  }
  const canonical = canonicalPackJson(res.pack);
  return {
    ok: reasons.length === 0,
    reasons,
    pack: res.pack,
    swatch: res.swatch,
    checks: res.checks,
    sha256: sha256Hex(canonical)
  };
}

function main() {
  const args = process.argv.slice(2);
  const S = loadSkinsEngine();
  let singleFile = "";
  let buildDir = "";
  let outPath = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--file" && args[i + 1]) singleFile = args[++i];
    else if (args[i] === "--build-index" && args[i + 1]) buildDir = args[++i];
    else if (args[i] === "--out" && args[i + 1]) outPath = args[++i];
  }

  if (singleFile) {
    const r = validateFile(S, singleFile);
    if (!r.ok) {
      console.error("FAIL:", r.reasons.join("; "));
      process.exit(1);
    }
    console.log("PASS:", r.pack.id, "txt=" + r.checks.txtRatio + ":1",
      "accent=" + r.checks.accentRatio + ":1", "sha256=" + r.sha256.slice(0, 12));
    return;
  }

  if (buildDir) {
    const entries = [];
    const seenIds = new Set();
    const files = fs.existsSync(buildDir)
      ? fs.readdirSync(buildDir).filter((f) => f.endsWith(".json")).sort()
      : [];
    for (const f of files) {
      const full = path.join(buildDir, f);
      const r = validateFile(S, full);
      if (!r.ok) {
        console.error("Skipping invalid skin " + f + ": " + r.reasons.join("; "));
        process.exit(1);
      }
      if (seenIds.has(r.pack.id)) {
        console.error("Duplicate skin id: " + r.pack.id);
        process.exit(1);
      }
      seenIds.add(r.pack.id);
      entries.push({
        id: r.pack.id,
        name: r.pack.name,
        author: r.pack.author || "",
        swatch: r.swatch,
        sha256: r.sha256,
        pack: r.pack
      });
    }
    const index = {
      schema: 1,
      generatedAt: new Date().toISOString(),
      skins: entries
    };
    const json = JSON.stringify(index, null, 2) + "\n";
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, json, "utf8");
      console.log("Built skin index with " + entries.length + " skin(s) -> " + outPath);
    } else {
      process.stdout.write(json);
    }
    return;
  }

  console.error("Usage: validate-skin.mjs --file <skin.json> | --build-index <dir> --out <index.json>");
  process.exit(2);
}

main();
