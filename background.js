// background.js — translation service worker
// Routes cross-origin translation requests here so host_permissions apply
// and content scripts never hit page-CORS restrictions.
//
// Three adapters behind one message contract (content.js is engine-agnostic):
//   gtx   — key-free Google endpoint, one text per request (the 3.4 behaviour,
//           unchanged: 1.2s spacing, exponential backoff, prefetch shedding)
//   llm   — any OpenAI-compatible /chat/completions, user's own key, several
//           sentences per request via the numbered-line protocol
//   deepl — DeepL v2 REST, natively batched, free/pro endpoint from the key
//
// Each adapter owns a LANE: its own pacing gate, backoff state and queues, so a
// rate-limited Google never delays the user's paid endpoint (or vice versa).
// Two priority tiers inside a lane — the sentence being watched (urgent) jumps
// ahead of prefetch. No internal retries for transport errors: a failed request
// is simply re-issued by content.js when its cue is next active.

importScripts("providers.js", "languages.js", "fonts.js", "pool.js");
const PROVIDERS = self.YTDS_PROVIDERS;
const LANGS = self.YTDS_LANGS;
const POOL = self.YTDS_POOL;

const CACHE = new Map();          // key: `${ns}|${tl}|${text}` -> translated string
const CACHE_MAX = 2000;           // simple LRU-ish cap

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// chrome.storage.session needs Chromium >= 102 (manifest sets that minimum,
// but Chromium forks may lag) — degrade to in-memory state without it.
const sessionStore = (chrome.storage && chrome.storage.session) || null;

// ---------------------------------------------------------------------------
// settings mirror
// ---------------------------------------------------------------------------
// The worker needs to know which engine is selected. Keys mirror the popup /
// content DEFAULTS contract; the API key itself lives in storage.local and is
// read per request so it is never held in a long-lived variable.
const MAX_PROMPT_EXTRA = 1500;
const MAX_PROMPT_SYSTEM = 2000;

const cfg = {
  engine: "auto",        // "auto" | "tlang" | "gtx" | "byo"
  byoProvider: "",       // providers.js id
  byoModel: "",
  byoBaseUrl: "",        // custom provider only
  byoModelBy: {},        // per-provider saved model map (for non-active probes)
  byoPromptExtra: "",    // optional appended translation instruction
  byoPromptOverride: false, // explicit risk opt-in for full system prompt override
  byoPromptSystem: "",   // custom full system prompt when override is enabled
  byoThinking: "off",    // "off" (faster/cheaper, default) | "auto" (allow model thinking)
  poolRead: false,       // optional community AI subtitle pool (reads, k-anonymous)
  poolShare: false,      // optional voluntary contribution of public BYO AI captions
  poolEndpoint: "",      // optional *.workers.dev pool endpoint
  // Read-aloud starts on the browser's own voices: they need no key, so the
  // feature can be tried by pressing one switch instead of opening an account
  // somewhere first. A stored choice always wins over this.
  ttsProvider: "local-speech",
  ttsVoice: "",          // read-aloud voice ("" = the provider's default)
  ttsRegion: "",         // Azure only: the region its key is bound to ("eastus")
  // Which of a provider's platforms this reader is on, keyed by provider id.
  // A handful of providers run two — a China site and a global one — with
  // separate accounts whose keys are not interchangeable. One map covers both
  // panes: a translate id and a read-aloud id never collide. Empty (and any
  // id not in it) means the first site, which is where everyone was before
  // there was a choice.
  byoSiteBy: {},
  // custom-speech only. Its OWN key on purpose: byoBaseUrl already belongs to
  // the translation pane's custom entry, and two editable endpoints sharing
  // one key overwrite each other.
  ttsBaseUrl: "",
  ttsModelBy: {}         // per-provider speech-model override (settings page)
};

const cfgReady = new Promise((resolve) => {
  chrome.storage.sync.get(
    { engine: "auto", backend: "tlang", byoProvider: "", byoModel: "", byoBaseUrl: "",
      byoModelBy: {},
      byoPromptExtra: "", byoPromptOverride: false, byoPromptSystem: "", byoThinking: "off",
      poolRead: false, poolShare: false, poolEndpoint: "",
      ttsProvider: "local-speech", ttsVoice: "", ttsRegion: "", ttsBaseUrl: "",
      ttsModelBy: {}, byoSiteBy: {} },
    (got) => {
      got = got || {};
      // Same read-side migration as content.js: a stored "gtx" backend was a
      // deliberate pre-3.4 choice, everything unknown lands on auto. Never
      // written back — old versions on the same sync profile read "auto" as gtx.
      const e = got.engine;
      cfg.engine = (e === "auto" || e === "tlang" || e === "gtx" || e === "byo")
        ? e
        : (got.backend === "gtx" ? "gtx" : "auto");
      cfg.byoProvider = String(got.byoProvider || "");
      cfg.byoModel = String(got.byoModel || "");
      cfg.byoBaseUrl = String(got.byoBaseUrl || "");
      cfg.byoModelBy = (got.byoModelBy && typeof got.byoModelBy === "object")
        ? got.byoModelBy : {};
      cfg.byoPromptExtra = String(got.byoPromptExtra || "").slice(0, MAX_PROMPT_EXTRA);
      cfg.byoPromptOverride = !!got.byoPromptOverride;
      cfg.byoPromptSystem = String(got.byoPromptSystem || "").slice(0, MAX_PROMPT_SYSTEM);
      cfg.byoThinking = got.byoThinking === "auto" ? "auto" : "off";
      cfg.poolRead = !!got.poolRead;
      cfg.poolShare = !!got.poolShare;
      cfg.poolEndpoint = String(got.poolEndpoint || "");
      cfg.ttsProvider = String(got.ttsProvider || "");
      cfg.ttsVoice = String(got.ttsVoice || "");
      cfg.ttsRegion = String(got.ttsRegion || "");
      cfg.ttsBaseUrl = String(got.ttsBaseUrl || "");
      cfg.ttsModelBy = (got.ttsModelBy && typeof got.ttsModelBy === "object")
        ? got.ttsModelBy : {};
      // Which of a provider's two platforms this reader signed up on. It was
      // in cfgRefresh and in the onChanged mirror but NOT in this first read,
      // so a worker that had just started — which, in MV3, is most of the
      // time — resolved every provider to its first site until the reader
      // happened to change a setting. A key issued on the global platform was
      // then sent to the China host, on the translate side as well as the
      // speech side, and no amount of re-picking the site could fix it.
      cfg.byoSiteBy = (got.byoSiteBy && typeof got.byoSiteBy === "object")
        ? got.byoSiteBy : {};
      resolve();
    }
  );
});

// A user-initiated probe (Save-and-test, voice test) answers "does what I
// JUST saved work" — so it must read what was saved, not what this worker has
// heard about. The mirror above is fed by storage.onChanged, and the probe
// message can outrun that delivery: the options page writes, then sends, and
// Chrome guarantees no order between the two pipelines. On the losing side
// the probe resolved yesterday's provider/model — the first Save-and-test
// after switching to Ollama asked it for the previous provider's model and
// got a 404 dressed as "接口拒绝了请求", on every first click. One fresh read
// per probe; playback paths stay on the mirror.
function cfgRefresh() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(
      { byoProvider: cfg.byoProvider, byoModel: cfg.byoModel,
        byoBaseUrl: cfg.byoBaseUrl, byoModelBy: cfg.byoModelBy,
        byoPromptExtra: cfg.byoPromptExtra,
        byoPromptOverride: cfg.byoPromptOverride, byoPromptSystem: cfg.byoPromptSystem,
        byoThinking: cfg.byoThinking,
        poolRead: cfg.poolRead, poolShare: cfg.poolShare, poolEndpoint: cfg.poolEndpoint,
        ttsProvider: cfg.ttsProvider,
        ttsVoice: cfg.ttsVoice, ttsRegion: cfg.ttsRegion,
        ttsBaseUrl: cfg.ttsBaseUrl, ttsModelBy: cfg.ttsModelBy,
        byoSiteBy: cfg.byoSiteBy },
      (got) => {
        got = got || {};
        for (const k of ["byoProvider", "byoModel", "byoBaseUrl",
          "ttsProvider", "ttsVoice", "ttsRegion", "ttsBaseUrl"]) {
          if (typeof got[k] === "string") cfg[k] = got[k];
        }
        cfg.byoPromptExtra = String(got.byoPromptExtra || "").slice(0, MAX_PROMPT_EXTRA);
        cfg.byoPromptOverride = !!got.byoPromptOverride;
        cfg.byoPromptSystem = String(got.byoPromptSystem || "").slice(0, MAX_PROMPT_SYSTEM);
        cfg.byoThinking = got.byoThinking === "auto" ? "auto" : "off";
        cfg.poolRead = !!got.poolRead;
        cfg.poolShare = !!got.poolShare;
        cfg.poolEndpoint = String(got.poolEndpoint || "");
        if (got.byoModelBy && typeof got.byoModelBy === "object") {
          cfg.byoModelBy = got.byoModelBy;
        }
        if (got.ttsModelBy && typeof got.ttsModelBy === "object") {
          cfg.ttsModelBy = got.ttsModelBy;
        }
        if (got.byoSiteBy && typeof got.byoSiteBy === "object") {
          cfg.byoSiteBy = got.byoSiteBy;
        }
        resolve();
      }
    );
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if ("ttsKeys" in changes) elevenAutoVoiceCache.clear();
    return;
  }
  if (area !== "sync") return;
  let byoChanged = false;
  for (const k of ["engine", "byoProvider", "byoModel", "byoBaseUrl"]) {
    if (!(k in changes)) continue;
    const v = changes[k].newValue;
    if (k === "engine") {
      cfg[k] = typeof v === "string" ? v : cfg[k];
    } else {
      cfg[k] = (v === undefined || v === null) ? "" : (typeof v === "string" ? v : cfg[k]);
      byoChanged = true;
    }
  }
  if ("byoPromptExtra" in changes) {
    const v = changes.byoPromptExtra.newValue;
    cfg.byoPromptExtra = (v === undefined || v === null) ? "" : String(v).slice(0, MAX_PROMPT_EXTRA);
    byoChanged = true;
  }
  if ("byoPromptOverride" in changes) {
    cfg.byoPromptOverride = !!changes.byoPromptOverride.newValue;
    byoChanged = true;
  }
  if ("byoPromptSystem" in changes) {
    const v = changes.byoPromptSystem.newValue;
    cfg.byoPromptSystem = (v === undefined || v === null) ? "" : String(v).slice(0, MAX_PROMPT_SYSTEM);
    byoChanged = true;
  }
  if ("byoThinking" in changes) {
    cfg.byoThinking = changes.byoThinking.newValue === "auto" ? "auto" : "off";
    byoChanged = true;
  }
  if ("poolRead" in changes) cfg.poolRead = !!changes.poolRead.newValue;
  if ("poolShare" in changes) cfg.poolShare = !!changes.poolShare.newValue;
  if ("poolEndpoint" in changes) {
    cfg.poolEndpoint = typeof changes.poolEndpoint.newValue === "string"
      ? changes.poolEndpoint.newValue : "";
    poolBucketCache.clear();
    poolBucketHydrateDone = true;
    poolBucketHydrated = Promise.resolve();
    poolBucketPersist();
  }
  // Read-aloud settings ride the same listener but must NOT flush the
  // translation lane — a voice change has nothing to do with queued subtitles.
  for (const k of ["ttsProvider", "ttsVoice", "ttsRegion", "ttsBaseUrl"]) {
    if (!(k in changes)) continue;
    const v = changes[k].newValue;
    cfg[k] = typeof v === "string" ? v : cfg[k];
    if (k === "ttsVoice" || k === "ttsProvider") elevenAutoVoiceCache.clear();
  }
  if ("byoModelBy" in changes) {
    const v = changes.byoModelBy.newValue;
    cfg.byoModelBy = (v && typeof v === "object") ? v : {};
    // Do NOT set byoChanged: editing a non-active provider's model must not
    // flush the active video's translation lane.
  }
  if ("ttsModelBy" in changes) {
    const v = changes.ttsModelBy.newValue;
    cfg.ttsModelBy = (v && typeof v === "object") ? v : {};
  }
  // Switching a provider to its other platform changes the address every queued
  // job would go to, so it counts as a target change like the model does — and
  // it must land here rather than waiting for the next worker start, or the
  // reader picks the global site, presses Save and test, and is answered by the
  // China one.
  if ("byoSiteBy" in changes) {
    const v = changes.byoSiteBy.newValue;
    cfg.byoSiteBy = (v && typeof v === "object") ? v : {};
    byoChanged = true;
  }
  // Provider/model/endpoint changed mid-flight: queued jobs were built for the
  // old target and their answers would be attributed to the new one. Drop them;
  // content.js re-requests on its own recue path.
  if (byoChanged || "engine" in changes) flushLane(byoLane, "config changed");
  // "This model cannot keep the export labels" is a fact about one model.
  if (byoChanged) groupedMisses = 0;
});

function keyFor(providerId) {
  return new Promise((resolve) => {
    chrome.storage.local.get({ byoKeys: {} }, (got) => {
      const keys = (got && got.byoKeys) || {};
      resolve(String(keys[providerId] || ""));
    });
  });
}

// Resolve the active BYO target: provider record + endpoint + model + key.
// Throws tagged errors for every "user has not finished setting this up" state
// so the popup can show one honest line instead of a generic failure.
// opts.needModel = false when the caller only needs the endpoint and key (the
// options page listing models has no model picked yet, by definition).
// A short, one-way fingerprint of a key, so the settings page can tell "this
// is the same key as last time" WITHOUT ever holding the key. It deliberately
// never sees key values (it stores only whether one exists), and a cached
// model or voice list has to be voided when the key behind it changes — an
// ElevenLabs or Azure key can be swapped for one with different permissions,
// and the old list would then offer voices this key may not use.
//
// Eight hex characters. Not a security boundary: a fingerprint that collided
// would show a stale list until the next fetch, which is the same outcome as
// having no fingerprint at all.
async function keyFingerprint(key) {
  if (!key) return "";
  try {
    const buf = await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode(String(key)));
    return [...new Uint8Array(buf)].slice(0, 4)
      .map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch (_e) {
    return "";        // no subtle crypto: behave as if unfingerprinted
  }
}

async function resolveByo(opts) {
  // Which provider this is FOR. Normally the one the extension translates with,
  // but the settings page can ask about a provider the user is only looking at
  // — reading its model list is a question about that provider, not a decision
  // to start using it. An id that is not in the registry is ignored rather than
  // trusted: this arrives in a message.
  const asked = opts && opts.provider ? PROVIDERS.get(opts.provider) : null;
  const p = asked || PROVIDERS.get(cfg.byoProvider);
  if (!p) throw tag(new Error("no provider selected"), { noKey: true, code: "noProvider" });

  let baseUrl = p.baseUrl;
  let origin = p.origin;
  // A provider with two platforms answers on the one this reader chose. The
  // default is its first site — where everyone was before there was a choice —
  // so an existing setup keeps working without being asked anything.
  const site = PROVIDERS.siteFor(p, (cfg.byoSiteBy || {})[p.id]);
  if (site) { baseUrl = site.baseUrl || baseUrl; origin = site.origin || origin; }
  if (p.custom) {
    const parsed = PROVIDERS.parseCustomBase(cfg.byoBaseUrl);
    if (!parsed) throw tag(new Error("bad custom base url"), { noKey: true, code: "badBaseUrl" });
    baseUrl = parsed.baseUrl;
    origin = parsed.origin;
  }

  // A key is what the twelve named providers authenticate with; a custom
  // endpoint may not want one at all (Ollama and LM Studio ignore auth), so
  // there an empty key means "send no Authorization header", not "not set up".
  const key = (await keyFor(p.id)) || "";
  if (!key && !p.custom && !p.noKey) {
    throw tag(new Error("no api key"), { noKey: true, code: "noKey" });
  }
  if (key && !PROVIDERS.isValidApiKey(key)) {
    throw tag(new Error("invalid api key characters"), { noKey: true, code: "badKey" });
  }

  const endpoint = PROVIDERS.endpointFor(p, { baseUrl, key });
  if (p.kind === "deepl") origin = new URL(endpoint).origin;   // free vs pro

  // Named providers must hold their declared host permission. A custom origin
  // may be one the manifest cannot name (a tunnel domain): the grant check
  // would always fail there, while the fetch itself can still succeed under
  // CORS if the server allows this extension — so for custom endpoints a
  // missing grant downgrades from "refuse" to "let the request find out".
  await ensureHostPermission(origin, { soft: !!p.custom });

  const model = (asked
    ? ((cfg.byoModelBy || {})[p.id] || p.defaultModel || "")
    : (cfg.byoModel || p.defaultModel || "")).trim();
  if ((!opts || opts.needModel !== false) && p.kind === "llm" && !model) {
    throw tag(new Error("no model"), { noKey: true, code: "noModel" });
  }
  // `meter` (see newMeter) rides along so every request made for this target
  // is counted against the send that asked for it.
  return { provider: p, endpoint, origin, model, key, meter: (opts && opts.meter) || null };
}

// Host permission is granted from the popup (a user gesture is required, which
// a worker does not have) — here we only verify and report. `soft` (custom
// endpoints) turns a missing grant into a pass: those origins may be
// unrequestable by design, and the fetch is still subject to CORS.
async function ensureHostPermission(origin, opts) {
  if (!chrome.permissions || !origin) return;
  let has = false;
  try {
    has = await chrome.permissions.contains({ origins: [origin + "/*"] });
  } catch (_e) {
    return;                       // cannot tell: let the request itself decide
  }
  if (!has && !(opts && opts.soft)) {
    throw tag(new Error("host permission missing"), { noPerm: true, code: "noPerm", origin });
  }
}

function tag(err, props) {
  return Object.assign(err, props || {});
}

function isTimeoutError(e) {
  return !!e && (e.name === "TimeoutError" || e.name === "AbortError");
}

function isHeaderTypeError(e) {
  return !!e && (e instanceof TypeError || e.name === "TypeError") &&
    /ISO-8859-1|Headers|invalid header/i.test(String(e.message || e));
}

function fetchErrorToTag(e, label) {
  if (isHeaderTypeError(e)) {
    return tag(new Error(label + " bad key header"), { noKey: true, code: "badKey" });
  }
  const timedOut = isTimeoutError(e);
  return tag(new Error(label + " fetch failed"), { netfail: true, timedOut, code: "netfail" });
}

// ---------------------------------------------------------------------------
// cache
// ---------------------------------------------------------------------------
// The namespace pins a cached string to the engine (and model) that produced
// it: switching provider must not serve yesterday's Google output as if the
// user's LLM had answered.
function promptCacheTag() {
  const sys = cfg.byoPromptOverride ? String(cfg.byoPromptSystem || "").trim() : "";
  const ext = sys ? "" : String(cfg.byoPromptExtra || "").trim();
  const raw = sys ? ("1|" + sys) : (ext ? ("0|" + ext) : "");
  if (!raw) return "";
  let h = 0x811c9dc5;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ":p=" + (h >>> 0).toString(16);
}

function cacheNs() {
  if (cfg.engine !== "byo") return "gtx";
  // The address and the platform belong in here for the same reason the model
  // does: a custom endpoint moved to another server is a different translator,
  // and so is the same provider's other platform — separate accounts, separate
  // answers. Everything already cached was written by the old one.
  // The site as well as the address: a provider with two platforms answers
  // from two separate accounts, and the requests already go to the right one.
  // Leaving it out of the namespace meant switching platform served back what
  // the other one had said.
  return "byo:" + (cfg.byoProvider || "-") + ":" + (cfg.byoModel || "-") +
    ":" + (cfg.byoBaseUrl || "-") +
    ":" + (((cfg.byoSiteBy || {})[cfg.byoProvider]) || "-") +
    (cfg.byoThinking === "auto" ? ":th=auto" : "") +
    promptCacheTag();
}

function cacheGet(key) {
  if (!CACHE.has(key)) return undefined;
  const v = CACHE.get(key);
  CACHE.delete(key);              // refresh recency
  CACHE.set(key, v);
  return v;
}

function cacheSet(key, val) {
  CACHE.set(key, val);
  if (CACHE.size > CACHE_MAX) {
    const firstKey = CACHE.keys().next().value;   // drop oldest
    CACHE.delete(firstKey);
  }
}

// ---------------------------------------------------------------------------
// lanes
// ---------------------------------------------------------------------------
function makeLane(opts) {
  return {
    id: opts.id,
    minIntervalMs: opts.minIntervalMs,
    backoffBaseMs: opts.backoffBaseMs,
    backoffMaxMs: opts.backoffMaxMs,
    backoffShedMs: opts.backoffShedMs,
    coalesceMs: opts.coalesceMs,       // 0 = send immediately (no batching)
    maxBatch: opts.maxBatch,
    maxBatchChars: opts.maxBatchChars,
    send: opts.send,                   // (texts, targetLang) -> string[]
    // Only one thing can be "the thing happening now" on this lane, so a new
    // urgent job supersedes any urgent job still waiting. True for read-aloud
    // (one line is on screen); false for translation, where several visible
    // cues are legitimately urgent at once.
    singleUrgent: !!opts.singleUrgent,
    // Keep one slot open for the line on screen. The pump sends one request at
    // a time and awaits it inline, so without this a line fetched AHEAD that is
    // already in flight holds the lane: measured at 927ms of extra wait behind
    // a 900ms look-ahead, and the ceiling is the 15s synthesis timeout, by
    // which point the line has been off screen for a dozen seconds. The
    // look-ahead exists to make read-aloud prompt; it must not be what makes it
    // late. Read-aloud only: on the translate lanes several visible cues are
    // legitimately urgent at once and batching is the point.
    urgentSlot: !!opts.urgentSlot,
    persistKey: opts.persistKey || "",
    gateUntil: 0,
    backoffMs: 0,
    // Which backoff episode a request belongs to. With two pumps the lane can
    // have two requests in flight when a provider starts refusing, and both
    // replies are the SAME refusal: without this each one doubles the backoff
    // the other just doubled, and read-aloud stays off twice as long as the
    // provider asked for. A reply whose era is behind the lane's has already
    // been accounted for. Not a timestamp: the gate is re-armed to
    // now + minIntervalMs before every send, so a fast 429 would look like it
    // arrived inside a window that had not started yet.
    era: 0,
    qUrgent: [],
    qNormal: [],
    // One flag per pump. A lane with urgentSlot runs two: they share the rate
    // gate and the backoff, so the pair is still limited to the lane's pace —
    // what they do not share is the wait for each other's request.
    pumping: false,
    pumpingUrgent: false,
    pumpingNormal: false
  };
}

// gtx: one text per request, 1.2s spacing — the tuned 3.4 numbers, unchanged.
const gtxLane = makeLane({
  id: "gtx",
  minIntervalMs: 1200,
  backoffBaseMs: 2000,
  backoffMaxMs: 60000,
  backoffShedMs: 8000,             // deep backoff: refuse prefetch outright
  coalesceMs: 0,
  maxBatch: 1,
  maxBatchChars: Infinity,
  persistKey: "ytdsGtxGate",
  // A watched line that is still waiting when the next one comes up has no
  // screen left to go to. Keep only the newest per tab: played fast under a
  // backoff, the lines already gone would otherwise go out first, 1.2s apart,
  // and the one on screen would never reach the front.
  singleUrgent: true,
  send: (texts, targetLang) => gtxFetch(texts[0], targetLang).then((out) => [out])
});

// byo: the user pays per call, so batch. A short coalescing window lets the
// prefetcher's neighbouring sentences ride along in one request; the watched
// sentence never waits for the window.
const byoLane = makeLane({
  id: "byo",
  minIntervalMs: 250,
  backoffBaseMs: 3000,
  backoffMaxMs: 60000,
  backoffShedMs: 10000,
  coalesceMs: 300,
  maxBatch: 8,
  maxBatchChars: 1800,
  persistKey: "ytdsByoGate",
  // Same reason as the Google lane, with a bill attached: stale lines that
  // wait out a backoff do not cost an extra request here — they ride along in
  // the watched one, and every one of them is paid for and then discarded.
  singleUrgent: true,
  // Keep one slot open for the watched cue so a slow background prefetch never
  // stalls a seek or leaves the viewer staring at a placeholder ellipsis.
  urgentSlot: true,
  send: byoSend
});

// tts: one utterance per request — a speech API has no batch, and coalescing a
// line that is about to be spoken is the one delay that cannot be recovered
// from. minIntervalMs is a burst brake rather than a quota pace: what the
// providers actually meter is characters, which the lane cannot see.
//
// This lane is what makes a rate limit mean something on the read-aloud side.
// ttsSynthesize has always tagged a 429 as rateLimited; nothing consumed the
// tag, because synthesis was the one outbound path that never went through
// pump(). So the response to being told "too fast" was to ask again for the
// next line, immediately, and report the silence as a skip.
const ttsLane = makeLane({
  id: "tts",
  minIntervalMs: 120,
  backoffBaseMs: 2000,
  backoffMaxMs: 60000,
  backoffShedMs: 8000,             // deep backoff: refuse the prefetched line
  coalesceMs: 0,
  maxBatch: 1,
  maxBatchChars: Infinity,
  persistKey: "ytdsTtsGate",
  singleUrgent: true,
  urgentSlot: true,
  // Every TTS job carries its own sender: the resolved provider, key and voice
  // are per-request state that the lane's shared (texts, targetLang) signature
  // cannot express. pump() prefers job.send when it is there, so this exists
  // only to fail loudly if a job ever arrives without one.
  send: () => { throw new Error("a tts job must carry its own sender"); }
});

function laneFor() {
  return cfg.engine === "byo" ? byoLane : gtxLane;
}

// Persist only on state TRANSITIONS (enter/deepen/clear backoff) — a handful of
// writes per limiting episode. Doubles as the popup's read-only status channel
// (the "rate-limited" line reads ytdsGtxGate).
function persistGate(lane) {
  if (!sessionStore || !lane.persistKey) return;
  try {
    sessionStore.set({
      [lane.persistKey]: { gateUntil: lane.gateUntil, backoffMs: lane.backoffMs, ts: Date.now() }
    });
  } catch (_e) { /* ignore */ }
}

// Rehydrate the rate-limit gates after a service-worker restart, so a backoff
// in progress survives MV3's aggressive worker teardown.
// YouTube's own whole-track translation endpoint rate-limits by machine, not
// by video (measured live 2026-08-26: 429 + a "Sorry..." page, still 429
// twenty-one seconds later on an earlier occasion). inject.js reports the 429;
// what has to be REMEMBERED across videos, tabs and worker restarts lives
// here, shaped like the lanes' gates but with no pump — nothing queues for
// tlang, content.js simply steers new videos to gtx while the gate holds, and
// lets the first video after expiry knock once. Success clears it; another
// 429 doubles it, up to the cap. The floor is minutes because the measured
// window is minutes: seconds-scale backoff just knocks on a shut door.
const tlangGate = {
  persistKey: "ytdsTlangGate",
  gateUntil: 0,
  backoffMs: 0,
  baseMs: 120000,
  maxMs: 30 * 60 * 1000
};
function persistTlangGate() {
  if (!sessionStore) return;
  try {
    sessionStore.set({ [tlangGate.persistKey]: {
      gateUntil: tlangGate.gateUntil, backoffMs: tlangGate.backoffMs, ts: Date.now() } });
  } catch (_e) { /* session store gone: the gate still works for this worker */ }
}
function tlangLimited() {
  const now = Date.now();
  // Two tabs probing at once report the same refusal twice; the second report
  // must not double the window again (the lanes learned this as backoff eras).
  if (now < tlangGate.gateUntil) return tlangGate.gateUntil;
  tlangGate.backoffMs = Math.min(tlangGate.maxMs,
    tlangGate.backoffMs ? tlangGate.backoffMs * 2 : tlangGate.baseMs);
  // 0–25% jitter, so every tab of a browserful does not knock in unison.
  const jitter = 1 + Math.random() * 0.25;
  tlangGate.gateUntil = now + Math.round(tlangGate.backoffMs * jitter);
  persistTlangGate();
  return tlangGate.gateUntil;
}
function tlangCleared() {
  if (!tlangGate.gateUntil && !tlangGate.backoffMs) return;
  tlangGate.gateUntil = 0;
  tlangGate.backoffMs = 0;
  persistTlangGate();
}

const hydrated = sessionStore
  ? sessionStore.get({ ytdsGtxGate: null, ytdsByoGate: null, ytdsTtsGate: null,
      ytdsTlangGate: null }).then((got) => {
      for (const lane of [gtxLane, byoLane, ttsLane]) {
        const g = got && got[lane.persistKey];
        if (!g) continue;
        lane.gateUntil = Number(g.gateUntil) || 0;
        lane.backoffMs = Number(g.backoffMs) || 0;
      }
      const tg = got && got.ytdsTlangGate;
      if (tg) {
        tlangGate.gateUntil = Number(tg.gateUntil) || 0;
        tlangGate.backoffMs = Number(tg.backoffMs) || 0;
      }
    }).catch(() => {})
  : Promise.resolve();

// Surface the last BYO failure for the popup (session-scoped, read-only there).
// On transitions only, the way persistGate has always done it. This is called
// after every batch, success included, and the byo lane spaces batches 250ms
// apart — so a healthy run was writing session storage four times a second and
// waking both the popup and the settings page through onChanged each time, to
// tell them the same thing they already knew.
let lastByoStatus = null;
function noteByoStatus(code) {
  if (!sessionStore) return;
  // The provider is part of the state: the same code against a different
  // provider is different news.
  const now = code ? code + "|" + cfg.byoProvider : "";
  if (now === lastByoStatus) return;
  lastByoStatus = now;
  try {
    sessionStore.set({
      ytdsByoStatus: code ? { code, provider: cfg.byoProvider, ts: Date.now() } : null
    });
  } catch (_e) { /* ignore */ }
}

// `only` scopes the flush to one pump's queue. A lane with two pumps has two
// independent failures: one coming apart says nothing about the other, which is
// still running and will drain its own queue. Rejecting its jobs too would turn
// one pump's crash into lines the other pump was about to speak.
function flushLane(lane, why, only) {
  const jobs = only === "urgent" ? lane.qUrgent.splice(0)
    : only === "normal" ? lane.qNormal.splice(0)
    : lane.qUrgent.splice(0).concat(lane.qNormal.splice(0));
  for (const job of jobs) job.reject(tag(new Error(why || "flushed"), { stale: true }));
}

// Everything still queued for a video the viewer has left is waste: content.js
// throws the answers away anyway (cueEpoch), and on a run of shorts those
// requests are exactly what pushes the free endpoint into rate limiting — which
// the NEXT short then waits out behind a backoff, showing "…" the whole time.
// Export chunks are not playback: they carry noShed, have no "next time the cue
// is active" to be re-asked on, and stay.
function dropPlaybackJobs(lane, why) {
  for (const q of [lane.qUrgent, lane.qNormal]) {
    for (let i = q.length - 1; i >= 0; i--) {
      if (q[i].noShed) continue;
      const [job] = q.splice(i, 1);
      job.reject(tag(new Error(why || "left the video"), { stale: true, code: "stale" }));
    }
  }
}

function enqueue(lane, job) {
  // A job with no text poisons takeBatch (`head.text.length`) rather than
  // failing here — and takeBatch runs OUTSIDE the try that catches a failed
  // request, so the job it had already shifted out was left unsettled forever.
  // The three callers all pass text today; this makes the fourth one's mistake
  // an error the caller sees.
  if (typeof job.text !== "string") {
    job.reject(tag(new Error(lane.id + " job has no text"), { code: "badRequest" }));
    return;
  }
  // Deep backoff: shed prefetch instead of queueing it for a minute — content
  // simply re-requests when the sentence becomes active. The watched sentence
  // (urgent) always queues and goes out the moment the gate opens.
  // job.noShed opts out: an export chunk has no "next time the cue is active"
  // to be re-asked on, so it waits for the gate instead of being dropped.
  if (!job.urgent && !job.noShed &&
      lane.backoffMs >= lane.backoffShedMs && Date.now() < lane.gateUntil) {
    job.reject(tag(new Error(lane.id + " backoff"), { shed: true }));
    return;
  }
  if (job.urgent && lane.singleUrgent) {
    // The line on screen has changed, so the one that was waiting has no cue
    // left to speak for. Without this a backoff turns every passed cue into a
    // paid request nobody hears: pump sits out the gate while the queue grows
    // one urgent job per cue — twenty of them across a 60s backoff — and when
    // the gate opens they all go out, all succeed, all get billed, and every
    // reply is dropped by content's staleness check. Before the lane existed
    // these were 429s the provider refused.
    // A job that names its owner (the tab it is for) replaces only that
    // owner's waiting line; two tabs playing at once share this lane, and one
    // screen moving on says nothing about the other.
    const keep = [];
    for (const stale of lane.qUrgent.splice(0)) {
      if (job.owner != null && stale.owner !== job.owner) { keep.push(stale); continue; }
      stale.reject(tag(new Error(lane.id + " superseded"), { stale: true, code: "stale" }));
    }
    lane.qUrgent.push(...keep);
  }
  (job.urgent ? lane.qUrgent : lane.qNormal).push(job);
  // Each kind wakes its own pump on a lane that keeps a slot for the watched
  // line; everywhere else one pump drains both queues, urgent first.
  pump(lane, lane.urgentSlot ? (job.urgent ? "urgent" : "normal") : "");
}

// Take the next batch: the head job decides the target language (one request
// carries one target), then same-target jobs join it up to the size caps.
// Non-matching jobs stay queued and form the next batch — the head is always
// consumed, so the pump cannot spin.
function takeBatch(lane, only) {
  const queues = only === "urgent" ? [lane.qUrgent]
    : only === "normal" ? [lane.qNormal]
    : [lane.qUrgent, lane.qNormal];
  let head = null;
  for (const q of queues) { if ((head = q.shift())) break; }
  if (!head) return [];
  const batch = [head];
  // A solo job carries its own sender (aligned mode) — one sentence per
  // request, so nothing may ride along with it.
  if (lane.maxBatch <= 1 || head.solo) return batch;
  // On a batching lane, an urgent head still lets already-queued prefetch
  // lines hitch a free ride in the same paid request without waiting on them.
  const riderQueues = only === "urgent" ? [lane.qUrgent, lane.qNormal] : queues;
  let chars = head.text.length;
  for (const q of riderQueues) {
    for (let i = 0; i < q.length && batch.length < lane.maxBatch; ) {
      const job = q[i];
      // A solo job may not ride along either. The HEAD decides how the batch
      // goes out (pump calls batch[0].send), so a solo swept in here has its
      // own sender dropped: an aligned request would come back as a flat
      // string instead of {aligned, translated}, and an export chunk as one
      // line instead of its groups. In own-key mode content.js queues both
      // kinds on this queue in the same breath — a single-cue group as a plain
      // translate, a multi-cue group as translateAligned — so the collision is
      // the ordinary case rather than a corner.
      if (job.solo || job.targetLang !== head.targetLang ||
          chars + job.text.length > lane.maxBatchChars) {
        i++;
        continue;
      }
      chars += job.text.length;
      batch.push(job);
      q.splice(i, 1);
    }
  }
  return batch;
}

// `only` is "" on a lane with one pump, and "urgent"/"normal" on a lane that
// keeps a slot for the watched line — see makeLane.
async function pump(lane, only) {
  const flag = only === "urgent" ? "pumpingUrgent"
    : only === "normal" ? "pumpingNormal" : "pumping";
  if (lane[flag]) return;
  lane[flag] = true;
  const pending = () => (only === "urgent" ? lane.qUrgent.length
    : only === "normal" ? lane.qNormal.length
    : lane.qUrgent.length + lane.qNormal.length);
  try {
    await hydrated;
    await cfgReady;
    while (pending()) {
      // A loop, not an if: the other pump may have been asleep on this same
      // deadline, woken first, and armed a new one on its way out.
      for (let wait = lane.gateUntil - Date.now(); wait > 0;
           wait = lane.gateUntil - Date.now()) {
        await sleep(wait);
      }
      // Batching lane, nothing urgent pending: wait briefly for neighbours so
      // prefetch travels in one paid request instead of eight. The urgent pump
      // never waits here.
      if (lane.coalesceMs && only !== "urgent" && !lane.qUrgent.length && lane.qNormal.length < lane.maxBatch) {
        await sleep(lane.coalesceMs);
      }
      const batch = takeBatch(lane, only);
      if (!batch.length) break;
      lane.gateUntil = Date.now() + lane.minIntervalMs;
      // Which backoff episode this send belongs to: read before the request and
      // compared after it, so a second reply carrying the SAME refusal does not
      // double a backoff the first one already doubled. Reading a field cannot
      // throw, so it sits out here where the catch below can still see it —
      // and everything between taking the batch and entering the try is now
      // two assignments, neither of which can throw past the handler that
      // settles these jobs.
      const era = lane.era;
      try {
        // The namespace as it stands at the moment this batch goes out. A job's
        // cache key was built when the request was made, and the provider and
        // model are read again inside send(), behind two storage round trips —
        // long enough for the settings page to change them. Whatever comes back
        // was produced by the configuration in force somewhere across that gap,
        // and if the gap moved, no namespace can honestly claim it: the answer
        // is still returned to the caller, it simply is not filed. Serving one
        // model's output under another model's name is precisely what having a
        // namespace is for.
        const nsBefore = cacheNs();
        const outs = batch[0].send
          ? await batch[0].send()
          : await lane.send(batch.map((j) => j.text), batch[0].targetLang);
        // Recovered — but only if this reply is news. A request that left
        // before a refusal was recorded says nothing about the state the
        // refusal put the lane in, and with two pumps the look-ahead's 200
        // routinely lands after the watched line's 429. Clearing on it meant
        // the next refusal started from the base instead of doubling, so while
        // anything at all was still succeeding the backoff could never reach
        // backoffShedMs — and shedding look-ahead is the one thing that stops
        // a provider that has said stop from being asked six more times.
        if (lane.backoffMs && era === lane.era) {
          lane.backoffMs = 0;
          persistGate(lane);
        }
        if (lane.id === "byo") noteByoStatus("");
        const nsHeld = cacheNs() === nsBefore;
        try { shareMeter(outs && outs.meter, batch); } catch (_e) { /* bookkeeping */ }
        batch.forEach((job, i) => {
          const out = (outs && outs[i] !== undefined) ? outs[i] : "";
          // Solo jobs resolve with an object and cache on the content side.
          if (nsHeld && job.cacheKey && typeof out === "string" && out) {
            cacheSet(job.cacheKey, out);
          }
          job.resolve(out);
        });
      } catch (err) {
        // Settle first. Everything below is bookkeeping, and a throw in any of
        // it would leave these jobs held by a promise nobody settles — from
        // the content script's side, the worker simply stops answering. What
        // a failed request still cost goes out with the failure.
        try { shareMeter(err && err.meter, batch); } catch (_e) { /* bookkeeping */ }
        for (const job of batch) job.reject(err);
        if (err && err.rateLimited && era === lane.era) {
          lane.era++;
          lane.backoffMs = lane.backoffMs
            ? Math.min(lane.backoffMs * 2, lane.backoffMaxMs)
            : lane.backoffBaseMs;
          // 0–25% jitter so parallel tabs don't retry in lockstep
          lane.gateUntil = Date.now() + Math.round(lane.backoffMs * (1 + Math.random() * 0.25));
          persistGate(lane);
        }
        if (lane.id === "byo") noteByoStatus((err && err.code) || "failed");
      }
    }
  } catch (err) {
    // The loop itself came apart — not the request inside it. Everything that
    // was already shifted out of the queue is now held by a promise nobody
    // will ever settle, and the caller's sendResponse is never called: from
    // content.js's side the worker simply stopped answering. Rejecting is the
    // only outcome that is better than silence.
    flushLane(lane, "pump failed: " + ((err && err.message) || err), only);
  } finally {
    lane[flag] = false;
  }
}

// Awaiting cfgReady is load-bearing: a request arriving while the freshly woken
// worker still has default settings would otherwise be routed to the gtx lane
// and answered by Google while the user is on their own engine.
//
// Awaiting `hydrated` is load-bearing for the same reason, one layer down, and
// it used to happen too late. The backoff a rate limit left behind is written
// to session storage and read back when the worker wakes; the read is a real
// round trip. `enqueue` decides whether to shed a prefetch by looking at that
// backoff, and it ran first — so for the whole of that gap the lane looked
// calm, nothing was shed, and prefetches piled into a queue that could not move
// for another forty seconds. The gate then opened onto a burst, which is the
// behaviour the shedding exists to prevent. A worker is killed after thirty
// seconds idle and a deep backoff outlasts that, so this is the ordinary case
// rather than a corner of one.
// `usageTo`, when given, receives this line's share of what its request cost
// (see shareMeter); a line served from the cache cost nothing and gets none.
function promoteJob(lane, jobId, owner) {
  if (!jobId) return false;
  const q = lane.qNormal;
  const idx = q.findIndex((j) => j && j.jobId === jobId && (owner == null || j.owner === owner));
  if (idx < 0) return false;
  const [job] = q.splice(idx, 1);
  job.urgent = true;
  if (lane.singleUrgent) {
    const keep = [];
    for (const stale of lane.qUrgent.splice(0)) {
      if (job.owner != null && stale.owner !== job.owner) { keep.push(stale); continue; }
      stale.reject(tag(new Error(lane.id + " superseded"), { stale: true, code: "stale" }));
    }
    lane.qUrgent.push(...keep);
  }
  lane.qUrgent.push(job);
  pump(lane, lane.urgentSlot ? "urgent" : "");
  return true;
}

async function translate(text, targetLang, urgent, owner, usageTo, jobId) {
  await cfgReady;
  await hydrated;
  const lane = laneFor();
  const cacheKey = `${cacheNs()}|${targetLang}|${text}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);  // hits skip the gate
  return new Promise((resolve, reject) =>
    enqueue(lane, { text, targetLang, cacheKey, urgent: !!urgent, owner, usageTo, jobId: jobId || "", resolve, reject }));
}

// ---------------------------------------------------------------------------
// adapter: gtx (key-free Google endpoint)
// ---------------------------------------------------------------------------
// The endpoint occasionally returns a PARTIAL translation — the leading
// sentences translated, the tail echoed back in the source language. Verified
// transient (the same input translates fully on retry). For CJK targets the
// echo is easy to spot: a large share of latin letters survives in the output.
function looksPartial(out, text, targetLang) {
  if (!/^(zh|ja|ko)/.test(targetLang)) return false;
  const letters = (s) => (s.match(/[A-Za-z]/g) || []).length;
  const inL = letters(text);
  if (inL < 20 || letters(out) < inL * 0.35) return false;
  // Technical videos translated into CJK legitimately keep acronyms and product
  // names verbatim; only treat the output as partial if target script is
  // nearly absent or a run of 4+ English prose words survived untranslated.
  const cjk = (out.match(/[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/g) || []).length;
  return cjk < 4 || /[A-Za-z]{2,}(?:\s+[A-Za-z]{2,}){3,}/.test(out);
}

// Unofficial, key-free Google Translate endpoint (same one most free tools use).
// Returns a nested array; translated chunks live at data[0][i][0].
// Rate-limit style statuses mark the error so the pump can grow the backoff; a
// thrown fetch (endpoint unreachable — blocked network, offline) is marked
// netfail so content.js can fall back to YouTube's own translation.
async function gtxFetch(text, targetLang, attempt) {
  const url =
    "https://translate.googleapis.com/translate_a/single" +
    "?client=gtx&sl=auto" +
    "&tl=" + encodeURIComponent(targetLang) +
    "&dt=t&q=" + encodeURIComponent(text);

  let res;
  try {
    // A deadline, like every other outbound call here. Without one, a socket
    // that is accepted and then never answers — how a blocked endpoint usually
    // behaves, as opposed to a refused connection — held the free lane for as
    // long as the operating system took to give up, minutes, with the pump
    // awaiting this one send and the subtitles stuck on "…". The fall back to
    // YouTube's own translation needs an error to fire; none was coming.
    res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(GTX_TIMEOUT_MS) });
  } catch (_e) {
    throw tag(new Error("translate fetch failed"), { netfail: true, code: "netfail" });
  }
  if (res.status === 429 || res.status === 403 || res.status === 503) {
    throw tag(new Error("translate http " + res.status), { rateLimited: true, code: "limited" });
  }
  if (res.status === 502 || res.status === 504) {
    throw tag(new Error("translate http " + res.status), { netfail: true, code: "netfail" });
  }
  if (res.status >= 500) {
    throw tag(new Error("translate http " + res.status), { rateLimited: true, code: "limited" });
  }
  if (!res.ok) throw new Error("translate http " + res.status);
  let data;
  try {
    data = await res.json();
  } catch (_e) {
    throw tag(new Error("translate bad json"), { netfail: true, code: "netfail" });
  }

  let out = "";
  if (Array.isArray(data) && Array.isArray(data[0])) {
    for (const seg of data[0]) {
      if (seg && typeof seg[0] === "string") out += seg[0];
    }
  }
  out = out.trim();               // an empty 200 is a legal result, NOT a limit
  if (out && !attempt && looksPartial(out, text, targetLang)) {
    // one paced retry; if it is still partial, serve it (honest degrade)
    await sleep(400);
    return gtxFetch(text, targetLang, 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// adapter: byo (llm / deepl)
// ---------------------------------------------------------------------------
// Measured on the China-region endpoints: roughly one connection in
// several is dropped at handshake. gtx can shrug that off — content.js re-asks
// when the cue is active, and auto falls back to YouTube's own translation —
// but a BYO request has no fallback and takes a whole sentence (or eight) down
// with it, so one paced retry is worth the call.
async function withNetRetry(run) {
  try {
    return await run();
  } catch (err) {
    if (!err || !err.netfail || err.timedOut) throw err;
    await sleep(600);
    return run();
  }
}

function byoSend(texts, targetLang) {
  return metered(async (meter) => {
    const t = await resolveByo({ meter });
    return withNetRetry(() => (t.provider.kind === "deepl"
      ? deeplTranslate(texts, targetLang, t)
      : PROVIDERS.isQwenMtModel(t.provider, t.endpoint, t.model)
        ? qwenMtTranslate(texts, targetLang, t)
        : llmTranslate(texts, targetLang, t)));
  });
}

// ---------------------------------------------------------------------------
// aligned mode: one sentence in, one line per on-screen fragment out
// ---------------------------------------------------------------------------
// A sentence group is N cues of ONE spoken sentence, glued back together for
// translation quality (ASR cues are fragments with no punctuation, so
// translating them one by one produces nonsense). The cost is that the
// translation line then sits still for the whole group while the original line
// advances cue by cue — the two lines visibly run at different speeds.
//
// Aligned mode gets both: translate the sentence as a whole, then split the
// result back into N lines so each cue has its own. Only the BYO engines can do
// it — an LLM because we write the prompt, DeepL because its API takes a
// `context` string. The key-free gtx endpoint has neither and keeps the group
// behaviour.
function applyCustomPrompt(defaultSystem, lang, count) {
  if (cfg.byoPromptOverride) {
    const custom = String(cfg.byoPromptSystem || "").trim();
    if (custom) {
      return custom
        .replace(/\{\{lang\}\}/g, String(lang || ""))
        .replace(/\{\{count\}\}/g, String(count));
    }
  }
  const extra = String(cfg.byoPromptExtra || "").trim();
  if (!extra) return defaultSystem;
  return defaultSystem +
    "\nAdditional user instructions (follow these for style/terminology, " +
    "but NEVER change the required output line count or numbering format above):\n" +
    extra;
}

function alignedMessages(texts, targetLang) {
  const lang = LANG_NAMES[targetLang] || targetLang;
  const n = texts.length;
  const system =
    "You translate video subtitles. The " + n + " numbered lines below are " +
    "consecutive fragments of ONE spoken sentence, split up for on-screen timing.\n" +
    "Translate the sentence as a whole into " + lang + ", then split your " +
    "translation back into exactly " + n + " lines, so line k covers the same " +
    "part of the sentence as fragment k.\n" +
    "Rules:\n" +
    "- Output exactly " + n + " line(s), nothing else, each as N|translation\n" +
    "- Every line must be non-empty. Never merge, split, reorder or drop lines.\n" +
    "- No notes, no markdown. Keep names and numbers as-is. Spoken register.";
  return [
    { role: "system", content: applyCustomPrompt(system, lang, n) },
    { role: "user", content: packNumbered(texts) }
  ];
}

// Returns the per-fragment lines, or null when the model ignored the shape.
// Deliberately does NOT split-and-retry: halving the sentence would destroy the
// alignment this mode exists for. The caller falls back to one whole line.
async function llmAligned(texts, targetLang, target) {
  return llmOnce(texts, targetLang, target, { aligned: true });
}

async function byoAlignedSend(texts, targetLang, meter) {
  const t = await resolveByo({ meter });
  return withNetRetry(async () => {
    if (t.provider.kind === "deepl") {
      // One request: the fragments as the payload, the whole sentence as
      // context, so each line is translated knowing the rest. If any line
      // came back empty, fall back to the whole sentence instead of caching "".
      const values = await deeplTranslate(texts, targetLang, t, texts.join(" "));
      if (Array.isArray(values) && values.length === texts.length && values.every(Boolean)) {
        return { aligned: true, values };
      }
      const whole = await deeplTranslate([texts.join(" ")], targetLang, t);
      return { aligned: false, translated: whole[0] || "" };
    }
    if (PROVIDERS.isQwenMtModel(t.provider, t.endpoint, t.model)) {
      const whole = await qwenMtTranslate([texts.join(" ")], targetLang, t);
      return { aligned: false, translated: whole[0] || "" };
    }
    const values = await llmAligned(texts, targetLang, t);
    if (values) return { aligned: true, values };
    const whole = await llmTranslate([texts.join(" ")], targetLang, t);
    return { aligned: false, translated: whole[0] || "" };
  });
}

// Queued on the byo lane as a solo job so it still respects pacing and backoff.
// Not cached here: the caller owns per-cue caching (the same fragment can mean
// different things in a different sentence).
function translateAligned(texts, targetLang, urgent, owner, usageTo, jobId) {
  return cfgReady.then(() => {
    if (cfg.engine !== "byo") return { aligned: false, translated: "" };
    return new Promise((resolve, reject) => enqueue(byoLane, {
      text: texts.join(" "),
      targetLang,
      urgent: !!urgent,
      owner,
      usageTo,
      jobId: jobId || "",
      solo: true,
      cacheKey: "",
      send: () => metered((meter) => byoAlignedSend(texts, targetLang, meter).then((r) => [r])),
      resolve,
      reject
    }));
  });
}

// One list, in languages.js, so adding a language cannot leave the prompt
// saying "translate into zh-CN" or DeepL guessing at a neighbouring target.
const LANG_NAMES = LANGS.englishNames();

// Numbered-line protocol. "|" is the separator on purpose: a tab would be
// mangled into a NUL by parts of our JSON tooling, and models
// reproduce a pipe far more reliably than exotic delimiters.
function packNumbered(texts) {
  return texts.map((s, i) => (i + 1) + "|" + String(s).replace(/\s*\n\s*/g, " ")).join("\n");
}

function normalizeMsgContent(raw) {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      return "";
    }).join("");
  }
  return "";
}

function stripThinking(raw) {
  const s = String(raw || "");
  let hadThink = false;
  const out = s
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, () => { hadThink = true; return ""; })
    .replace(/<think\b[^>]*>[\s\S]*$/gi, () => { hadThink = true; return ""; })
    .replace(/<\/think>/gi, () => { hadThink = true; return ""; })
    .trim();
  return { text: out, hadThink };
}

// Returns an array of n translations, or null when the shape is off (missing,
// duplicated, extra or empty lines) — the caller then splits and retries.
function unpackNumbered(raw, n) {
  let body = stripThinking(raw).text;
  // Models like to wrap answers in a fenced block; unwrap before parsing.
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(body);
  if (fenced) body = fenced[1];
  const found = new Map();
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*[>*\-\s]*(\d+)\s*\|(.*)$/.exec(line);
    if (!m) continue;
    const id = Number(m[1]);
    if (!(id >= 1 && id <= n) || found.has(id)) continue;
    found.set(id, m[2].trim());
  }
  if (found.size !== n) return null;
  const out = [];
  for (let i = 1; i <= n; i++) {
    const v = found.get(i);
    if (!v) return null;
    out.push(v);
  }
  return out;
}

// Two-level numbering, "G.K|text": G = sentence, K = fragment inside it. It is
// the numbered protocol plus the sentence boundaries — one request can then
// carry many sentences and still come back split per on-screen cue, which is
// exactly what an SRT file needs (aligned mode does the same thing for a single
// sentence at a time, where latency rules out batching).
function packGrouped(groups) {
  const lines = [];
  groups.forEach((g, gi) => {
    g.forEach((s, k) => {
      lines.push((gi + 1) + "." + (k + 1) + "|" + String(s).replace(/\s*\n\s*/g, " "));
    });
  });
  return lines.join("\n");
}

// Returns the same shape as `groups` (one translation per fragment), or null
// when any label is missing, duplicated, empty or out of range.
function unpackGrouped(raw, groups) {
  let body = stripThinking(raw).text;
  const fenced = /^```[^\n]*\n([\s\S]*?)\n?```$/.exec(body);
  if (fenced) body = fenced[1];
  const found = new Map();                        // "g.k" -> translation
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*[>*\-\s]*(\d+)\s*\.\s*(\d+)\s*\|(.*)$/.exec(line);
    if (!m) continue;
    const gi = Number(m[1]), k = Number(m[2]);
    const g = groups[gi - 1];
    if (!g || !(k >= 1 && k <= g.length)) continue;
    const id = gi + "." + k;
    if (found.has(id)) return null;               // duplicate label: shape is off
    found.set(id, m[3].trim());
  }
  const out = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const row = [];
    for (let k = 0; k < groups[gi].length; k++) {
      const v = found.get((gi + 1) + "." + (k + 1));
      if (!v) return null;
      row.push(v);
    }
    out.push(row);
  }
  return out;
}

function llmMessages(texts, targetLang, opts) {
  const lang = LANG_NAMES[targetLang] || targetLang;
  const system =
    "You translate video subtitles. Translate each numbered input line into " + lang + ".\n" +
    "Rules:\n" +
    "- Output exactly " + texts.length + " line(s), one per input line, nothing else.\n" +
    '- Keep the numbering and the "|" separator: N|translation\n' +
    "- Never merge, split, reorder or drop lines. Never add notes or markdown.\n" +
    "- Keep names, numbers and code as-is. Natural spoken register, no honorific padding.";
  const finalSys = (opts && opts.ignoreCustomPrompt)
    ? system
    : applyCustomPrompt(system, lang, texts.length);
  return [
    { role: "system", content: finalSys },
    { role: "user", content: packNumbered(texts) }
  ];
}

// opts.bareOk   accept a single unnumbered line (single-text calls only)
// opts.aligned  use the fragment-splitting prompt instead of the plain one
// opts.messages override the prompt entirely (export's grouped protocol)
// opts.unpack   override the reply parser to match those messages
// ---------------------------------------------------------------------------
// what a request cost
// ---------------------------------------------------------------------------
// Counted from the provider's own usage block, never estimated. Every attempt
// that reached the provider counts — a batch halved and asked again after a
// malformed answer was paid for each time — and an answer that came back
// without a usage block is counted as unreported rather than guessed at.
function newMeter() {
  return { in: 0, out: 0, reported: 0, unreported: 0 };
}
function meterAdd(meter, usage) {
  if (!meter) return;
  const num = (x) => (typeof x === "number" && isFinite(x) && x >= 0 ? x : -1);
  const u = usage || {};
  const tin = num(u.prompt_tokens) >= 0 ? num(u.prompt_tokens)
    : num(u.input_tokens) >= 0 ? num(u.input_tokens)
    : num(u.promptTokenCount);
  const cOut = num(u.candidatesTokenCount);
  const tOut = num(u.thoughtsTokenCount);
  const tout = num(u.completion_tokens) >= 0 ? num(u.completion_tokens)
    : num(u.output_tokens) >= 0 ? num(u.output_tokens)
    : (cOut >= 0 || tOut >= 0) ? Math.max(0, cOut) + Math.max(0, tOut) : -1;
  if (tin < 0 && tout < 0) { meter.unreported++; return; }
  meter.in += Math.max(0, tin);
  meter.out += Math.max(0, tout);
  meter.reported++;
}
// One send, metered: its meter rides out on the answer (the lane's array) or
// on the error, so pump() can hand each line in the batch its share.
function metered(run) {
  const meter = newMeter();
  return run(meter).then(
    (r) => { if (r && typeof r === "object") r.meter = meter; return r; },
    (err) => { if (err && typeof err === "object") err.meter = meter; throw err; });
}
// A batch's usage, shared out to the lines that rode in it by their length —
// largest remainder, so the shares add up to exactly what the provider said.
// Added, not assigned: a summary asked twice for its language paid twice.
function shareMeter(meter, jobs) {
  if (!meter || !(meter.reported || meter.unreported)) return;
  if (!jobs.some((j) => j.usageTo)) return;
  const weight = jobs.map((j) => Math.max(1, String(j.text || "").length));
  const all = weight.reduce((a, b) => a + b, 0);
  const split = (total) => {
    const exact = weight.map((w) => (total * w) / all);
    const share = exact.map(Math.floor);
    let left = total - share.reduce((a, b) => a + b, 0);
    const byRest = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]);
    for (let k = 0; left > 0 && k < byRest.length; k++, left--) share[byRest[k][1]]++;
    return share;
  };
  const ins = split(meter.in);
  const outs = split(meter.out);
  jobs.forEach((j, i) => {
    const u = j.usageTo;
    if (!u) return;
    u.in = (u.in || 0) + ins[i];
    u.out = (u.out || 0) + outs[i];
    u.unreported = !!u.unreported || meter.unreported > 0;
  });
}
// What a reply says it cost: nothing at all when nothing was asked of anyone.
function spent(usageTo) {
  return usageTo && usageTo.in !== undefined ? usageTo : undefined;
}

const VERTEX_CATALOG_URL = "https://gythiro.github.io/yt-dual-subs/catalog/vertex-models.json";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const VERTEX_DEFAULT_BASE = "https://aiplatform.googleapis.com/v1";
const VERTEX_ROUTE_PROBE_MODEL = "__ytds_loc_probe__";
const VERTEX_ROUTE_PROBE_TIMEOUT_MS = 5000;
const VERTEX_ROUTE_FALLBACK_TTL_MS = 24 * 3600 * 1000;
const VERTEX_PROBE_CONCURRENCY = 3;
const VERTEX_PROBE_TIMEOUT_MS = 8000;
const VERTEX_PROBE_CACHE_TTL_MS = 12 * 3600 * 1000;
const VERTEX_PROBE_CACHE_VER = 3;
const VERTEX_CATALOG_STALE_MS = 7 * 24 * 3600 * 1000;
const VERTEX_ROUTE_400_RE = /(?:invalid|unsupported|unknown)\s+(?:resource\s+name|location|region|project|endpoint)|projects\/[^/\s]+\/locations\/global|locations?\/global\b/i;
const THINKING_CACHE_CAP = 250;

// Versioned caches so v4.1.0 entries poisoned by bare "unknown parameter" or
// unversioned "none" defaults never block v4.1.1 downgrade ladders.
let thinkingCapMap = Object.create(null);     // capKey -> succeeded step key
let tempSkipSet = new Set();                  // capKey values rejecting temperature
let noSystemSet = new Set();                  // capKey values rejecting system role
let vertexCatalogCaps = Object.create(null);  // persisted remote catalog hints
let thinkingCachesLoaded = false;
let thinkingCachesLoadPromise = null;

function ensureThinkingCaches() {
  if (thinkingCachesLoaded) return Promise.resolve();
  if (thinkingCachesLoadPromise) return thinkingCachesLoadPromise;
  thinkingCachesLoadPromise = new Promise((resolve) => {
    try {
      chrome.storage.local.get({
        thinkingCapCacheV2: {},
        tempSkipCacheV1: [],
        noSystemCapCacheV1: [],
        vertexCatalogCapsV1: {}
      }, (got) => {
        got = got || {};
        const caps = (got.thinkingCapCacheV2 && typeof got.thinkingCapCacheV2 === "object")
          ? got.thinkingCapCacheV2 : {};
        thinkingCapMap = Object.assign(Object.create(null), caps);
        tempSkipSet = new Set(Array.isArray(got.tempSkipCacheV1) ? got.tempSkipCacheV1.map(String) : []);
        noSystemSet = new Set(Array.isArray(got.noSystemCapCacheV1) ? got.noSystemCapCacheV1.map(String) : []);
        const vcat = (got.vertexCatalogCapsV1 && typeof got.vertexCatalogCapsV1 === "object")
          ? got.vertexCatalogCapsV1 : {};
        vertexCatalogCaps = Object.assign(Object.create(null), vcat);
        thinkingCachesLoaded = true;
        resolve();
      });
    } catch (_e) {
      thinkingCachesLoaded = true;
      resolve();
    }
  });
  return thinkingCachesLoadPromise;
}

function saveThinkingCap(capKey, stepKey) {
  if (!capKey || !stepKey) return;
  thinkingCapMap[capKey] = stepKey;
  const keys = Object.keys(thinkingCapMap);
  if (keys.length > THINKING_CACHE_CAP) {
    for (const k of keys.slice(0, keys.length - THINKING_CACHE_CAP)) delete thinkingCapMap[k];
  }
  try {
    chrome.storage.local.set({ thinkingCapCacheV2: Object.assign({}, thinkingCapMap) });
  } catch (_e) { /* best-effort */ }
}

function saveTempSkip(capKey) {
  if (!capKey) return;
  tempSkipSet.add(capKey);
  const arr = [...tempSkipSet].slice(-THINKING_CACHE_CAP);
  tempSkipSet = new Set(arr);
  try {
    chrome.storage.local.set({ tempSkipCacheV1: arr });
  } catch (_e) { /* best-effort */ }
}

function saveNoSystem(capKey) {
  if (!capKey) return;
  noSystemSet.add(capKey);
  const arr = [...noSystemSet].slice(-THINKING_CACHE_CAP);
  noSystemSet = new Set(arr);
  try {
    chrome.storage.local.set({ noSystemCapCacheV1: arr });
  } catch (_e) { /* best-effort */ }
}

function saveVertexCatalogCaps() {
  try {
    chrome.storage.local.set({ vertexCatalogCapsV1: Object.assign({}, vertexCatalogCaps) });
  } catch (_e) { /* best-effort */ }
}

function capKeyFor(providerId, target, modelId) {
  const pid = String(providerId || "").toLowerCase();
  const siteHost = String((target && target.endpoint) || "")
    .replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  return pid + "|" + siteHost + "|" + String(modelId || "");
}

function thinkingLadderFor(providerId, modelId, catalogHint) {
  const pid = String(providerId || "").toLowerCase();
  const id = String(modelId || "");
  if (pid === "vertex") {
    if (/^gemini-(?:1\.|2\.0|2\.5-flash-lite)/i.test(id) || catalogHint === "none") return ["omit"];
    if (/^gemini-2\.5-pro/i.test(id)) return ["budget:128", "omit"];
    if (/^gemini-2\.5-flash/i.test(id) || catalogHint === "budget") return ["budget:0", "budget:128", "omit"];
    return ["level:MINIMAL", "level:LOW", "omit"];
  }
  if (pid === "gemini") {
    if (!/^gemini-/i.test(id) || /^gemini-(?:1\.|2\.0|2\.5-flash-lite)/i.test(id)) return ["omit"];
    if (/^gemini-2\.5-pro/i.test(id)) return ["effort:low", "omit"];
    return ["effort:none", "effort:low", "omit"];
  }
  if (pid === "openai") {
    if (/^gpt-4/i.test(id)) return ["omit"];
    if (/^o\d+(?:$|[-._])/i.test(id)) return ["effort:low", "omit"];
    if (/^gpt-5/i.test(id)) return ["effort:none", "effort:minimal", "effort:low", "omit"];
    return ["omit"];
  }
  if (pid === "kimi" || pid === "doubao" || pid === "deepseek") return ["thinking:disabled", "omit"];
  if (pid === "tokenhub") return ["effort:none", "effort:low", "omit"];
  if (pid === "grok") {
    if (/^grok-4\.3/i.test(id)) return ["effort:none", "effort:low", "omit"];
    if (/^grok-(?:3-mini|4)/i.test(id)) return ["effort:low", "omit"];
    return ["omit"];
  }
  if (pid === "ollama") return ["effort:none", "omit"];
  if (pid === "openrouter") return ["or:disabled", "or:minimal", "or:low", "omit"];
  if (pid === "glm") return ["thinking:disabled", "effort:none", "omit"];
  if (pid === "qwen" || pid === "siliconflow") return ["enable_thinking:false", "omit"];
  return ["omit"];
}

function thinkingExtraForStep(stepKey) {
  if (stepKey === "effort:none") return { reasoning_effort: "none" };
  if (stepKey === "effort:minimal") return { reasoning_effort: "minimal" };
  if (stepKey === "effort:low") return { reasoning_effort: "low" };
  if (stepKey === "thinking:disabled") return { thinking: { type: "disabled" } };
  if (stepKey === "enable_thinking:false") return { enable_thinking: false };
  if (stepKey === "or:disabled") return { reasoning: { enabled: false } };
  if (stepKey === "or:minimal") return { reasoning: { effort: "minimal" } };
  if (stepKey === "or:low") return { reasoning: { effort: "low" } };
  return null;
}

function isTempError(detail) {
  return /\btemperature\b|温度/i.test(String(detail || ""));
}

// Excludes "Role must be in [user, assistant]" so unrecognized dedicated MT
// models surface protoIncompatible instead of translating the system prompt.
function isSystemRoleError(detail) {
  const s = String(detail || "");
  return /developer\s+instruction\s+is\s+not\s+enabled|system\s+instruction\s+is\s+not\s+enabled|does\s+not\s+support\s+['"`]?system['"`]?|system\s+(?:role|message)s?\s+(?:is|are)\s+not\s+supported/i.test(s);
}

function shouldFoldSystem(providerId, modelId, capKey) {
  if (capKey && noSystemSet.has(capKey)) return true;
  const pid = String(providerId || "").toLowerCase();
  const id = String(modelId || "");
  if ((pid === "gemini" || pid === "openrouter") && /(?:^|\/)gemma-/i.test(id)) return true;
  return false;
}

function foldSystemMessages(messages) {
  const sysParts = [];
  const rest = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === "system") {
      if (m.content) sysParts.push(String(m.content));
      continue;
    }
    rest.push({ role: m.role, content: m.content });
  }
  if (!sysParts.length) return rest;
  const prefix = sysParts.join("\n\n");
  const idx = rest.findIndex((m) => m.role === "user");
  if (idx >= 0) {
    rest[idx] = { role: "user", content: prefix + "\n\n" + String(rest[idx].content || "") };
  } else {
    rest.unshift({ role: "user", content: prefix });
  }
  return rest;
}

function isThinkingParamError(detail, stepKey) {
  const s = String(detail || "");
  if (!s || !stepKey || stepKey === "omit") return false;
  if (stepKey.startsWith("level:") || stepKey.startsWith("budget:")) {
    return /thinkingConfig|thinkingLevel|thinkingBudget|\bthinking\b|思考/i.test(s);
  }
  if (stepKey.startsWith("effort:")) {
    return /reasoning_effort|\breasoning\b|思考|推理/i.test(s);
  }
  if (stepKey === "thinking:disabled") {
    return /\bthinking\b|思考|推理/i.test(s);
  }
  if (stepKey === "enable_thinking:false") {
    return /enable_thinking|\bthinking\b|思考|推理/i.test(s);
  }
  if (stepKey.startsWith("or:")) {
    return /\breasoning\b|\beffort\b|mandatory|思考|推理/i.test(s);
  }
  return false;
}

function isVertexFieldUnsupportedError(detail) {
  const s = String(detail || "");
  return /unknown\s+(?:name|field)[\s:'"`]*(?:thinkingConfig|thinkingLevel|thinkingBudget)|cannot find field[\s:'"`]*(?:thinkingConfig|thinkingLevel|thinkingBudget)|unrecognized[^\n]{0,40}(?:thinkingConfig|thinkingLevel|thinkingBudget)/i.test(s);
}

function shouldOmitTemp(providerId, modelId, stepKey, isAuto, capKey) {
  if (capKey && tempSkipSet.has(capKey)) return true;
  const pid = String(providerId || "").toLowerCase();
  const id = String(modelId || "");
  if (pid === "openai") {
    if (/^o\d+(?:$|[-._])/i.test(id)) return true;
    if (/^gpt-5/i.test(id) && (isAuto || stepKey !== "effort:none")) return true;
  }
  if (pid === "kimi" || (pid === "tokenhub" && /^kimi-/i.test(id))) {
    if (isAuto || stepKey === "omit" || /^kimi-k(?:2\.5|3)/i.test(id)) return true;
  }
  return false;
}

function startLadder(providerId, modelId, capKey, catalogHint, isAuto) {
  if (isAuto) return ["omit"];
  const full = thinkingLadderFor(providerId, modelId, catalogHint);
  const cached = thinkingCapMap[capKey];
  if (cached) {
    const idx = full.indexOf(cached);
    if (idx >= 0) return full.slice(idx);
  }
  return full;
}

let vertexRouteMap = Object.create(null);     // per-key endpoint routing cache
let vertexRouteLoaded = false;
let vertexRouteLoadPromise = null;
const vertexRouteInFlight = new Map();

function ensureVertexRouteCache() {
  if (vertexRouteLoaded) return Promise.resolve();
  if (vertexRouteLoadPromise) return vertexRouteLoadPromise;
  vertexRouteLoadPromise = new Promise((resolve) => {
    try {
      chrome.storage.local.get({ vertexRouteCache: {} }, (got) => {
        const map = (got && got.vertexRouteCache && typeof got.vertexRouteCache === "object")
          ? got.vertexRouteCache : {};
        vertexRouteMap = Object.assign(Object.create(null), map);
        vertexRouteLoaded = true;
        resolve();
      });
    } catch (_e) {
      vertexRouteLoaded = true;
      resolve();
    }
  });
  return vertexRouteLoadPromise;
}

function saveVertexRouteEntry(forKey, entry) {
  if (!forKey) return;
  vertexRouteMap[forKey] = entry;
  const keys = Object.keys(vertexRouteMap);
  if (keys.length > 16) {
    keys.sort((a, b) => Number((vertexRouteMap[b] && vertexRouteMap[b].at) || 0) -
      Number((vertexRouteMap[a] && vertexRouteMap[a].at) || 0));
    const trimmed = Object.create(null);
    for (const k of keys.slice(0, 16)) trimmed[k] = vertexRouteMap[k];
    vertexRouteMap = trimmed;
  }
  try {
    chrome.storage.local.set({ vertexRouteCache: Object.assign({}, vertexRouteMap) });
  } catch (_e) { /* best-effort */ }
}

function markVertexRouteFallback(forKey) {
  if (!forKey) return;
  saveVertexRouteEntry(forKey, { fallbackOnly: true, reason: "rejected", at: Date.now() });
}

// Resolve whether a standard Vertex AI Express Mode key can use the explicit
// locations/global base URL (avoiding regional surcharges and exposing
// global-only models). Falls back cleanly to the configured base on any error.
async function resolveVertexBase(target) {
  const rawBase = String((target && target.endpoint) || "").replace(/\/+$/, "");
  if (rawBase !== VERTEX_DEFAULT_BASE || !target || !target.key) {
    return { base: rawBase, isGlobal: false, forKey: "" };
  }
  const forKey = await keyFingerprint(target.key);
  if (!forKey) return { base: rawBase, isGlobal: false, forKey: "" };
  await ensureVertexRouteCache();

  const cached = vertexRouteMap[forKey];
  if (cached && !cached.fallbackOnly && typeof cached.globalBase === "string" &&
      cached.globalBase.startsWith(VERTEX_DEFAULT_BASE + "/projects/") &&
      /\/locations\/global$/.test(cached.globalBase)) {
    return { base: cached.globalBase, isGlobal: true, forKey };
  }
  if (cached && cached.fallbackOnly) {
    const expired = (cached.reason === "unmatched" || cached.reason === "rejected") &&
      (Date.now() - Number(cached.at || 0)) >= VERTEX_ROUTE_FALLBACK_TTL_MS;
    if (!expired) return { base: rawBase, isGlobal: false, forKey };
  }

  let p = vertexRouteInFlight.get(forKey);
  if (!p) {
    p = (async () => {
      const headers = Object.assign(
        { "Content-Type": "application/json", "x-goog-api-key": target.key },
        (target.provider && target.provider.extraHeaders) || {}
      );
      let res;
      try {
        res = await fetch(
          rawBase + "/publishers/google/models/" + VERTEX_ROUTE_PROBE_MODEL + ":countTokens",
          {
            method: "POST",
            headers,
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] }),
            signal: AbortSignal.timeout(VERTEX_ROUTE_PROBE_TIMEOUT_MS)
          }
        );
      } catch (_e) {
        return { base: rawBase, isGlobal: false, forKey };
      }
      if (!res || res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
        return { base: rawBase, isGlobal: false, forKey };
      }
      const txt = await res.text().catch(() => "");
      const m = /projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\//i.exec(txt);
      if (m && m[1] !== "-" && /^[a-z0-9][a-z0-9-]*$/i.test(m[1])) {
        const project = m[1];
        const origLocation = m[2].toLowerCase();
        if (origLocation === "global") {
          saveVertexRouteEntry(forKey, { origLocation: "global", fallbackOnly: true, at: Date.now() });
          return { base: rawBase, isGlobal: false, forKey };
        }
        const globalBase = rawBase + "/projects/" + encodeURIComponent(project) + "/locations/global";
        saveVertexRouteEntry(forKey, {
          project,
          origLocation,
          globalBase,
          fallbackOnly: false,
          at: Date.now()
        });
        return { base: globalBase, isGlobal: true, forKey };
      }
      saveVertexRouteEntry(forKey, { fallbackOnly: true, reason: "unmatched", at: Date.now() });
      return { base: rawBase, isGlobal: false, forKey };
    })().finally(() => {
      vertexRouteInFlight.delete(forKey);
    });
    vertexRouteInFlight.set(forKey, p);
  }
  return p;
}

function ensureVertexCaps() {
  return ensureThinkingCaches();
}

function vertexThinkingMode(modelId) {
  const step = thinkingLadderFor("vertex", modelId, vertexCatalogCaps[modelId])[0];
  if (step === "level:MINIMAL" || step === "level:LOW") return "level";
  if (step === "budget:0" || step === "budget:128") return "budget";
  return "none";
}

function vertexRequestBody(messages, target, thinkingOverride, omitTemp) {
  const sysParts = [];
  const contents = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.role === "system") {
      if (m.content) sysParts.push(String(m.content));
      continue;
    }
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content || "") }]
    });
  }
  const modelId = PROVIDERS.normalizeVertexModelId(target && target.model) ||
    String((target && target.model) || "").replace(/^(?:publishers\/google\/)?models\//, "");
  const generationConfig = omitTemp ? {} : { temperature: 0.2 };
  const step = thinkingOverride !== undefined
    ? thinkingOverride
    : thinkingLadderFor("vertex", modelId, vertexCatalogCaps[modelId])[0];
  if (step === "level" || step === "level:MINIMAL") {
    generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
  } else if (step === "level:LOW") {
    generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
  } else if (step === "budget" || step === "budget:0") {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  } else if (step === "budget:128") {
    generationConfig.thinkingConfig = { thinkingBudget: 128 };
  }
  const body = Object.assign({
    contents,
    generationConfig
  }, target.provider.extraBody || {});
  if (sysParts.length) {
    body.systemInstruction = { parts: [{ text: sysParts.join("\n\n") }] };
  }
  return body;
}

async function vertexOnce(texts, targetLang, target, opts) {
  await ensureThinkingCaches();
  const bareOk = !!(opts && opts.bareOk);
  const messages = (opts && opts.messages) ? opts.messages
    : (opts && opts.aligned) ? alignedMessages(texts, targetLang)
    : llmMessages(texts, targetLang, opts);
  const headers = Object.assign(
    { "Content-Type": "application/json" },
    target.key ? { "x-goog-api-key": target.key } : {},
    target.provider.extraHeaders || {}
  );
  const modelId = PROVIDERS.normalizeVertexModelId(target.model) ||
    String(target.model || "").replace(/^(?:publishers\/google\/)?models\//, "");
  const rawBase = String(target.endpoint || "").replace(/\/+$/, "");
  const route = await resolveVertexBase(target);
  let activeBase = route.base;
  let usingGlobal = route.isGlobal;
  const isAuto = cfg.byoThinking === "auto";
  const timeoutMs = isAuto ? BYO_AUTO_TIMEOUT_MS : BYO_TIMEOUT_MS;
  const capKey = capKeyFor("vertex", target, modelId);
  const ladder = startLadder("vertex", modelId, capKey, vertexCatalogCaps[modelId], isAuto);
  let stepIdx = 0;
  let omitTemp = tempSkipSet.has(capKey);
  let foldSystem = shouldFoldSystem("vertex", modelId, capKey);
  let triedTempStrip = false;
  let triedSystemFold = false;
  let triedThinkingFallback = false;
  let triedRouteFallback = false;

  const sendReq = async (base, stepKey, skipTemp, useFolded) => {
    const url = base + "/publishers/google/models/" + encodeURIComponent(modelId) + ":generateContent";
    const body = vertexRequestBody(useFolded ? foldSystemMessages(messages) : messages, target, stepKey, skipTemp);
    try {
      return await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      throw fetchErrorToTag(e, "vertex");
    }
  };

  let res;
  while (true) {
    const curStep = ladder[stepIdx] || "omit";
    res = await sendReq(activeBase, curStep, omitTemp, foldSystem);
    if (usingGlobal && !triedRouteFallback && res.status === 403) {
      triedRouteFallback = true;
      markVertexRouteFallback(route.forKey);
      activeBase = rawBase;
      usingGlobal = false;
      continue;
    }
    if ((res.status === 400 || res.status === 422) &&
        (stepIdx < ladder.length - 1 || (!omitTemp && !triedTempStrip) ||
          (!foldSystem && !triedSystemFold) || (usingGlobal && !triedRouteFallback))) {
      const clone = typeof res.clone === "function" ? res.clone() : null;
      const rawDetail = clone ? await bodyDetail(clone) : "";
      if (rawDetail && !omitTemp && !triedTempStrip && isTempError(rawDetail)) {
        triedTempStrip = true;
        omitTemp = true;
        saveTempSkip(capKey);
        continue;
      }
      if (rawDetail && !foldSystem && !triedSystemFold && isSystemRoleError(rawDetail)) {
        triedSystemFold = true;
        foldSystem = true;
        saveNoSystem(capKey);
        continue;
      }
      if (rawDetail && curStep !== "omit" && stepIdx < ladder.length - 1 && isThinkingParamError(rawDetail, curStep)) {
        triedThinkingFallback = true;
        if (isVertexFieldUnsupportedError(rawDetail)) {
          stepIdx = ladder.length - 1;
        } else {
          stepIdx++;
        }
        continue;
      }
      if (usingGlobal && !triedRouteFallback && rawDetail && VERTEX_ROUTE_400_RE.test(rawDetail)) {
        triedRouteFallback = true;
        markVertexRouteFallback(route.forKey);
        activeBase = rawBase;
        usingGlobal = false;
        continue;
      }
    }
    break;
  }
  await throwForStatus(res, "vertex");
  if (!isAuto && triedThinkingFallback) {
    saveThinkingCap(capKey, ladder[stepIdx] || "omit");
  }

  let data;
  try {
    data = await res.json();
  } catch (_e) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("text/plain")) {
      throw tag(new Error("vertex answered with a page, not JSON"),
        { badShape: true, code: "notApi" });
    }
    throw tag(new Error("vertex bad json"), { badShape: true, code: "badShape" });
  }
  meterAdd(target.meter, data && data.usageMetadata);
  const cand = data && data.candidates && data.candidates[0];
  const truncated = !!(cand && cand.finishReason === "MAX_TOKENS");
  const parts = (cand && cand.content && Array.isArray(cand.content.parts)) ? cand.content.parts : [];
  const rawContent = parts.filter((p) => p && !p.thought && typeof p.text === "string")
    .map((p) => p.text).join("");
  const cleaned = stripThinking(rawContent);
  const content = cleaned.text;
  const hasThought = cleaned.hadThink || parts.some((p) => p && p.thought && p.text) ||
    !!(data && data.usageMetadata && data.usageMetadata.thoughtsTokenCount > 0);
  if (!content && hasThought) {
    throw tag(new Error("vertex answered with reasoning only"), {
      badShape: true, code: "reasoning"
    });
  }
  const parsed = (opts && opts.unpack)
    ? opts.unpack(content)
    : unpackNumbered(content, texts.length);
  if (parsed) return parsed;
  if (truncated && hasThought) {
    throw tag(new Error("vertex truncated after reasoning"), {
      badShape: true, code: "reasoning"
    });
  }
  if (!truncated && bareOk && texts.length === 1) {
    const bare = String(content).replace(/^```[^\n]*\n?|\n?```$/g, "").trim();
    const line = bare ? bare.split(/\r?\n/)[0].replace(/^\s*\d+\s*\|/, "").trim() : "";
    if (line && !/<\/?think\b/i.test(line)) return [line];
  }
  return null;
}

async function llmOnce(texts, targetLang, target, opts) {
  if (target.provider && target.provider.api === "vertex") {
    return vertexOnce(texts, targetLang, target, opts);
  }
  await ensureThinkingCaches();
  const bareOk = !!(opts && opts.bareOk);
  const provId = (target.provider && target.provider.id) || "";
  const modelId = String(target.model || "");
  const isAuto = cfg.byoThinking === "auto";
  const timeoutMs = isAuto ? BYO_AUTO_TIMEOUT_MS : BYO_TIMEOUT_MS;
  const capKey = capKeyFor(provId, target, modelId);
  const ladder = startLadder(provId, modelId, capKey, "", isAuto);
  let stepIdx = 0;
  let triedThinkingFallback = false;
  let triedTempStrip = false;
  let foldSystem = shouldFoldSystem(provId, modelId, capKey);
  let triedSystemFold = false;
  const headers = Object.assign(
    { "Content-Type": "application/json" },
    target.key ? { Authorization: "Bearer " + target.key } : {},
    target.provider.extraHeaders || {}
  );
  const messages = (opts && opts.messages) ? opts.messages
    : (opts && opts.aligned) ? alignedMessages(texts, targetLang)
    : llmMessages(texts, targetLang, opts);

  const sendReq = async (stepKey, skipTemp, useFolded) => {
    const extraThinking = thinkingExtraForStep(stepKey);
    const body = Object.assign({
      model: target.model,
      messages: useFolded ? foldSystemMessages(messages) : messages,
      stream: false
    }, skipTemp ? {} : { temperature: 0.2 },
    target.provider.extraBody || {}, extraThinking || {});
    try {
      return await fetch(target.endpoint + "/chat/completions", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (e) {
      throw fetchErrorToTag(e, "llm");
    }
  };

  let res;
  while (true) {
    const curStep = ladder[stepIdx] || "omit";
    const skipTemp = triedTempStrip || shouldOmitTemp(provId, modelId, curStep, isAuto, capKey);
    res = await sendReq(curStep, skipTemp, foldSystem);
    if ((res.status === 400 || res.status === 422) &&
        (stepIdx < ladder.length - 1 || (!skipTemp && !triedTempStrip) || (!foldSystem && !triedSystemFold))) {
      const clone = typeof res.clone === "function" ? res.clone() : null;
      const rawDetail = clone ? await bodyDetail(clone) : "";
      if (rawDetail && !skipTemp && !triedTempStrip && isTempError(rawDetail)) {
        triedTempStrip = true;
        saveTempSkip(capKey);
        continue;
      }
      if (rawDetail && !foldSystem && !triedSystemFold && isSystemRoleError(rawDetail)) {
        triedSystemFold = true;
        foldSystem = true;
        saveNoSystem(capKey);
        continue;
      }
      if (rawDetail && curStep !== "omit" && stepIdx < ladder.length - 1 && isThinkingParamError(rawDetail, curStep)) {
        triedThinkingFallback = true;
        stepIdx++;
        continue;
      }
    }
    break;
  }
  await throwForStatus(res, "llm");
  if (!isAuto && triedThinkingFallback) {
    saveThinkingCap(capKey, ladder[stepIdx] || "omit");
  }

  let data;
  try {
    data = await res.json();
  } catch (_e) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("text/plain")) {
      throw tag(new Error("llm answered with a page, not JSON"),
        { badShape: true, code: "notApi" });
    }
    throw tag(new Error("llm bad json"), { badShape: true, code: "badShape" });
  }
  meterAdd(target.meter, data && data.usage);
  const choice = data && data.choices && data.choices[0];
  const truncated = !!(choice && choice.finish_reason === "length");
  const msg = (choice && choice.message) || null;
  const cleaned = stripThinking(normalizeMsgContent(msg && msg.content));
  const content = cleaned.text;
  const hasThought = cleaned.hadThink || !!(msg && (msg.reasoning_content || msg.reasoning));
  if (!content && hasThought) {
    throw tag(new Error("llm answered with reasoning only"), {
      badShape: true, code: "reasoning"
    });
  }
  const parsed = (opts && opts.unpack)
    ? opts.unpack(content)
    : unpackNumbered(content, texts.length);
  if (parsed) return parsed;
  if (truncated && hasThought) {
    throw tag(new Error("llm truncated after reasoning"), {
      badShape: true, code: "reasoning"
    });
  }
  if (!truncated && bareOk && texts.length === 1) {
    const bare = String(content).replace(/^```[^\n]*\n?|\n?```$/g, "").trim();
    const line = bare ? bare.split(/\r?\n/)[0].replace(/^\s*\d+\s*\|/, "").trim() : "";
    if (line && !/<\/?think\b/i.test(line)) return [line];
  }
  return null;
}

// Shape failure is not a transport failure: halve the batch and retry, down to
// a single line, before giving up. A 200ms gap keeps the split from bursting
// past the lane's pacing.
async function llmTranslate(texts, targetLang, target, opts) {
  if (!texts.length) return [];
  const ignoreCustomPrompt = !!(opts && opts.ignoreCustomPrompt);
  const out = await llmOnce(texts, targetLang, target, {
    bareOk: texts.length === 1,
    ignoreCustomPrompt
  });
  if (out) return out;
  if (texts.length === 1) {
    throw tag(new Error("llm line shape"), { badShape: true, code: "badShape" });
  }
  const mid = Math.ceil(texts.length / 2);
  const a = await llmTranslate(texts.slice(0, mid), targetLang, target, opts);
  await sleep(200);
  const b = await llmTranslate(texts.slice(mid), targetLang, target, opts);
  return a.concat(b);
}

// ---------------------------------------------------------------------------
// export: the whole track, several sentences per request
// ---------------------------------------------------------------------------
// Playback translates one sentence at a time because latency is what matters
// there. A download has no such clock, so the unit becomes a CHUNK of
// consecutive sentences — a 20-minute talk costs a handful of requests instead
// of one per sentence. What it must NOT do is go the whole way and send the
// track in a single call: output caps (4k–8k tokens on most services) and the
// line-count discipline both break down long before that, and one dropped line
// invalidates the entire file.
function exportMessages(groups, targetLang) {
  const lang = LANG_NAMES[targetLang] || targetLang;
  const n = groups.reduce((sum, g) => sum + g.length, 0);
  const system =
    "You translate video subtitles into " + lang + ".\n" +
    'Each input line is "G.K|text": G is the sentence number, K is the fragment ' +
    "index inside that sentence. Fragments sharing a G are one spoken sentence, " +
    "split up for on-screen timing.\n" +
    "Translate sentence by sentence: read the whole sentence, then split your " +
    "translation back across its fragments so fragment K covers the same part.\n" +
    "Rules:\n" +
    "- Output exactly " + n + " line(s), one per input line, same order, each as G.K|translation\n" +
    "- Repeat every G.K label exactly. Never merge, split, reorder or drop lines.\n" +
    "- Every line must be non-empty. No notes, no markdown.\n" +
    "- Keep names, numbers and code as-is. Natural spoken register.";
  return [
    { role: "system", content: applyCustomPrompt(system, lang, n) },
    { role: "user", content: packGrouped(groups) }
  ];
}

async function llmOnceGrouped(groups, targetLang, target) {
  const flat = [];
  for (const g of groups) for (const s of g) flat.push(s);
  return llmOnce(flat, targetLang, target, {
    messages: exportMessages(groups, targetLang),
    unpack: (content) => unpackGrouped(content, groups)
  });
}

// Asking for the translation of a sentence to be split back into exactly K
// pieces is the one instruction weaker models drop lines on, and the risk
// compounds with the number of sentences in the request — playback only ever
// asks for one at a time. Measured: qwen-flash drops a
// line on 5 of 5 grouped requests of 24 lines, and translates the same 24 lines
// flat without a slip.
//
// So flat numbering is the rung below: one line in, one line out, nothing to
// redistribute. It costs a little quality at fragment boundaries and one extra
// request, which is nothing next to halving the chunk repeatedly.
//
// After two chunks in a row that the model would not label, stop asking: this
// provider evidently cannot do it, and every later chunk would pay the same
// wasted request. Reset when the provider or model changes (below) — the next
// one may be fine.
let groupedMisses = 0;
const GROUPED_GIVE_UP = 2;

function reshapeLike(values, groups) {
  const out = [];
  let i = 0;
  for (const g of groups) out.push(values.slice(i, (i += g.length)));
  return out;
}

async function llmExport(groups, targetLang, target) {
  if (!groups.length) return [];
  // A non-empty full-system override only documents flat N|translation, so
  // skip the two-level G.K grouped format and go straight to flat numbering.
  const hasCustomOverride = !!(cfg.byoPromptOverride && String(cfg.byoPromptSystem || "").trim());
  if (!hasCustomOverride && groupedMisses < GROUPED_GIVE_UP) {
    const out = await llmOnceGrouped(groups, targetLang, target);
    if (out) { groupedMisses = 0; return out; }
    groupedMisses++;
  }
  const flat = [];
  for (const g of groups) for (const s of g) flat.push(s);
  const plain = await llmOnce(flat, targetLang, target, { bareOk: flat.length === 1 });
  if (plain) return reshapeLike(plain, groups);

  // Neither shape held. Halve — but only ever at a SENTENCE boundary (aligned
  // mode refuses to split at all because halving a sentence destroys the
  // alignment it exists for; between sentences it costs nothing but a request).
  // A lone sentence that still fails is given up on: its fragments come back
  // empty and the caller keeps YouTube's line for those cues. One bad sentence
  // must not cost the whole download.
  if (groups.length === 1) {
    // Ultra-long single sentence fallback: if flat numbering still slipped on a
    // lone >10-cue sentence, halve the fragments once rather than blanking all.
    if (groups[0].length > 10) {
      const mid = Math.ceil(groups[0].length / 2);
      const a = await llmExport([groups[0].slice(0, mid)], targetLang, target);
      await sleep(200);
      const b = await llmExport([groups[0].slice(mid)], targetLang, target);
      return [a[0].concat(b[0])];
    }
    return [groups[0].map(() => "")];
  }
  const mid = Math.ceil(groups.length / 2);
  const a = await llmExport(groups.slice(0, mid), targetLang, target);
  await sleep(200);
  const b = await llmExport(groups.slice(mid), targetLang, target);
  return a.concat(b);
}

// DeepL has no prompt to give sentence structure to, but it does take a
// `context` string: send the fragments as the payload and the whole chunk as
// context, so every fragment is translated knowing the sentence around it.
// Its API caps a request at 50 text items, so a larger chunk splits.
const DEEPL_MAX_TEXTS = 50;

async function deeplExport(groups, targetLang, target) {
  if (!groups.length) return [];
  const flat = [];
  for (const g of groups) for (const s of g) flat.push(s);
  if (flat.length > DEEPL_MAX_TEXTS && groups.length > 1) {
    const mid = Math.ceil(groups.length / 2);
    const a = await deeplExport(groups.slice(0, mid), targetLang, target);
    await sleep(200);
    const b = await deeplExport(groups.slice(mid), targetLang, target);
    return a.concat(b);
  }
  return reshapeLike(await deeplTranslate(flat, targetLang, target, flat.join(" ")), groups);
}

async function byoExportSend(groups, targetLang, meter) {
  const t = await resolveByo({ meter });
  return withNetRetry(() => (t.provider.kind === "deepl"
    ? deeplExport(groups, targetLang, t)
    : PROVIDERS.isQwenMtModel(t.provider, t.endpoint, t.model)
      ? qwenMtExport(groups, targetLang, t)
      : llmExport(groups, targetLang, t)));
}

// One chunk = one solo job on the byo lane, so a download obeys the same pacing
// and backoff as playback. noShed because there is no second chance: an export
// chunk that is dropped is a hole in the file, not a cue that will be re-asked
// for a second later. Not urgent either — a video playing in the tab keeps
// priority over a download the user is watching a progress line for.
function translateExport(groups, targetLang, usageTo) {
  return cfgReady.then(() => {
    if (cfg.engine !== "byo") {
      throw tag(new Error("export needs an own-key engine"), { code: "noProvider" });
    }
    return new Promise((resolve, reject) => enqueue(byoLane, {
      text: groups.map((g) => g.join(" ")).join(" "),
      targetLang,
      urgent: false,
      usageTo,
      solo: true,
      noShed: true,
      cacheKey: "",
      send: () => metered((meter) => byoExportSend(groups, targetLang, meter).then((r) => [r])),
      resolve,
      reject
    }));
  });
}

// ---- video summary ----------------------------------------------------------
// BYO-only: the free endpoints translate, they do not summarize. Every piece
// rides the byo lane exactly like an export chunk — solo, noShed, not urgent —
// so a summary obeys the same pacing and backoff as everything else there.
// The stamps ride IN the text so the model can only anchor chapters to marks
// that really exist; asking it to invent times is how stamps get hallucinated.
function sumLang(targetLang) { return LANG_NAMES[targetLang] || targetLang || "the input language"; }
const SUM_SHAPE =
  "Format, exactly:\n" +
  "TLDR: <one sentence>\n" +
  "@ <stamp> <chapter title>\n" +
  "- <key point>\n" +
  "(3-8 chapters, 1-3 points each; every <stamp> must be copied verbatim from " +
  "the input stamps; no markdown, no preamble, nothing else.)";
function sumMapMessages(chunk, targetLang) {
  return [
    { role: "system", content:
      "You take notes on one segment of a video's subtitle track. Input lines " +
      "look like [m:ss] text. Write 3-6 key points in " + sumLang(targetLang) +
      ", each as \"- [m:ss] point\", the stamp copied verbatim from the line " +
      "where the point begins. No preamble, no markdown, nothing else." },
    { role: "user", content: chunk }
  ];
}
function sumReduceMessages(notes, targetLang) {
  return [
    { role: "system", content:
      "You merge segment notes of one video into a summary in " +
      sumLang(targetLang) + ".\n" + SUM_SHAPE },
    { role: "user", content: notes.join("\n\n") }
  ];
}
function sumOnceMessages(chunk, targetLang) {
  return [
    { role: "system", content:
      "You summarize a video from its subtitle track. Input lines look like " +
      "[m:ss] text. Answer in " + sumLang(targetLang) + ".\n" + SUM_SHAPE },
    { role: "user", content: chunk }
  ];
}
// DeepL holds a byo slot but has no chat endpoint — a summary cannot go there,
// and saying so beats a 404 dressed up as a connection failure.
async function sumLlm(messages, meter) {
  const target = await resolveByo({ meter });
  if (target.provider.kind !== "llm" ||
      PROVIDERS.isQwenMtModel(target.provider, target.endpoint, target.model)) {
    throw tag(new Error("summary needs a chat model"), { needLlm: true, code: "needLlm" });
  }
  const out = await llmOnce([""], "", target, {
    messages,
    unpack: (raw) => [String(raw == null ? "" : raw).trim()]
  });
  const text = (out && out[0]) || "";
  // An empty answer is not a summary. It came back as one — the unpacker
  // returns an array, and an array is truthy — so the panel rendered nothing,
  // said nothing, and cached the nothing against the track.
  if (!text.trim()) {
    throw tag(new Error("summary came back empty"), { badShape: true, code: "empty" });
  }
  return text;
}
function summarizeJob(messages, label, usageTo) {
  return cfgReady.then(() => new Promise((resolve, reject) => enqueue(byoLane, {
    text: label,
    targetLang: "",
    urgent: false,
    usageTo,
    solo: true,
    noShed: true,
    cacheKey: "",
    send: () => metered((meter) => sumLlm(messages, meter).then((r) => [r])),
    resolve,
    reject
  })));
}

// The prompts name the target language, but a small model summarizing an
// English track happily ignores that for a chunk or two — the panel then
// mixes chapters in two languages (an English TLDR over a Chinese
// chapter). For a target written in a script Latin text
// cannot fake, that wrongness is measurable; for Latin targets it is not, and
// the check stays out of the way.
// Serbian is deliberately NOT here, though its Cyrillic is as distinctive as
// Russian's: it is digraphic, Latin is equally official and is what most models
// answer in. Requiring Cyrillic made every Serbian chunk fail the check, pay
// for a retry, come back in Latin again and fall back to the first answer \u2014
// twice the bill, same output, no way for the user to see why. The rule above
// is "a script Latin text cannot fake", and Serbian Latin is not a fake.
const SUM_SCRIPTS = {
  zh: /[\u3400-\u4DBF\u4E00-\u9FFF]/, ja: /[\u3040-\u30FF\u4E00-\u9FFF]/,
  ko: /[\u1100-\u11FF\uAC00-\uD7AF]/, ru: /[\u0400-\u04FF]/,
  uk: /[\u0400-\u04FF]/, bg: /[\u0400-\u04FF]/,
  el: /[\u0370-\u03FF]/, th: /[\u0E00-\u0E7F]/, ar: /[\u0600-\u06FF]/,
  fa: /[\u0600-\u06FF]/, ur: /[\u0600-\u06FF]/, he: /[\u0590-\u05FF]/,
  iw: /[\u0590-\u05FF]/, hi: /[\u0900-\u097F]/, mr: /[\u0900-\u097F]/,
  ne: /[\u0900-\u097F]/, bn: /[\u0980-\u09FF]/, ta: /[\u0B80-\u0BFF]/,
  te: /[\u0C00-\u0C7F]/, kn: /[\u0C80-\u0CFF]/, ml: /[\u0D00-\u0D7F]/,
  gu: /[\u0A80-\u0AFF]/, pa: /[\u0A00-\u0A7F]/, ka: /[\u10A0-\u10FF]/,
  hy: /[\u0530-\u058F]/, km: /[\u1780-\u17FF]/, lo: /[\u0E80-\u0EFF]/,
  my: /[\u1000-\u109F]/, si: /[\u0D80-\u0DFF]/, am: /[\u1200-\u137F]/
};
function sumLangHolds(text, targetLang) {
  const re = SUM_SCRIPTS[String(targetLang || "").split("-")[0].toLowerCase()];
  if (!re) return true;                 // Latin-script target: cannot judge
  let expected = 0, latin = 0;
  for (const ch of String(text || "")) {
    if (re.test(ch)) expected++;
    else if (/[A-Za-z]/.test(ch)) latin++;
  }
  // Names, numbers and code legitimately stay Latin (the prompt says so), so
  // the bar is only that the expected script CARRIES the answer. Under 40
  // letters there is not enough text to accuse anyone.
  if (expected + latin < 40) return true;
  return expected / (expected + latin) >= 0.5;
}
// One reinforced retry per failed piece: a second sentence in the system
// prompt, not a new protocol. At most one extra request, and only when a
// non-Latin target came back Latin — the button was pressed for a summary the
// reader can read, and this is the cheapest way to still deliver one.
function sumStrict(messages, targetLang) {
  const note = "\nIMPORTANT: Write the ENTIRE answer in " + sumLang(targetLang) +
    " — translate the content. Only proper names, numbers and code stay as-is.";
  return messages.map((m, i) => (i === 0
    ? { role: m.role, content: m.content + note } : m));
}
async function sumJobChecked(messages, targetLang, label, usageTo) {
  const first = await summarizeJob(messages, label, usageTo);
  const text = String(Array.isArray(first) ? (first[0] || "") : (first || ""));
  if (sumLangHolds(text, targetLang)) return text;
  // The retry is a bonus attempt on top of an answer already paid for, so it
  // must not be able to take that answer down with it. Without this catch a
  // 429 on the retry — the likeliest outcome, since summarising fires several
  // calls back to back — rejected all the way out to the message handler and
  // the panel said "summary failed" for a summary that was sitting right here.
  // That was worse than before the language check existed.
  let again;
  try {
    again = await summarizeJob(sumStrict(messages, targetLang), label + " retry", usageTo);
  } catch (_e) {
    return text;
  }
  const t2 = String(Array.isArray(again) ? (again[0] || "") : (again || ""));
  // A retry that still fails the check does not beat the original — keep the
  // first answer rather than pay for a third attempt.
  return sumLangHolds(t2, targetLang) && t2 ? t2 : text;
}

// DeepL target codes, from the same shared table. Regional variants are
// required for EN and PT; ZH-HANS / ZH-HANT are the two Chinese targets.
// A language with no entry has no DeepL target, and saying so beats silently
// translating into a neighbouring one. Every code here was checked against the
// live /v2/languages list (110 targets, 2026-07-27).
const DEEPL_TARGETS = LANGS.deeplTargets();
const QWEN_MT_TARGETS = LANGS.qwenMtTargets();
const QWEN_MT_CONCURRENCY = 3;

function isUnsupportedLangError(detail) {
  return /(?:unsupported|invalid|unknown)\s+(?:target_|source_)?lang(?:uage)?|(?:target_lang|source_lang)[^\n]{0,40}(?:unsupported|invalid|not\s+supported)|暂不支持[^\n]{0,16}语/i
    .test(String(detail || ""));
}

async function qwenMtOnce(text, targetLang, target) {
  const tl = QWEN_MT_TARGETS[targetLang];
  if (!tl) {
    throw tag(new Error("qwen-mt target unsupported"), {
      unsupportedTarget: true, code: "unsupportedTarget"
    });
  }
  const headers = Object.assign(
    { "Content-Type": "application/json" },
    target.key ? { Authorization: "Bearer " + target.key } : {},
    target.provider.extraHeaders || {}
  );
  const body = {
    model: target.model,
    messages: [{ role: "user", content: String(text == null ? "" : text).replace(/\s*\n\s*/g, " ") }],
    stream: false,
    translation_options: { source_lang: "auto", target_lang: tl }
  };
  let res;
  try {
    res = await fetch(target.endpoint + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BYO_TIMEOUT_MS)
    });
  } catch (e) {
    throw fetchErrorToTag(e, "qwen-mt");
  }
  if (res.status === 400 || res.status === 422) {
    const clone = typeof res.clone === "function" ? res.clone() : null;
    const rawDetail = clone ? await bodyDetail(clone) : "";
    if (rawDetail && isUnsupportedLangError(rawDetail)) {
      throw tag(new Error("qwen-mt target unsupported"), {
        unsupportedTarget: true, code: "unsupportedTarget", detail: rawDetail, httpStatus: res.status
      });
    }
  }
  await throwForStatus(res, "qwen-mt");

  let data;
  try {
    data = await res.json();
  } catch (_e) {
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("html") || ct.includes("text/plain")) {
      throw tag(new Error("qwen-mt answered with a page, not JSON"),
        { badShape: true, code: "notApi" });
    }
    throw tag(new Error("qwen-mt bad json"), { badShape: true, code: "badShape" });
  }
  meterAdd(target.meter, data && data.usage);
  const choice = data && data.choices && data.choices[0];
  const msg = (choice && choice.message) || null;
  const content = stripThinking(normalizeMsgContent(msg && msg.content)).text;
  if (!content) {
    throw tag(new Error("qwen-mt bad shape"), { badShape: true, code: "badShape" });
  }
  return content;
}

async function qwenMtTranslate(texts, targetLang, target) {
  if (!texts.length) return [];
  const out = new Array(texts.length).fill("");
  const work = [];
  for (let i = 0; i < texts.length; i++) {
    const s = String(texts[i] == null ? "" : texts[i]).trim();
    if (s) work.push({ i, text: s });
  }
  if (!work.length) return out;
  if (work.length === 1) {
    out[work[0].i] = await qwenMtOnce(work[0].text, targetLang, target);
    return out;
  }
  let cursor = 0;
  let firstErr = null;
  async function worker() {
    while (cursor < work.length && !firstErr) {
      const item = work[cursor++];
      try {
        out[item.i] = await qwenMtOnce(item.text, targetLang, target);
      } catch (e) {
        if (!firstErr) firstErr = e;
        return;
      }
    }
  }
  const nWorkers = Math.min(QWEN_MT_CONCURRENCY, work.length);
  const workers = [];
  for (let k = 0; k < nWorkers; k++) workers.push(worker());
  await Promise.all(workers);
  if (firstErr) throw firstErr;
  return out;
}

async function qwenMtExport(groups, targetLang, target) {
  if (!groups.length) return [];
  const flat = [];
  for (const g of groups) for (const s of g) flat.push(s);
  return reshapeLike(await qwenMtTranslate(flat, targetLang, target), groups);
}

// context (optional) is sent along but not translated — DeepL uses it to
// disambiguate short fragments. That is what makes aligned mode possible here.
async function deeplTranslate(texts, targetLang, target, context) {
  const tl = DEEPL_TARGETS[targetLang];
  if (!tl) {
    throw tag(new Error("deepl target unsupported"), {
      unsupportedTarget: true, code: "unsupportedTarget"
    });
  }
  const payload = { text: texts, target_lang: tl };
  if (context) payload.context = context;
  let res;
  try {
    res = await fetch(target.endpoint + "/translate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "DeepL-Auth-Key " + target.key
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(BYO_TIMEOUT_MS)
    });
  } catch (e) {
    throw fetchErrorToTag(e, "deepl");
  }
  await throwForStatus(res, "deepl");

  let data;
  try {
    data = await res.json();
  } catch (_e) {
    throw tag(new Error("deepl bad json"), { badShape: true, code: "badShape" });
  }
  // DeepL's answer carries no token count: a request made, cost unreported.
  if (target.meter) target.meter.unreported++;
  const list = data && data.translations;
  if (!Array.isArray(list) || list.length !== texts.length) {
    throw tag(new Error("deepl bad shape"), { badShape: true, code: "badShape" });
  }
  return list.map((x) => String((x && x.text) || "").trim());
}

// The 200 characters of a provider's error body ride back to the page inside
// the Error message, which is how the popup can say something better than
// "failed". Some providers echo the request back in a 400 — headers included —
// and the read-aloud side already has an assertion saying an error text never
// carries a key. The translation side had the same exposure and no such rule.
// Shapes only: nothing here decides whether a string IS a key, it decides that
// a string shaped like one does not get repeated.
function redactSecrets(text) {
  return String(text || "")
    .replace(/\b(sk|xi|AIza)[-_A-Za-z0-9]{12,}/g, "$1-REDACTED")
    .replace(/\bAQ\.[-_A-Za-z0-9]{16,}/g, "AQ.REDACTED")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 REDACTED")
    .replace(/\b(api[-_]?key|authorization|x-goog-api-key|xi-api-key|ocp-apim-subscription-key)\b\s*[:=]\s*"?[A-Za-z0-9._~+/=-]{8,}"?/gi,
      "$1: REDACTED");
}

// One place to turn HTTP status into our error vocabulary. Auth problems the
// user must fix are never retried; 429/5xx is the lane's backoff.
//
// 401 and 403 used to share one sentence, "the key was rejected — check that
// it was copied in full". Probed with a deliberately wrong key, every provider
// we ship answers 401: siliconflow, deepseek, openrouter, glm, anthropic. So a
// 403 in the wild is almost never a mistyped key — it is a key that works on
// an account which is not allowed to make this call (no balance, no identity
// check, a model not enabled, a region block, or a local server that has not
// been told to allow us). Merging them cost a real user two rounds of checking
// a key that was never wrong, and cost us the ability to tell from the report
// which of the two they had actually hit.
function isProtoIncompatibleError(detail) {
  const s = String(detail || "");
  if (!s) return false;
  return /role\s+must\s+be\s+in\s*\[|developer\s+instruction\s+is\s+not\s+enabled|does\s+not\s+support\s+['"`]?system['"`]?|only\s+supported\s+in\s+v1\/responses|not\s+a\s+chat\s+model|not\s+supported\s+in\s+the\s+v1\/chat\/completions|chat\s+completions\s+api\s+is\s+not\s+supported/i.test(s);
}

async function throwForStatus(res, who) {
  if (res.ok) return;
  const s = res.status;
  // Read it once, here, and carry it on every error this function throws. The
  // provider almost always says something more useful than our sentence can
  // ("model not found", "please complete real-name verification", "balance
  // insufficient"), and until now we collected that text, redacted it, handed
  // it to the page — and displayed none of it. Keys are stripped by
  // redactSecrets; what is left is the provider's own words.
  const detail = await bodyDetail(res);
  if (s === 401) {
    throw tag(new Error(who + " auth " + s), { authFailed: true, code: "auth", detail: detail, httpStatus: s });
  }
  if (s === 403) {
    // …unless the body says the money ran out, which some providers dress as a
    // refusal rather than a 402.
    throw tag(new Error(who + " forbidden " + s),
      { authFailed: true, code: creditGone(detail) ? "quota" : "forbidden", detail: detail, httpStatus: s });
  }
  // 402 Payment Required is exactly that: DeepSeek and OpenRouter both answer
  // it when the balance is gone. It used to fall through to "try again in a
  // moment", which is advice that can never come true.
  if (s === 402) {
    throw tag(new Error(who + " payment " + s),
      { authFailed: true, code: "quota", detail: detail, httpStatus: s });
  }
  if (s === 429 || s === 456 || s >= 500) {
    // DeepL 456 = quota exhausted for the billing period; treat as limited so
    // the lane stops hammering, and let the popup explain it.
    // A 429 can also be an empty wallet (OpenAI and Gemini both answer it when
    // the free allowance is gone); the read-aloud side has read the body for
    // this since it shipped, and the translate side did not. And a plain 500 or
    // 502 is not a throttle: the lane still backs off, but the reader is told
    // the connection failed rather than promised it will pass.
    const spent = (s === 429 || s === 456) && (s === 456 || creditGone(detail));
    const code = spent ? "quota"
      : (s === 429 || s === 503) ? "limited" : (s >= 500 ? "server" : "limited");
    throw tag(new Error(who + " limited " + s),
      { rateLimited: true, code: code, detail: detail, httpStatus: s });
  }
  const isProto = (s === 400 || s === 404 || s === 422) && isProtoIncompatibleError(detail);
  throw tag(new Error(who + " http " + s + " " + detail), {
    badRequest: true,
    code: isProto ? "protoIncompatible" : (s === 400 || s === 404 ? "badRequest" : "http"),
    detail: detail,
    httpStatus: s
  });
}

// ---------------------------------------------------------------------------
// connection test (popup "test" button)
// ---------------------------------------------------------------------------
// read-aloud (TTS). Synthesis is requested here so the key never leaves the
// worker and host_permissions apply; playback happens in the content script (a
// worker has no audio output).
//
// This block used to say there was deliberately no lane, because the only
// caller was the options page's "save and test". Both halves stopped being
// true: ttsLane is defined with the other two, and content.js asks for a line
// on every cue plus a window of lines ahead of it. ttsTest still bypasses the
// lane — it is a user-initiated probe, not part of the playback stream.
function keyForTts(providerId) {
  return new Promise((resolve) => {
    chrome.storage.local.get({ ttsKeys: {} }, (got) => {
      const keys = (got && got.ttsKeys) || {};
      resolve(String(keys[providerId] || ""));
    });
  });
}

// Same honest-error discipline as resolveByo: every unfinished-setup state has
// its own code, and the message text never contains the key.

// The upper bound on one synthesis request. Deliberately generous: the point
// is to stop a hung socket from owning the "Testing…" button (and, later, the
// lane) until the worker is killed — not to give up on a slow provider.
//
// Below it, a separate one for the free translate endpoint. That one answers
// in well under a second when it answers at all, so its line is "something is
// wrong" rather than a budget: past it, falling
// back to YouTube's own translation beats waiting.
const GTX_TIMEOUT_MS = 12000;
const BYO_TIMEOUT_MS = 45000;      // one translate/chat call; generous, because a
                                   // long batch legitimately takes a while
const BYO_AUTO_TIMEOUT_MS = 90000; // auto thinking mode allows longer reasoning
const BYO_LIST_TIMEOUT_MS = 15000;  // asking a provider what models it has
const TTS_TIMEOUT_MS = 15000;   // synthesis AND the three voice-list fetches:
                                // "Fetch more voices" spins forever otherwise

// Which name to put in a Google request for the language being spoken now.
function googleVoiceName(t, lang) {
  const carried = /^([a-z]{2,3}-[A-Z]{2})-/.exec(t.voice);
  if (carried && carried[1] === lang) return t.voice;   // fetched FOR this language
  const short = carried
    ? (t.provider.defaultVoice || (t.provider.voices || [])[0] || "")
    : t.voice;
  return lang + "-Chirp3-HD-" + short;
}
// Kept next to the request that depends on it, so the menus and the request
// cannot drift. What actually keeps them together is narrower than it used to
// say here: the pickers list the family UNFILTERED, and the family is exempt
// from the language question (ttsVoiceAppliesTo), so for those entries the two
// agree by construction. A FETCHED name is the case both sides do check, and
// they check it with the same predicate.

// lang: the target language the line will be READ in. Optional — the two
// callers that have it pass it, and without it the language check below is
// skipped rather than guessed at.
//
// askedProvider: for the settings page's two buttons ONLY. cfg is refreshed by
// a storage.onChanged listener, which is a different async path from the write
// the page just made — so "save, then test" could reach here before cfg had
// caught up, and Preview could reach here having never written at all (the
// provider dropdown does not save on change; the language one does). Both ways
// the worker resolved a DIFFERENT provider from the one on screen, and the
// honest answer it gave for the browser's own engine — "nothing to synthesize"
// — was rendered by the page as "connection failed", for a request that never
// touched the network. Reproduced 2026-08-24.
// The override only picks WHICH provider; the key, host permission and voice
// checks below are unchanged, so naming a provider you have not configured
// gets the real "no key" answer instead of a spurious success.
async function resolveTts(lang, askedProvider) {
  const p = PROVIDERS.tts.get(askedProvider || cfg.ttsProvider);
  if (!p) throw tag(new Error("no tts provider selected"), { noKey: true, code: "noProvider" });
  // The browser's own voices need no key and no host: there is no endpoint of
  // OURS to authorize. That is not the same as "nothing leaves the machine" —
  // which is what this used to say, and it is not true of all of them. Chrome
  // also offers its own online voices (localService === false; on a Mac those
  // are the three named "Google …"), and for those the browser sends the line
  // to its own maker. Nothing we can gate: the utterance goes through the Web
  // Speech API, not through us. What we can do is not claim otherwise.
  // The custom server's address is configuration, not registry: parsed the
  // same way (and by the same parser) as the translation pane's custom base.
  let baseUrl = p.baseUrl;
  let origin = p.origin;
  // Same two-platform story as the translate pane: 百炼 answers on its own
  // global host, and Azure China is a separate cloud whose Speech endpoints
  // live on another domain entirely. Only the suffix differs there — the
  // region the reader typed still goes in front of it.
  const ttsSite = PROVIDERS.siteFor(p, (cfg.byoSiteBy || {})[p.id]);
  const hostSuffix = (ttsSite && ttsSite.suffix) || "tts.speech.microsoft.com";
  if (ttsSite) {
    if (ttsSite.baseUrl) baseUrl = ttsSite.baseUrl;
    if (ttsSite.origin) origin = ttsSite.origin;
  }
  if (p.custom) {
    const parsed = PROVIDERS.parseCustomBase(cfg.ttsBaseUrl);
    if (!parsed) throw tag(new Error("bad tts base url"), { noKey: true, code: "badBaseUrl" });
    baseUrl = parsed.baseUrl;
    origin = parsed.origin;
  }
  let key = "";
  if (!p.keyless) {
    key = await keyForTts(p.id);
    // A custom endpoint may not want a key at all (Piper/Kokoro servers ignore
    // auth) — there an empty key means "send no Authorization header", the
    // same bargain resolveByo strikes for its custom sibling.
    if (!key && !p.custom) throw tag(new Error("no tts api key"), { noKey: true, code: "noKey" });
    if (key && !PROVIDERS.isValidApiKey(key)) {
      throw tag(new Error("invalid tts api key characters"), { noKey: true, code: "badKey" });
    }
    // …and its origin may be one the manifest cannot name (a tunnel domain):
    // soft-check it and let CORS decide, exactly as resolveByo does.
    await ensureHostPermission(origin, { soft: !!p.custom });
  }
  // A voice belongs to ONE provider: "alloy" spliced into Google's naming
  // scheme yields zh-CN-Chirp3-HD-alloy, which is a 400 and reads to the user
  // as "read-aloud is broken". A stored voice that is not in this provider's
  // list is stale — a provider switched somewhere that did not rewrite it, or
  // a voice we stopped listing — so the provider's own default wins. The
  // pickers show that same default, which keeps the UI honest about what is
  // actually being spoken.
  const stored = (cfg.ttsVoice || "").trim();
  // "Belongs to this provider" is the built-in family PLUS anything the user
  // fetched for a language on the settings page — otherwise the voice they
  // just picked there would be bounced back to the default by the engine, and
  // the menu would be describing something that never plays. Fetched ids are
  // still shaped like this provider's, which is what the pattern checks.
  // The local engine's voices are whatever this machine has, so the worker
  // cannot vet them — the page that enumerated them is the only authority.
  // "Belongs to this provider" AND "works for the language being read". Both
  // pickers already ask the second question — tts.voiceAppliesTo — and the
  // engine did not, so a voice fetched for Japanese and kept after the target
  // moved to Chinese was spliced straight into the request while both menus
  // showed the family default. The menu said Ava and the speaker said Nanami,
  // reading Chinese. Google was covered by googleVoiceName rebuilding the
  // name; nothing covered Azure. (ElevenLabs is not in this story either way:
  // its ids carry no locale, so the predicate has nothing to read.) And the
  // family a provider SHIPS is exempt — see ttsVoiceAppliesTo for why the
  // first cut of this took Azure's twelve multilingual voices out with it.
  const known = PROVIDERS.tts.voiceOwned(p, stored) &&
    (!lang || PROVIDERS.tts.voiceAppliesTo(p, stored, lang));
  const voice = known ? stored : (p.defaultVoice || (p.voices || [])[0] || "");
  let region = "";
  if (p.needsRegion) {
    // The region is spliced into the request HOST — gate it to a hostname
    // label so a stray value cannot rewrite where the key gets sent.
    region = String(cfg.ttsRegion || "").trim().toLowerCase();
    if (!/^[a-z0-9]{1,42}$/.test(region)) {
      throw tag(new Error("no azure region"), { noKey: true, code: "noRegion" });
    }
  }
  return { hostSuffix: hostSuffix, provider: p, key, voice, baseUrl,
    model: ((cfg.ttsModelBy || {})[p.id] || p.defaultModel || ""), region };
}



// Qwen-TTS speaks eleven languages, not fifty; anything else is refused the same
// honest way Chirp 3 refuses what it has no voice for.
const QWEN_TTS_LANGS = new Set([
  "zh-CN", "zh-TW", "en", "fr", "de", "ru", "it", "es", "pt", "ja", "ko"
]);

// DashScope streams speech back as base64 PCM segments — 24 kHz, 16-bit,
// mono — with the finished file only offered as a URL on a storage host we
// deliberately do not ask permission for. Wrapping the samples in a WAV header
// here keeps everything on the one origin the user already granted.
function wavFromPcm(pcm, sampleRate) {
  const rate = sampleRate || 24000;
  const out = new Uint8Array(44 + pcm.length);
  const dv = new DataView(out.buffer);
  const ascii = (off, str) => {
    for (let i = 0; i < str.length; i++) out[off + i] = str.charCodeAt(i);
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + pcm.length, true);
  ascii(8, "WAVEfmt ");
  dv.setUint32(16, 16, true);          // PCM header size
  dv.setUint16(20, 1, true);           // format = PCM
  dv.setUint16(22, 1, true);           // mono
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * 2, true);    // byte rate (mono, 16-bit)
  dv.setUint16(32, 2, true);           // block align
  dv.setUint16(34, 16, true);          // bits per sample
  ascii(36, "data");
  dv.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

// What the bytes coming out of ttsSynthesize actually are. Everything is mp3
// except Qwen, which arrives as PCM and leaves here wrapped as a WAV.
function ttsMime(provider) {
  return provider && provider.kind === "qwen-tts" ? "audio/wav" : "audio/mpeg";
}

function bytesFromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// DashScope answers HTTP 200 and then puts the failure IN the stream: an event
// that is valid JSON and carries code + message instead of audio. Parsing it
// succeeds, so the read used to end with "no audio at all" — badShape, which
// carries no rateLimited flag, so the lane never backed off and the look-ahead
// went on firing into a provider that had already said stop. Mapped here onto
// the same vocabulary the HTTP statuses use, so one backend fault gets one
// answer whichever way it arrives.
function qwenBizError(payload) {
  const code = payload && typeof payload.code === "string" ? payload.code : "";
  if (!code) return null;
  let msg = "";
  try { msg = redactSecrets(String(payload.message || "").slice(0, 200)); }
  catch (_e) { /* the code alone is enough to classify */ }
  const err = new Error("qwen " + code + (msg ? " " + msg : ""));
  // The allowance being used up before the rate limit: Throttling.RateQuota is
  // requests-per-second and clears by itself, Throttling.AllocationQuota is the
  // free grant being gone and does not.
  if (/Arrearage|AllocationQuota|InsufficientQuota|QuotaExhausted/i.test(code)) {
    return tag(err, { rateLimited: true, code: "quota" });
  }
  if (/^Throttling|RateLimit|TooManyRequests/i.test(code)) {
    return tag(err, { rateLimited: true, code: "limited" });
  }
  if (/ApiKey|Unauthorized|AccessDenied|Forbidden/i.test(code)) {
    return tag(err, { authFailed: true, code: "auth" });
  }
  return tag(err, { code: "refused" });
}

// Has this provider said "you have run out", rather than "slow down" or "who
// are you"? Both of the two that do it hide it behind a status that means
// something else, and the wording those statuses earn points the reader at a
// fix that does not exist. Bounded and best-effort: the body is only ever used
// to choose between two sentences, so failing to read it costs the better one
// and nothing more.
// Shared by both sides. An exhausted allowance arrives dressed as a rejected
// key or a throttle often enough that reading the body is the only way to tell
// them apart, and the two need opposite words: one says top up, the other says
// wait. The Chinese providers say it in Chinese, and DeepSeek answers 402 with
// "Insufficient Balance" — none of which the English-only pattern matched.
function creditGone(body) {
  return /insufficient[_ ]?(quota|balance|credits?|funds)|quota[_ ]?exceeded|exceeded your current quota|out of credits?|arrears|余额不足|额度.{0,4}(不足|用完|耗尽)|欠费/i
    .test(String(body || ""));
}

// The body, once, safe to show: secrets stripped, length capped, and the JSON
// scaffolding peeled off so the line reads as a sentence rather than a dump.
async function bodyDetail(res) {
  let body = "";
  try { body = String(await res.text()).slice(0, 600); } catch (_e) { return ""; }
  let msg = "";
  try {
    const j = JSON.parse(body);
    const e = j && (j.error || j.err || j);
    msg = String((e && (e.message || e.msg)) || j.message || j.msg || "");
  } catch (_e) { /* not JSON — fall back to the raw text */ }
  return redactSecrets((msg || body).replace(/\s+/g, " ").trim()).slice(0, 200);
}

async function outOfCredit(res) {
  return creditGone(await bodyDetail(res));
}

// One more try for a connection that failed outright, the way the translate
// side has treated a dropped connection since withNetRetry was written — a
// blink of the network used to cost a whole line. Deliberately narrower than
// that one: a timeout has already spent fifteen seconds and the line it was
// for is long past, and anything the provider actually ANSWERED — a refusal, a
// throttle, an exhausted allowance — is not made truer by asking again, while
// every ask costs the user money.
async function withTtsRetry(run) {
  try {
    return await run();
  } catch (err) {
    if (!err || !err.netfail || err.timedOut) throw err;
    await sleep(600);
    return run();
  }
}

// The status rule for every read-aloud request — synthesis and voice list
// alike. It is deliberately not the shared throwForStatus: that one is the
// translate side's and calls every 5xx a rate limit. Having two rules behind
// two buttons of the same card meant one backend fault got two explanations,
// depending on whether the user pressed test or fetch voices.
async function ttsThrowForStatus(res) {
  // A 2xx answer IS the payload — the JSON that carries audioContent, the mp3
  // bytes, or the SSE stream — and the caller reads it next. Reading the body
  // HERE for a detail string that is only ever used inside a thrown error
  // consumes the stream, and every SUCCESSFUL synthesis then came back empty:
  // google-tts as noAudio (res.json() on a spent body), qwen-tts as a locked
  // stream ("connection failed"), the arrayBuffer providers as noAudio. A 2xx
  // never throws from here, so there is nothing to explain — leave the body be.
  if (res.ok) return;
  // Read once, carry on everything thrown from here: the provider's own
  // sentence is usually the specific half. Google answers 403 with "Cloud
  // Text-to-Speech API has not been used in project … Enable it by visiting",
  // which is the entire fix, and this side used to drop it and say "the key
  // was rejected (401) — check that it was copied in full" instead. Our own
  // guide already told the reader that a 403 here means the API is not
  // switched on; the product contradicted the guide.
  const detail = await bodyDetail(res);
  if (res.status === 401) {
    throw tag(new Error("tts auth 401"),
      creditGone(detail) ? { rateLimited: true, code: "quota", detail: detail }
                         : { code: "auth", detail: detail });
  }
  if (res.status === 403) {
    // Same split the translate side makes: every speech provider answers 401
    // to a key that is simply wrong, so a 403 is a key that works on an
    // account that may not make this call — an API not enabled, an unpaid
    // balance, a region.
    throw tag(new Error("tts forbidden 403"),
      { code: creditGone(detail) ? "quota" : "forbidden", detail: detail });
  }
  if (res.status === 429 || res.status >= 500) {
    // Both mean "back off", but they do not mean the same thing to the reader.
    // 429, and Azure's documented 503, get the rate-limit wording; a plain 500
    // or 502 falls through to errorKey's default, "Connection failed. Try
    // again in a moment.", which is the truth. What none of them may be is
    // badRequest: that text sends the user off to check a model name and a
    // base URL that are perfectly fine.
    const throttled = res.status === 429 || res.status === 503;
    // …and the other way round: OpenAI returns 429 when the credit is gone.
    // The rate-limit wording promises it will pass, and this will not.
    const spent = res.status === 429 && creditGone(detail);
    throw tag(new Error("tts http " + res.status), {
      rateLimited: true,
      code: spent ? "quota" : (throttled ? "limited" : "server"), detail: detail
    });
  }
  // Anything else the provider refused — 400, 404, 415, 422. NOT badRequest:
  // that sentence names a model name and a base URL, the translate card's two
  // fields, and the read-aloud card has neither. A retired ElevenLabs voice id
  // (404, and the id is in the path) sent the reader off to check two controls
  // they cannot see, past the one control that is actually wrong.
  if (!res.ok) throw tag(new Error("tts http " + res.status), { code: "refused", status: res.status, detail: detail });
}

// The most of a line that qwen3-tts-flash will accept, cut where a listener
// would not notice the seam. Not a general splitter: one line, one request —
// speaking half a sentence and then half of the next one is worse than
// speaking one whole clause.
const QWEN_TTS_MAX_CHARS = 600;
function qwenFit(text) {
  const s = String(text || "");
  if (s.length <= QWEN_TTS_MAX_CHARS) return s;
  const head = s.slice(0, QWEN_TTS_MAX_CHARS);
  const at = (marks) => {
    let best = -1;
    for (const m of marks) best = Math.max(best, head.lastIndexOf(m));
    return best;
  };
  const cut = at(["。", "！", "？", ".", "!", "?", "\n"]);
  const soft = cut > 40 ? cut : at(["，", "；", "：", ",", ";", ":", " "]);
  return (soft > 40 ? head.slice(0, soft + 1) : head).trim();
}

// Read a DashScope SSE body and hand back everything its data: lines carried.
async function qwenPcmFromSse(res) {
  const reader = res.body && res.body.getReader ? res.body.getReader() : null;
  // Read-aloud has its own word for "nothing came back to play". badShape's
  // sentence asks the reader for a model that does not think out loud, which
  // is a sentence about translating — this card has no model of that kind and
  // no line to act on.
  if (!reader) throw tag(new Error("no stream"), { code: "noAudio" });
  const dec = new TextDecoder();
  const parts = [];
  let total = 0;
  let buf = "";
  // Whatever happens below, let go of the body. A reader abandoned mid-stream
  // holds the connection until the worker is collected, and this one is thrown
  // out of by a business error in the middle of a stream.
  const release = () => {
    try { reader.cancel(); } catch (_e) { /* already done with it */ }
  };
  const takeLine = (line) => {
    if (line.slice(0, 5) !== "data:") return;
    let payload;
    try { payload = JSON.parse(line.slice(5).trim()); } catch (_e) { return; }
    const d = payload && payload.output && payload.output.audio &&
      payload.output.audio.data;
    if (!d) {
      const err = qwenBizError(payload);
      if (err) throw err;
      return;
    }
    const chunk = bytesFromB64(d);
    parts.push(chunk);
    total += chunk.length;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        takeLine(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    }
    // The last event need not end in a newline, and a multi-byte character can
    // be sitting half-decoded in the decoder. Both used to be dropped, which
    // takes the end off the spoken line.
    buf += dec.decode();
    if (buf.trim()) takeLine(buf.trim());
  } finally {
    release();
  }
  if (!total) throw tag(new Error("qwen returned no audio"), { code: "noAudio" });
  const pcm = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { pcm.set(part, at); at += part.length; }
  return pcm;
}

const escapeXml = (s) => String(s).replace(/[<>&'"]/g, (c) => (
  { "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]
));

// One utterance -> base64 audio (the shape both callers keep), one branch per
// provider kind. Google answers base64 JSON natively; the binary kinds are
// encoded here so the cache and the message envelope stay one format.
async function ttsSynthesize(text, t, targetLang) {
  const kind = t.provider.kind;
  let req;
  if (kind === "azure-speech") {
    req = {
      url: "https://" + t.region + "." + t.hostSuffix + "/cognitiveservices/v1",
      init: {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": t.key,
          "Content-Type": "application/ssml+xml",
          "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3"
        },
        // xml:lang names the DOCUMENT language; the Multilingual voice family
        // detects and follows the language of the text itself.
        body: "<speak version='1.0' xml:lang='en-US'><voice name='" + t.voice + "'>" +
          escapeXml(text) + "</voice></speak>"
      }
    };
  } else if (kind === "google-tts") {
    const lang = PROVIDERS.tts.localeFor.google[targetLang || ""];
    if (!lang) {
      throw tag(new Error("chirp has no " + (targetLang || "?")),
        { unsupportedTarget: true, code: "unsupportedTarget" });
    }
    req = {
      url: t.provider.baseUrl + "/v1/text:synthesize",
      init: {
        method: "POST",
        headers: { "X-Goog-Api-Key": t.key, "Content-Type": "application/json" },
        body: JSON.stringify({
          input: { text: text },
          // A fetched name already carries its locale and family; only the
          // short family names get assembled. But a fetched name is PINNED to
          // the language it was fetched for, and the reader can change target
          // language afterwards — that sent languageCode ja-JP carrying a
          // cmn-CN name, which is a 400 and a line that never speaks. The short
          // family name is the one that follows the reader, so it answers.
          voice: {
            languageCode: lang,
            name: googleVoiceName(t, lang)
          },
          audioConfig: { audioEncoding: "MP3" }
        })
      }
    };
  } else if (kind === "elevenlabs") {
    if (!t.voice) throw tag(new Error("no elevenlabs voice selected"), { code: "refused" });
    req = {
      url: t.provider.baseUrl + "/v1/text-to-speech/" + encodeURIComponent(t.voice) +
        "?output_format=mp3_44100_128",
      init: {
        method: "POST",
        headers: { "xi-api-key": t.key, "Content-Type": "application/json" },
        body: JSON.stringify({ text: text, model_id: t.model || "eleven_multilingual_v2" })
      }
    };
  } else if (kind === "qwen-tts") {
    if (!QWEN_TTS_LANGS.has(targetLang || "")) {
      throw tag(new Error("qwen-tts has no " + (targetLang || "?")),
        { unsupportedTarget: true, code: "unsupportedTarget" });
    }
    // qwen3-tts-flash refuses more than 600 characters with a 400, and a 400
    // is a refusal we would tell the reader to fix by changing voice — which
    // would not help, because the fault is the length. A line can only get
    // here that long if a translation more than doubled a source already
    // capped at MAX_GROUP_CHARS, so this is a last resort and not a budget:
    // cut at the last sentence end, then the last clause break, and only fall
    // back to a hard cut if the line has no punctuation at all.
    text = qwenFit(text);
    req = {
      // The site the reader picked, not the provider's first entry: 百炼 runs
      // two independent platforms and resolveTts has already resolved which
      // one this key belongs to. Reading provider.baseUrl here sent every
      // line from a global-site account to the China host, which their key
      // does not answer to and the manifest was never asked to reach.
      url: (t.baseUrl || t.provider.baseUrl) +
        "/api/v1/services/aigc/multimodal-generation/generation",
      init: {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + t.key,
          "Content-Type": "application/json",
          // Streaming is not for speed here: the non-streaming reply hands
          // back only a URL on a storage host, and asking for that host is a
          // permission the feature does not need.
          "X-DashScope-SSE": "enable"
        },
        body: JSON.stringify({
          model: t.model || "qwen3-tts-flash",
          input: { text: text, voice: t.voice }
        })
      }
    };
  } else {
    // No key = no Authorization header at all (custom endpoints; the named
    // OpenAI provider cannot get here keyless — resolveTts threw).
    const headers = { "Content-Type": "application/json" };
    if (t.key) headers["Authorization"] = "Bearer " + t.key;
    req = {
      url: (t.baseUrl || t.provider.baseUrl) + "/audio/speech",
      init: {
        method: "POST",
        headers: headers,
        body: JSON.stringify({
          model: t.model,
          voice: t.voice,
          input: text,
          response_format: "mp3"
        })
      }
    };
  }
  let res;
  try {
    // Synthesis is the only fetch in this worker with no upper bound on it.
    // A connection that opens and then goes quiet keeps "Testing…" on the
    // settings page until the service worker is killed thirty seconds later,
    // and the user is looking at a button that will never answer. An abort
    // lands in the catch below as netfail — "cannot reach that endpoint",
    // which is what happened. 15s is generous for one sentence.
    res = await fetch(req.url, Object.assign({}, req.init, {
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS)
    }));
  } catch (e) {
    if (isHeaderTypeError(e)) {
      throw tag(new Error("tts bad key header"), { noKey: true, code: "badKey" });
    }
    // Which kind of "no answer" this was. A dropped connection is worth one
    // more try; the fifteen-second timeout above is not — see withTtsRetry.
    const timedOut = !!e && (e.name === "TimeoutError" || e.name === "AbortError");
    throw tag(new Error("tts fetch failed"),
      { netfail: true, timedOut: timedOut, code: "netfail" });
  }
  await ttsThrowForStatus(res);
  if (kind === "google-tts") {
    let data;
    try { data = await res.json(); } catch (_e) { data = null; }
    const b64 = data && typeof data.audioContent === "string" ? data.audioContent : "";
    if (!b64) throw tag(new Error("tts empty audio"), { code: "noAudio" });
    return b64;
  }
  if (kind === "qwen-tts") {
    return b64FromBuf(wavFromPcm(await qwenPcmFromSse(res), 24000).buffer);
  }
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength === 0) {
    throw tag(new Error("tts empty audio"), { code: "noAudio" });
  }
  return b64FromBuf(buf);
}

// The language a settings-page message names, if it is one we offer: shape
// checked so nothing unprintable can ride in it, then membership checked
// against the one list of target languages. Anything else answers "", and the
// caller reads storage as before.
function ttsAskedLang(raw) {
  const s = String(raw || "");
  if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(s)) return "";
  return self.YTDS_LANGS && self.YTDS_LANGS.get && self.YTDS_LANGS.get(s) ? s : "";
}

// User-initiated probe from the options page — the read-aloud twin of byoTest.
// The probe speaks in the CURRENT target language: for Google that is the
// language the voice name is built from, so testing anything else would pass
// on a voice that then fails on the first real subtitle.
async function ttsTest(voiceOverride, asked) {
  // The language first, and then resolve WITH it. This was the one path that
  // resolved without it, which made it the one path that would cheerfully
  // sample a voice the video is not going to get: the settings page said
  // "connected — sampled with Xiaoyi", played Xiaoyi, and YouTube then read
  // the line in the family default. A button whose whole job is to tell you
  // whether this will work has to be asked the same question the playback is.
  //
  // The page may name the language too. The language dropdown DOES write on
  // change, so reading storage is usually right — but "usually" is the same
  // race the provider had, one storage round-trip wide, and a button pressed
  // the instant after a change is exactly when it is open. Shape-checked
  // rather than trusted: a value that is not a language tag is ignored, not
  // spliced into a request.
  const a = asked || {};
  // Shape first, then membership. The shape alone let "en-US" through — well
  // formed, not one of our fifty — and the Google path then threw
  // unsupportedTarget for a language the extension does not offer, while
  // playback, reading the stored code, worked fine. An unknown code falls
  // back to storage exactly like a malformed one.
  const named = ttsAskedLang(a.targetLang);
  const targetLang = named || await new Promise((resolve) => {
    chrome.storage.sync.get({ targetLang: "zh-CN" }, (got) => {
      resolve((got && got.targetLang) || "zh-CN");
    });
  });
  const t = await resolveTts(targetLang, a.provider);
  if (t.provider.kind === "local-speech") {
    // Nothing to probe: no key, no endpoint. The settings page speaks the
    // sample itself, which IS the test.
    return { bytes: 0, ms: 0, voice: voiceOverride || t.voice, local: true,
      lang: targetLang };
  }
  // Previewing a voice you have not saved yet is the whole point of a preview:
  // the caller may name one, and it is honoured only if it belongs to the
  // provider actually resolved — the same predicate resolveTts applies to what
  // is in storage, not a second opinion. The second opinion this replaces was
  // the built-in table alone, which refuses every FETCHED voice: exactly the
  // ones a preview exists for. You pressed Preview on the name you had just
  // pulled down, heard the family default, and chose from that.
  if (voiceOverride && PROVIDERS.tts.voiceOwned(t.provider, voiceOverride)) {
    t.voice = voiceOverride;
  }
  let fetchedCatalog = null;
  if (t.provider.kind === "elevenlabs" && !t.voice) {
    fetchedCatalog = await fetchElevenLabsVoices(t, 5);
    if (!fetchedCatalog.voices.length) {
      throw tag(new Error("no elevenlabs voices available"), { code: "refused" });
    }
    t.voice = fetchedCatalog.voices[0];
  }
  // A sentence in the language being READ, not "Hi." — the point is to hear
  // this voice speak your language, and an English probe passes on a voice
  // that then mangles the first real subtitle.
  const line = (self.YTDS_LANGS && self.YTDS_LANGS.sample(targetLang)) || "Hi.";
  const started = Date.now();
  let b64;
  try {
    b64 = await withTtsRetry(() => ttsSynthesize(line, t, targetLang));
  } catch (err) {
    if (t.provider.kind === "elevenlabs" && err && err.status === 404 && !fetchedCatalog) {
      let cat = null;
      try { cat = await fetchElevenLabsVoices(t, 5); } catch (_e) { /* keep original 404 */ }
      const alt = cat && cat.voices.find((v) => v !== t.voice);
      if (!alt) throw err;
      fetchedCatalog = cat;
      t.voice = alt;
      b64 = await withTtsRetry(() => ttsSynthesize(line, t, targetLang));
    } else {
      throw err;
    }
  }
  if (fetchedCatalog) rememberElevenAutoVoice(fetchedCatalog.forKey, t.voice);
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor(b64.length * 3 / 4) - pad;
  // The audio rides back so the settings page can play what it just paid for.
  const out = { bytes, ms: Date.now() - started, voice: t.voice, b64,
    mime: ttsMime(t.provider) };
  if (fetchedCatalog) {
    out.voices = fetchedCatalog.voices;
    out.names = fetchedCatalog.names;
    out.forKey = fetchedCatalog.forKey;
    out.forBase = fetchedCatalog.forBase;
  }
  return out;
}

const elevenAutoVoiceCache = new Map();
const ELEVEN_AUTO_VOICE_MAX = 16;
function rememberElevenAutoVoice(fp, voiceId) {
  if (!fp || !voiceId) return;
  elevenAutoVoiceCache.delete(fp);
  elevenAutoVoiceCache.set(fp, voiceId);
  if (elevenAutoVoiceCache.size > ELEVEN_AUTO_VOICE_MAX) {
    elevenAutoVoiceCache.delete(elevenAutoVoiceCache.keys().next().value);
  }
}

// Speech for one subtitle line, as base64 the content script can turn into a
// Blob — sendMessage is JSON, an ArrayBuffer would not survive the trip. Small
// LRU so a replayed or re-entered cue does not bill the user twice; keyed by
// provider+voice+text because a voice change must not serve the old voice.
const TTS_CACHE = new Map();
const TTS_CACHE_MAX = 30;

function b64FromBuf(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const STEP = 0x8000;            // String.fromCharCode arg-count limit safety
  for (let i = 0; i < bytes.length; i += STEP) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return btoa(bin);
}

async function ttsSpeak(text, targetLang, urgent) {
  const line = String(text || "").trim();
  if (!line) throw tag(new Error("tts empty input"), { code: "badRequest" });
  const t = await resolveTts(targetLang);
  // Local speech never becomes bytes: a service worker has no
  // speechSynthesis, and there would be nothing to cache anyway. The reply
  // says "say this yourself" and the page that has a speaker does it.
  if (t.provider.kind === "local-speech") {
    return { local: true, voice: t.voice, lang: targetLang || "", cached: false };
  }
  let elevenFp = "";
  if (t.provider.kind === "elevenlabs" && !t.voice) {
    elevenFp = await keyFingerprint(t.key);
    let picked = (elevenFp && elevenAutoVoiceCache.get(elevenFp)) || "";
    if (!picked) {
      const cat = await fetchElevenLabsVoices(t, 1);
      if (!cat.voices.length) {
        throw tag(new Error("no elevenlabs voices available"), { code: "refused" });
      }
      picked = cat.voices[0];
      rememberElevenAutoVoice(cat.forKey || elevenFp, picked);
      if (cfg.ttsProvider === "elevenlabs" && !cfg.ttsVoice) {
        try { chrome.storage.sync.set({ ttsVoice: picked }); } catch (_e) { /* best-effort */ }
      }
    }
    t.voice = picked;
  }
  // The language is part of the identity: the same line synthesized under a
  // different target is different audio (Google even bakes it into the voice).
  // The model and the address are part of what produced this audio. Without
  // them, changing the model on a custom server — or pointing it at a
  // different server entirely — went on replaying the previous one's voice for
  // everything still in the cache, which is the reader hearing a change they
  // asked for not happen.
  const key = t.provider.id + "|" + (t.model || "") + "|" + ttsCatalogBase(t) +
    "|" + t.voice + "|" + (targetLang || "") + "|" + line;
  const hit = TTS_CACHE.get(key);
  if (hit) {
    TTS_CACHE.delete(key);        // refresh recency
    TTS_CACHE.set(key, hit);
    return { b64: hit, mime: ttsMime(t.provider), cached: true };
  }
  // Only now — a cache hit must not wait on a round trip, and it cannot be
  // shed either. Past this point the request is going to the network, so the
  // backoff that a rate limit left behind has to be in memory before enqueue
  // decides whether to shed: that read is a real cross-process round trip and
  // running it after the decision is precisely the bug d5e7063 fixed on the
  // translation side.
  await hydrated;
  const b64 = await new Promise((resolve, reject) => enqueue(ttsLane, {
    text: line,
    targetLang: targetLang || "",
    urgent: !!urgent,
    // No cacheKey: TTS has its own store below. Handing one to the lane would
    // file audio under a translation namespace.
    send: () => withTtsRetry(async () => {
      try {
        return await ttsSynthesize(line, t, targetLang);
      } catch (err) {
        if (t.provider.kind !== "elevenlabs" || !err || err.status !== 404) throw err;
        const staleVoice = t.voice;
        let cat = null;
        try { cat = await fetchElevenLabsVoices(t, 1); } catch (_e) { /* keep original 404 */ }
        const alt = cat && cat.voices.find((v) => v !== staleVoice);
        if (!alt) throw err;
        rememberElevenAutoVoice(cat.forKey || elevenFp, alt);
        t.voice = alt;
        if (cfg.ttsProvider === "elevenlabs" && cfg.ttsVoice === staleVoice) {
          try { chrome.storage.sync.set({ ttsVoice: alt }); } catch (_e) { /* best-effort */ }
        }
        return await ttsSynthesize(line, t, targetLang);
      }
    }).then((out) => [out]),
    resolve, reject
  }));
  TTS_CACHE.set(key, b64);
  if (TTS_CACHE.size > TTS_CACHE_MAX) {
    const oldest = TTS_CACHE.keys().next().value;
    TTS_CACHE.delete(oldest);
  }
  return { b64, mime: ttsMime(t.provider), cached: false };
}

// ---------------------------------------------------------------------------
// Runs one real request against the saved configuration and reports a code the
// popup turns into a sentence. Bypasses the lane: it is a user-initiated probe,
// not part of the playback stream.
async function byoTest(targetLang) {
  const t = await resolveByo();
  if (t.provider.kind === "deepl") {
    const langs = await deeplTargets(t);
    const want = DEEPL_TARGETS[targetLang];
    if (langs && want && !langs.includes(want.split("-")[0])) {
      throw tag(new Error("deepl target unsupported"), {
        unsupportedTarget: true, code: "unsupportedTarget"
      });
    }
    const out = await deeplTranslate(["Hello."], targetLang, t);
    return { sample: out[0] };
  }
  if (PROVIDERS.isQwenMtModel(t.provider, t.endpoint, t.model)) {
    const out = await qwenMtTranslate(["Hello."], targetLang, t);
    return { sample: out[0] };
  }
  const out = await llmTranslate(["Hello."], targetLang, t, { ignoreCustomPrompt: true });
  return { sample: out[0] };
}

// Vertex AI Express Mode exposes no control-plane GET /models endpoint for API
// keys. Instead we assemble text-only Google candidates from public catalogs
// (without hard-coding a model name prefix) and probe each candidate with the
// user's own key via the free :countTokens endpoint at bounded concurrency.
async function fetchJsonSoft(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs || VERTEX_PROBE_TIMEOUT_MS) });
    if (!res || !res.ok) return null;
    return await res.json();
  } catch (_e) {
    return null;
  }
}

async function vertexModels(t, opts) {
  await ensureThinkingCaches();
  const forKey = await keyFingerprint(t.key);
  const forBase = t.endpoint || "";
  const force = !!(opts && opts.force);
  const route = await resolveVertexBase(t);

  if (!force) {
    const cached = await new Promise((resolve) => {
      try {
        chrome.storage.local.get({ vertexProbeCache: null }, (got) => {
          resolve((got && got.vertexProbeCache) || null);
        });
      } catch (_e) { resolve(null); }
    });
    if (cached && cached.forKey === forKey && cached.forBase === forBase &&
        cached.routeVer === VERTEX_PROBE_CACHE_VER && cached.route === route.base &&
        Array.isArray(cached.models) && cached.models.length &&
        (Date.now() - Number(cached.at || 0)) < VERTEX_PROBE_CACHE_TTL_MS) {
      if (cached.catalogCaps && typeof cached.catalogCaps === "object") {
        let dirty = false;
        for (const [cid, hint] of Object.entries(cached.catalogCaps)) {
          if (hint && !vertexCatalogCaps[cid]) { vertexCatalogCaps[cid] = hint; dirty = true; }
        }
        if (dirty) saveVertexCatalogCaps();
      }
      return cached;
    }
  }

  const candidateIds = [];
  const seen = new Set();
  const runCaps = Object.create(null);
  let capsDirty = false;
  const addCandidate = (rawId, thinkingHint) => {
    const id = PROVIDERS.normalizeVertexModelId(rawId);
    if (!id || !PROVIDERS.isVertexCandidateId(id)) return;
    if (thinkingHint === "level" || thinkingHint === "budget" || thinkingHint === "none") {
      runCaps[id] = thinkingHint;
      if (vertexCatalogCaps[id] !== thinkingHint) {
        vertexCatalogCaps[id] = thinkingHint;
        capsDirty = true;
      }
    }
    if (seen.has(id)) return;
    seen.add(id);
    candidateIds.push(id);
  };

  // Saved model and shipped seeds go first so external registries can never
  // push them past the 24-candidate probe cap.
  addCandidate((cfg.byoModelBy && cfg.byoModelBy.vertex) || "", "");
  if (cfg.byoProvider === "vertex") addCandidate(cfg.byoModel, "");
  for (const m of (t.provider.probeSeeds || t.provider.models || [])) addCandidate(m, "");

  let catalogGeneratedAt = "";
  let catalogStale = false;
  const catDoc = await fetchJsonSoft(VERTEX_CATALOG_URL, VERTEX_PROBE_TIMEOUT_MS);
  if (catDoc) {
    const parsed = PROVIDERS.extractVertexCandidatesFromCatalog(catDoc);
    catalogGeneratedAt = parsed.generatedAt || "";
    if (catalogGeneratedAt) {
      const ts = Date.parse(catalogGeneratedAt);
      if (Number.isFinite(ts) && (Date.now() - ts) > VERTEX_CATALOG_STALE_MS) {
        catalogStale = true;
      }
    }
    for (const entry of parsed.models) addCandidate(entry.id, entry.thinking);
  }

  const orDoc = await fetchJsonSoft(OPENROUTER_MODELS_URL, VERTEX_PROBE_TIMEOUT_MS);
  if (orDoc) {
    const orEntries = PROVIDERS.extractVertexCandidatesFromOpenRouter(orDoc).slice();
    orEntries.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
    for (const entry of orEntries) {
      addCandidate(entry.id, entry.thinking);
    }
  }
  if (capsDirty) saveVertexCatalogCaps();

  const queue = candidateIds.slice(0, 24);
  if (!queue.length) return { models: [], forKey, forBase };

  const headers = Object.assign(
    { "Content-Type": "application/json" },
    t.key ? { "x-goog-api-key": t.key } : {},
    t.provider.extraHeaders || {}
  );
  const probeBody = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "ping" }] }] });

  async function runProbe(probeBase, allowRouteFallback) {
    const statusMap = new Map();
    let fatalErr = null;
    let routeRejected = false;
    let rateLimited = false;
    let netErrors = 0;
    let cursor = 0;

    async function worker() {
      while (cursor < queue.length && !fatalErr && !rateLimited && !routeRejected) {
        const id = queue[cursor++];
        let res;
        try {
          res = await fetch(
            probeBase + "/publishers/google/models/" + encodeURIComponent(id) + ":countTokens",
            {
              method: "POST",
              headers,
              body: probeBody,
              signal: AbortSignal.timeout(VERTEX_PROBE_TIMEOUT_MS)
            }
          );
        } catch (e) {
          if (isHeaderTypeError(e)) { fatalErr = fetchErrorToTag(e, "vertex"); return; }
          netErrors++;
          continue;
        }
        if (res.ok) {
          statusMap.set(id, "ok");
        } else if (res.status === 401) {
          try { await throwForStatus(res, "vertex"); } catch (e) { fatalErr = e; }
          return;
        } else if (res.status === 403) {
          if (allowRouteFallback) {
            routeRejected = true;
            return;
          }
          try { await throwForStatus(res, "vertex"); } catch (e) { fatalErr = e; }
          return;
        } else if (res.status === 429) {
          rateLimited = true;
          return;
        } else if (res.status === 400) {
          if (allowRouteFallback) {
            const clone = typeof res.clone === "function" ? res.clone() : null;
            const rawDetail = clone ? await bodyDetail(clone) : "";
            if (rawDetail && VERTEX_ROUTE_400_RE.test(rawDetail)) {
              routeRejected = true;
              return;
            }
          }
          statusMap.set(id, "uncertain");
        }
        // 404 (and other non-auth status) means this model id is unavailable for
        // this Express Mode key / region and is simply excluded.
      }
    }

    const workers = [];
    const nWorkers = Math.min(VERTEX_PROBE_CONCURRENCY, queue.length);
    for (let i = 0; i < nWorkers; i++) workers.push(worker());
    await Promise.all(workers);

    if (fatalErr) throw fatalErr;
    if (routeRejected && allowRouteFallback) {
      markVertexRouteFallback(route.forKey);
      return runProbe(forBase, false);
    }
    const verified = queue.filter((id) => statusMap.get(id) === "ok");
    const uncertain = queue.filter((id) => statusMap.get(id) === "uncertain");
    return { verified, uncertain, rateLimited, netErrors, usedBase: probeBase };
  }

  const outcome = await runProbe(route.base, route.isGlobal);
  const { verified, uncertain, rateLimited, netErrors, usedBase } = outcome;
  const models = verified.concat(uncertain);
  if (!models.length) {
    if (rateLimited) throw tag(new Error("vertex probe rate limited"), { rateLimited: true, code: "limited" });
    if (netErrors === queue.length) throw tag(new Error("vertex probe netfail"), { netfail: true, code: "netfail" });
  }

  const result = {
    models,
    verified,
    uncertain,
    rateLimited,
    catalogStale,
    catalogGeneratedAt,
    catalogCaps: Object.assign({}, runCaps),
    forKey,
    forBase,
    route: usedBase,
    routeVer: VERTEX_PROBE_CACHE_VER,
    at: Date.now()
  };
  if (models.length && !rateLimited) {
    try { chrome.storage.local.set({ vertexProbeCache: result }); } catch (_e) { /* ignore */ }
  }
  return result;
}

// Model list from the user's own key, for the options page dropdown. Asking the
// endpoint beats shipping a curated list that quietly rots (gemini-2.0-flash was
// already out of quota on free keys before we ever tested it).
async function byoModels(providerId, opts) {
  const t = await resolveByo({ needModel: false, provider: providerId });
  if (t.provider.kind === "deepl" || t.provider.noModelList) return { models: [] };
  if (t.provider.vertexModelProbe) return vertexModels(t, opts);
  const authHeaders = !t.key ? {}
    : (t.provider.modelsKeyHeader
      ? { [t.provider.modelsKeyHeader]: t.key }
      : { Authorization: "Bearer " + t.key });
  const headers = Object.assign(
    authHeaders,
    t.provider.extraHeaders || {},
    t.provider.modelsHeaders || {}
  );
  let res;
  try {
    res = await fetch(t.endpoint + (t.provider.modelsPath || "/models"),
      { headers, signal: AbortSignal.timeout(BYO_LIST_TIMEOUT_MS) });
  } catch (e) {
    throw fetchErrorToTag(e, "models");
  }
  await throwForStatus(res, "llm");
  let data;
  try {
    data = await res.json();
  } catch (_e) {
    throw tag(new Error("models bad json"), { badShape: true, code: "badShape" });
  }
  const rows = (data && Array.isArray(data.data)) ? data.data : [];
  // The endpoint and the key this list belongs to travel WITH it: the settings
  // page keeps the list across reloads, and a list fetched from one server (or
  // with one key) must not be shown for another. It never sees the key itself.
  return { models: PROVIDERS.usableModels(rows),
    forKey: await keyFingerprint(t.key), forBase: t.endpoint || "" };
}

// What this speech provider still offers. The shipped lists carry versions in
// their names — qwen3-tts-flash, tts-1, eleven_multilingual_v2 — and the day a
// provider retires one, the dropdown here would go on offering it. The
// translation pane already asks; this is the same question on this side.
// Google and Azure have no model to choose, only voices, and both can already
// list those.
async function ttsModels(providerId) {
  const t = await resolveTts(undefined, providerId);
  const p = t.provider;
  if (!p.listModels) return { models: [], listable: false };
  const base = (t.baseUrl || "").replace(/\/+$/, "");
  if (!base) return { models: [], listable: false };
  // ElevenLabs authenticates with its own header, the way synthesis and the
  // voice list on this same provider already do. Sending it a Bearer token
  // reaches the right address and is refused there — which is the fault the
  // path fix above was meant to end, arriving one line later.
  const headers = !t.key ? {}
    : (p.keyHeader ? { [p.keyHeader]: t.key } : { Authorization: "Bearer " + t.key });
  let res;
  try {
    // Most of these are OpenAI-compatible servers whose address already ends
    // in /v1, so "/models" hangs off it. ElevenLabs is not: its base carries no
    // version, because synthesis and voices each name their own (/v1/… and
    // /v2/…). Asking it for /models is a 404 — measured — so "the model you
    // are using has been retired" could never fire for that provider, and the
    // comment below about the shape it answers with was written for a path
    // that has never returned anything.
    res = await fetch(base + (p.modelsPath || "/models"),
      { headers, signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
  } catch (e) {
    throw fetchErrorToTag(e, "tts models");
  }
  await ttsThrowForStatus(res);
  let data;
  try { data = await res.json(); } catch (_e) {
    // Same reason as the synthesis paths: badShape's sentence is about a
    // translation model answering in the wrong shape. What happened here is
    // that the server did not answer with a list.
    throw tag(new Error("tts models bad json"), { badShape: true, code: "noAudio" });
  }
  // OpenAI-compatible servers answer {data:[{id}]}; ElevenLabs answers a bare
  // array of {model_id}. Take whichever shape arrives.
  const rows = (data && data.data) || (Array.isArray(data) ? data : []);
  const ids = rows.map((m) => m && (m.id || m.model_id)).filter(Boolean);
  return { models: ids, listable: true,
    forKey: await keyFingerprint(t.key), forBase: ttsCatalogBase(t) };
}

// The address a stored catalogue belongs to, computed ONE way for everyone.
// The settings page tags a list it fetched with this and later asks for it back
// under the same name; where the two were computed differently the list was
// written down and never found again. Azure returned no tag at all (its
// request host is built from the region, and the provider has no baseUrl), and
// a custom server's list was tagged with the address the reader typed while the
// lookup asked for the provider's empty one. Both lists vanished on reopen.
function ttsCatalogBase(t) {
  const p = (t && t.provider) || {};
  if (p.kind === "azure-speech") {
    return "https://" + (t.region || "") + "." + (t.hostSuffix || "");
  }
  return String((t && t.baseUrl) || p.baseUrl || "").replace(/\/+$/, "");
}

// The read-aloud twin of byoModels: the voices this provider has FOR THE
// LANGUAGE BEING READ. Deliberately a button on the settings page rather than
// something the popup does on open — a menu that needs the network is a menu
// that is empty on a train, and the built-in family list is the answer when
// this fails. Google filters server-side; Azure returns everything it has and
// is narrowed here, which is why the result is cached rather than re-fetched.
async function fetchElevenLabsVoices(t, maxPages) {
  const p = t.provider;
  const limit = maxPages || 5;
  // 100 is the largest page the endpoint serves, and a library of cloned
  // voices goes past it. Without following the token the menu stopped at the
  // first hundred and everything after it looked deleted. Bounded at five
  // pages: a request per page against a 15s timeout each, and five hundred
  // entries is already more than a dropdown can be read at.
  // A Set, not an array: a page that repeats — see the token check below —
  // must not put the same voice in the menu twice, and neither must an
  // overlap between two pages of a library someone is editing while we walk
  // it. Insertion order is kept, so the list is still the endpoint's order.
  const seen = new Set();
  const names = {};
  let token = "";
  let res;
  for (let page = 0; page < limit; page++) {
    try {
      res = await fetch(p.baseUrl + "/v2/voices?page_size=100" +
        (token ? "&next_page_token=" + encodeURIComponent(token) : ""),
        { headers: { "xi-api-key": t.key }, signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
    } catch (e) {
      throw fetchErrorToTag(e, "voices");
    }
    await ttsThrowForStatus(res);
    const data = await res.json().catch(() => null);
    for (const v of (data && data.voices) || []) {
      if (!v || !v.voice_id) continue;
      seen.add(v.voice_id);
      // The id is opaque; the service just told us what it is called. Losing
      // that turns the picker into a column of tokens.
      if (v.name) names[v.voice_id] = String(v.name);
    }
    const next = (data && data.has_more && data.next_page_token) || "";
    // A server that does not recognise the parameter answers page one again,
    // and hands back the same token with it. Following that asks five times
    // for one page and lists every voice five times — worse than the
    // truncation this loop replaced. The token has to move for us to.
    if (!next || next === token) break;
    token = next;
  }
  return { voices: [...seen], names: names, listable: true,
    forKey: await keyFingerprint(t.key), forBase: ttsCatalogBase(t) };
}

async function ttsVoices(asked) {
  // Same two races the test button had, and it got neither fix at the time:
  // the provider dropdown does not write on change, and cfg refreshes on a
  // different async path than the page's write — so "fetch voices" could ask
  // whatever storage still held instead of the provider on screen.
  const a = asked || {};
  const t = await resolveTts(undefined, a.provider);
  const p = t.provider;
  if (!p.listVoices) return { voices: [], listable: false };
  const targetLang = ttsAskedLang(a.targetLang) || await new Promise((resolve) => {
    chrome.storage.sync.get({ targetLang: "zh-CN" }, (got) => {
      resolve((got && got.targetLang) || "zh-CN");
    });
  });
  let res;
  if (p.kind === "google-tts") {
    const lang = PROVIDERS.tts.localeFor.google[targetLang || ""];
    if (!lang) {
      throw tag(new Error("chirp has no " + targetLang),
        { unsupportedTarget: true, code: "unsupportedTarget" });
    }
    try {
      res = await fetch(p.baseUrl + "/v1/voices?languageCode=" + encodeURIComponent(lang),
        { headers: { "X-Goog-Api-Key": t.key }, signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
    } catch (e) {
      throw fetchErrorToTag(e, "voices");
    }
    await ttsThrowForStatus(res);
    const data = await res.json().catch(() => null);
    const names = ((data && data.voices) || [])
      .map((v) => v && v.name).filter(Boolean);
    return { voices: names, listable: true,
      forKey: await keyFingerprint(t.key), forBase: ttsCatalogBase(t) };
  }
  if (p.kind === "openai-speech" && p.custom) {
    const base = (t.baseUrl || "").replace(/\/+$/, "");
    if (!base) return { voices: [], listable: false };
    try {
      res = await fetch(base + "/audio/voices",
        { headers: t.key ? { Authorization: "Bearer " + t.key } : {},
          signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
    } catch (e) {
      throw fetchErrorToTag(e, "voices");
    }
    // A server that never heard of this path says 404, and that is not a
    // failure worth a red line: it means "type the name", which is what this
    // provider has always meant. Everything else is a real refusal.
    if (res.status === 404) return { voices: [], listable: false };
    await ttsThrowForStatus(res);
    const data = await res.json().catch(() => null);
    // Kokoro answers {voices:["af_bella",…]}, AllTalk {voices:[{name}]},
    // some answer the bare array. Take whichever arrives; keep strings only.
    const rows = (data && (data.voices || data.data)) || (Array.isArray(data) ? data : []);
    const names = rows
      .map((v) => (typeof v === "string" ? v : (v && (v.name || v.id || v.voice_id))))
      .filter((v) => typeof v === "string" && v);
    return { voices: names, listable: true,
      forKey: await keyFingerprint(t.key), forBase: ttsCatalogBase(t) };
  }

  if (p.kind === "elevenlabs") {
    return await fetchElevenLabsVoices(t, 5);
  }
  // azure-speech
  try {
    res = await fetch("https://" + t.region + "." + t.hostSuffix +
      "/cognitiveservices/voices/list",
      { headers: { "Ocp-Apim-Subscription-Key": t.key },
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS) });
  } catch (e) {
    throw fetchErrorToTag(e, "voices");
  }
  await ttsThrowForStatus(res);
  const data = await res.json().catch(() => null);
  const want = PROVIDERS.tts.localeFor.azure[targetLang || ""] || "";
  const names = ((data && Array.isArray(data)) ? data : [])
    // Only neural voices, and only the language being read: the raw list is
    // several hundred long and most of it cannot say a word of it.
    .filter((v) => v && v.ShortName && /Neural/i.test(v.VoiceType || v.ShortName))
    .filter((v) => !want || String(v.Locale || "").toLowerCase() === want.toLowerCase())
    .map((v) => v.ShortName);
  return { voices: names, listable: true,
    forKey: await keyFingerprint(t.key), forBase: ttsCatalogBase(t) };
}

// Live target list, so a stale hard-coded table can never be the reason a user
// is told their language is unsupported.
async function deeplTargets(t) {
  try {
    // With no bound on it, a connection that opens and then goes quiet keeps
    // Save-and-test saying "Testing…" until the service worker is torn down —
    // the same shape as the two fetches next door, and the one this list was
    // missing. A language list is not worth more than fifteen seconds; the
    // caller treats null as "ask the hard-coded table instead".
    const res = await fetch(t.endpoint + "/languages?type=target", {
      headers: { Authorization: "DeepL-Auth-Key " + t.key },
      signal: AbortSignal.timeout(BYO_LIST_TIMEOUT_MS)
    });
    if (!res.ok) return null;
    const list = await res.json();
    if (!Array.isArray(list)) return null;
    return list.map((x) => String((x && x.language) || "").split("-")[0]);
  } catch (_e) {
    return null;
  }
}

// ---- install / update notifications --------------------------------------
// install  -> open the extension's own getting-started page once.
// update   -> feature bump (major/minor changed): open the release-notes page
//             once per version (user-disableable via the popup toggle);
//             patch bump: just a "NEW" badge on the icon (popup clears it).
// Dev reloads report previousVersion === current version and stay silent.
const SITE_URL = "https://gythiro.github.io/yt-dual-subs/";

function uiLang() {
  try {
    const ui = (chrome.i18n && chrome.i18n.getUILanguage()) || "";
    if (ui.toLowerCase().indexOf("zh") === 0) return "zh";
  } catch (_e) { /* ignore */ }
  return "en";
}

function isFeatureBump(prev, cur) {
  const p = String(prev || "").split(".");
  const c = String(cur || "").split(".");
  return (+c[0] || 0) !== (+p[0] || 0) || (+c[1] || 0) !== (+p[1] || 0);
}

function showUpdateBadge() {
  try {
    chrome.action.setBadgeText({ text: "NEW" });
    chrome.action.setBadgeBackgroundColor({ color: "#FF4D8D" });
  } catch (_e) { /* ignore */ }
}

// Map a browser language code onto one of the shipped target languages, or ""
// when it isn't offered. zh needs script handling; a few codes have legacy or
// sibling spellings; everything else matches on the base tag.
function mapAcceptToTarget(code) {
  const c = String(code || "").replace(/_/g, "-").toLowerCase();
  if (!c) return "";
  if (c.indexOf("zh") === 0) {
    return /hant|-tw|-hk|-mo/.test(c) ? "zh-TW" : "zh-CN";
  }
  const base = c.split("-")[0];
  const alias = { nb: "no", nn: "no", tl: "fil", he: "iw", in: "id" };
  const cand = alias[base] || base;
  return LANGS.get(cand) ? cand : "";
}

// First install only: guess the translation target from the browser's own
// preferred-content languages. The UI language is the wrong signal on its own —
// much of the measured user base reads Chinese on an English-UI browser, and
// their accept-languages list usually still carries zh. The guess is written
// once, only when sync holds no targetLang (a reinstall under the same account
// keeps whatever the user had), and the start page shows it with a one-click
// change. Existing users are never touched: the static default stays zh-CN.
// `force` is the reset: "back to how it was when first installed" has to
// include this guess, and the stored value is exactly what the reset just
// wrote. Without it a reader in Vietnamese pressed Reset and started getting
// Chinese subtitles — DEFAULTS carries zh-CN, and install-time derivation was
// the only thing that had ever overwritten it.
function deriveTargetLang(force, done) {
  const finished = (code) => { if (done) { try { done(code || ""); } catch (_e) { /* ignore */ } } };
  try {
    chrome.storage.sync.get("targetLang", (got) => {
      if (!force && got && typeof got.targetLang === "string" && got.targetLang) {
        finished(got.targetLang); return;
      }
      const uiLangCode = () => {
        try { return (chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || ""; }
        catch (_e) { return ""; }
      };
      const finish = (codes) => {
        let pick = "";
        for (const c of codes) { pick = mapAcceptToTarget(c); if (pick) break; }
        const chosen = pick || "en";
        try { chrome.storage.sync.set({ targetLang: chosen }, () => finished(chosen)); }
        catch (_e) { finished(chosen); }
      };
      try {
        chrome.i18n.getAcceptLanguages((accepts) => {
          finish([].concat(accepts || [], [uiLangCode()]));
        });
      } catch (_e) { finish([uiLangCode()]); }
    });
  } catch (_e) { finished(""); }
}

// ---------------------------------------------------------------------------
// review prompt eligibility (usage stays strictly local; no videoId persisted)
// ---------------------------------------------------------------------------
const REVIEW_MIN_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const REVIEW_MIN_VIDEOS = 15;
const REVIEW_COUNT_CAP = 20;
let lastReviewVid = "";

function isReviewPromptEligible(st, now) {
  if (!st || st.reviewPromptDismissed) return false;
  const firstSeenAt = Number(st.reviewFirstSeenAt) || 0;
  if (firstSeenAt <= 0) return false;
  const count = Number(st.reviewRenderCount) || 0;
  return (now - firstSeenAt) >= REVIEW_MIN_AGE_MS && count >= REVIEW_MIN_VIDEOS;
}

chrome.runtime.onInstalled.addListener((details) => {
  const cur = chrome.runtime.getManifest().version;
  if (details.reason === "install") {
    deriveTargetLang();
    // Let the drag grip show itself on the first few videos. Install only:
    // an upgrade must not pester people who already know how to drag.
    // The corner-menu arrow rides along — new installs have never seen it.
    try {
      chrome.storage.local.set({ handleHintsLeft: 3, menuHintsLeft: 3, reviewFirstSeenAt: Date.now() });
    } catch (_e) {}
    // The extension's own page, not the site: it works offline, it is already
    // in the user's language, and step 2 (the subtitle box can be dragged) is
    // the one thing new users demonstrably miss.
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL("options.html") + "#start" });
    } catch (_e) { /* ignore */ }
    return;
  }
  if (details.reason !== "update") return;
  // The corner menu is NEW: people updating have never seen the arrow either,
  // so its pulse seeds once here too — and only once. The key's very presence
  // (even a spent 0) marks the budget as already given, so later updates
  // never re-pester (the grip's install-only rule, kept for a feature that
  // this time is genuinely new to everyone).
  try {
    chrome.storage.local.get({ menuHintsLeft: null, reviewFirstSeenAt: 0 }, (got) => {
      const patch = {};
      if (!got || got.menuHintsLeft == null) patch.menuHintsLeft = 3;
      if (!got || !(Number(got.reviewFirstSeenAt) > 0)) patch.reviewFirstSeenAt = Date.now();
      if (Object.keys(patch).length) chrome.storage.local.set(patch);
    });
  } catch (_e) { /* ignore */ }
  const prev = details.previousVersion || "";
  if (!prev || prev === cur) return;
  chrome.storage.local.get({ updShownFor: "" }, (got) => {
    if (got.updShownFor === cur) return;           // already announced this version
    chrome.storage.local.set({ updShownFor: cur, updWhatsNew: cur });
    if (!isFeatureBump(prev, cur)) { showUpdateBadge(); return; }
    chrome.storage.sync.get({ updateNotes: true, uiLocale: "auto" }, (s) => {
      if (s && s.updateNotes) {
        // The popup and the settings page honour the interface-language
        // override for this same link; this was the one caller still asking
        // the browser, so a reader who had chosen Chinese on an English
        // Chrome was sent to the English notes.
        const loc = s.uiLocale && s.uiLocale !== "auto" ? String(s.uiLocale) : "";
        const lang = loc ? (loc.toLowerCase().indexOf("zh") === 0 ? "zh" : "en") : uiLang();
        try {
          chrome.tabs.create({
            url: SITE_URL + "updated.html?ver=" + cur + "&lang=" + lang + "&src=ext"
          });
          return;
        } catch (_e) { /* fall through to the badge */ }
      }
      showUpdateBadge();
    });
  });
});

// Keyboard shortcuts. The manifest suggests no keys at all, so nothing here
// fires until someone binds one on Chrome's own shortcuts page: no default
// keystroke of ours can collide with YouTube's, and a viewer who never opens
// that page sees no change whatsoever.
//
// Both commands write the SAME sync key the popup switch and the in-player
// menu write, and let storage.onChanged carry it the rest of the way. That is
// why there is no tab query here: the setting is global (it always was), so a
// press with no YouTube tab in front still leaves it where it was put, and
// every surface that shows it repaints itself.
const COMMAND_KEYS = {
  "toggle-subtitles": ["enabled", true],
  "toggle-read-aloud": ["ttsEnabled", false],
  // Hiding just the translation, keeping the original, is a thing a language
  // learner does over and over in one video — guess first, then check. The
  // setting has always existed; it lived four clicks deep in the line-style
  // panel, which is the wrong depth for something done that often. A command
  // with no suggested key costs nothing to everyone who never binds it, and
  // costs no room in the player menu, which is already at six items and opens
  // over the picture.
  "toggle-translation-line": ["showTranslation", true]
};

// A sentence at a time is not a setting: it moves the video in the tab in
// front, whose subtitle layer knows where its sentences start. So these do
// query the tab — and with no subtitle layer there, the press goes nowhere.
const NAV_COMMANDS = {
  "replay-sentence": "again",
  "previous-sentence": "prev",
  "next-sentence": "next"
};

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    const to = NAV_COMMANDS[command];
    if (to) {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab || tab.id == null) return;
        chrome.tabs.sendMessage(tab.id, { type: "sentenceNav", to }, () => {
          if (chrome.runtime.lastError) { /* no subtitle layer in that tab */ }
        });
      });
      return;
    }
    const pair = COMMAND_KEYS[command];
    if (!pair) return;                     // a name we do not own
    const [key, dflt] = pair;
    // Read before flipping: the worker is killed after thirty seconds idle, so
    // no in-memory copy of the switch can be trusted to still be there when a
    // key is pressed an hour later.
    chrome.storage.sync.get({ [key]: dflt }, (got) => {
      chrome.storage.sync.set({ [key]: !(got && got[key]) });
    });
  });
}

// The content script paints its strings through chrome.i18n, which answers in
// the BROWSER's language. Everything else honours the interface-language
// override (i18n-runtime.js fetches the chosen _locales table); the player
// side cannot fetch that file itself — a content script's fetch of an
// extension resource needs web_accessible_resources — so it asks here.
let uiTableCache = { loc: "", table: null };
async function uiTableFor() {
  const got = await new Promise((res) => chrome.storage.sync.get({ uiLocale: "auto" }, res));
  const loc = got && got.uiLocale;
  if (!loc || loc === "auto" || !/^[A-Za-z]{2,3}(_[A-Za-z]{2,4})?$/.test(String(loc))) return null;
  if (uiTableCache.loc === loc && uiTableCache.table) return uiTableCache.table;
  const r = await fetch(chrome.runtime.getURL("_locales/" + loc + "/messages.json"));
  if (!r.ok) return null;
  const table = await r.json();
  uiTableCache = { loc: String(loc), table };
  return table;
}

// A line whose translation failed says why where the translation would be, in
// the sentence the settings page uses for the same failure — named here as a
// message key, because only the worker knows which provider answered and where
// it lives: "cannot reach it" is a network problem for a public API and a
// stopped (or not yet allowing us) server for one on this machine. The free
// engine has no such sentence; the page words that one itself.
function failKey(err) {
  const code = err && err.code;
  if (!code || cfg.engine !== "byo") return "";
  const p = PROVIDERS.get(cfg.byoProvider);
  if (!p) return "";
  const typed = p.custom ? PROVIDERS.parseCustomBase(cfg.byoBaseUrl) : null;
  return PROVIDERS.errorKey(code, p, typed ? typed.origin : undefined);
}

// Find an open YouTube video tab via content-script status probes (works without
// the "tabs" permission) and trigger replay of the 5-step onboarding tour there.
async function replayTourOnAnyTab() {
  const tabs = await new Promise((res) => {
    try {
      chrome.tabs.query({}, (list) => {
        void chrome.runtime.lastError;
        res(Array.isArray(list) ? list : []);
      });
    } catch (_e) { res([]); }
  });
  const ordered = tabs.filter((t) => t && t.id != null)
    .sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
  if (!ordered.length) return { ok: false, reason: "noVideo" };

  const probe = (tab) => new Promise((res) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; res(v); } };
    setTimeout(() => fin(null), 500);
    try {
      chrome.tabs.sendMessage(tab.id, { type: "engineStatus" }, (r) => {
        void chrome.runtime.lastError;
        fin(r || null);
      });
    } catch (_e) { fin(null); }
  });

  const statuses = await Promise.all(ordered.map(probe));
  const idx = statuses.findIndex((r) => r && r.ok && r.video === true);
  if (idx < 0) return { ok: false, reason: "noVideo" };
  const target = ordered[idx];

  const opened = await new Promise((res) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; res(v); } };
    setTimeout(() => fin(null), 500);
    try {
      chrome.tabs.sendMessage(target.id, { type: "openTour" }, (r) => {
        void chrome.runtime.lastError;
        fin(r || null);
      });
    } catch (_e) { fin(null); }
  });
  if (!opened || !opened.ok) return { ok: false, reason: "noVideo" };

  try {
    chrome.tabs.update(target.id, { active: true }, () => { void chrome.runtime.lastError; });
  } catch (_e) { /* ignore */ }
  if (target.windowId != null && chrome.windows && chrome.windows.update) {
    try {
      chrome.windows.update(target.windowId, { focused: true }, () => { void chrome.runtime.lastError; });
    } catch (_e) { /* ignore */ }
  }
  return { ok: true, tabId: target.id };
}

// ---------------------------------------------------------------------------
// optional community AI subtitle pool (Cloudflare Workers + R2 k-anonymity)
// ---------------------------------------------------------------------------
const POOL_BUCKET_TTL_MS = 60 * 1000;
const POOL_BUCKET_MAX = 40;
const POOL_BUCKET_SESSION_KEY = "poolBucketCacheV1";
const POOL_BUCKET_SESSION_MAX = 24;
const POOL_HEALTH_TTL_MS = 10 * 60 * 1000;
const poolBucketCache = new Map();
let poolBucketHydrated = null;
let poolBucketHydrateDone = false;
let poolPowCache = { baseUrl: "", bits: 0, at: 0 };
let poolLastWriteAt = 0;
let poolDeviceIdPromise = null;
let poolStatsChain = Promise.resolve();
let poolContribChain = Promise.resolve();
let poolLastContribAt = 0;

function poolBucketHydrate() {
  if (poolBucketHydrated) return poolBucketHydrated;
  if (!sessionStore) {
    poolBucketHydrateDone = true;
    poolBucketHydrated = Promise.resolve();
    return poolBucketHydrated;
  }
  poolBucketHydrated = sessionStore.get({ [POOL_BUCKET_SESSION_KEY]: [] }).then((got) => {
    if (poolBucketHydrateDone) return;
    const raw = got && Array.isArray(got[POOL_BUCKET_SESSION_KEY]) ? got[POOL_BUCKET_SESSION_KEY] : [];
    const now = Date.now();
    for (const item of raw) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [key, val] = item;
      if (typeof key !== "string" || !val || typeof val !== "object") continue;
      const at = Number(val.at) || 0;
      if (!at || (now - at) > POOL_BUCKET_TTL_MS || !val.data || typeof val.data !== "object") continue;
      if (!poolBucketCache.has(key)) {
        poolBucketCache.set(key, { at, data: val.data });
      }
    }
    poolBucketHydrateDone = true;
  }).catch(() => {
    poolBucketHydrateDone = true;
  });
  return poolBucketHydrated;
}

function poolBucketPersist() {
  if (!sessionStore) return;
  try {
    const now = Date.now();
    const fresh = [];
    for (const [k, v] of poolBucketCache.entries()) {
      if (!v || (now - v.at) > POOL_BUCKET_TTL_MS) {
        poolBucketCache.delete(k);
        continue;
      }
      fresh.push([k, v]);
    }
    fresh.sort((a, b) => a[1].at - b[1].at);
    const keep = fresh.length > POOL_BUCKET_SESSION_MAX
      ? fresh.slice(fresh.length - POOL_BUCKET_SESSION_MAX)
      : fresh;
    sessionStore.set({ [POOL_BUCKET_SESSION_KEY]: keep }).catch(() => {});
  } catch (_e) { /* best-effort */ }
}

function clearPoolBucketCacheFor(baseUrl) {
  const prefix = String(baseUrl || "") + "|";
  for (const k of [...poolBucketCache.keys()]) {
    if (k.startsWith(prefix)) poolBucketCache.delete(k);
  }
  poolLastWriteAt = Date.now();
  if (!sessionStore) return;
  if (poolBucketHydrateDone) {
    poolBucketPersist();
  } else {
    poolBucketHydrate().then(() => {
      for (const k of [...poolBucketCache.keys()]) {
        if (k.startsWith(prefix)) poolBucketCache.delete(k);
      }
      poolBucketPersist();
    }).catch(() => {});
  }
}

function isExtensionSender(sender) {
  return !!(sender && sender.id === chrome.runtime.id);
}

function isYouTubeExtensionSender(sender) {
  if (!isExtensionSender(sender)) return false;
  const u = (sender.tab && sender.tab.url) || sender.url || "";
  return /^https:\/\/www\.youtube\.com\//.test(String(u));
}

async function getPoolPowBits(ep) {
  const fallback = (POOL && POOL.DEFAULT_POW_BITS) || 15;
  if (poolPowCache.baseUrl === ep.baseUrl && poolPowCache.bits >= 10 &&
      (Date.now() - poolPowCache.at) < POOL_HEALTH_TTL_MS) {
    return poolPowCache.bits;
  }
  try {
    const res = await fetch(ep.baseUrl + "/v1/health", { signal: AbortSignal.timeout(4000) });
    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      const b = Number(data && data.powBits);
      if (Number.isInteger(b) && b >= 10 && b <= 22) {
        poolPowCache = { baseUrl: ep.baseUrl, bits: b, at: Date.now() };
        return b;
      }
    }
  } catch (_e) { /* fall back to default */ }
  return fallback;
}

function resolvePoolBase() {
  if (!POOL) return null;
  return POOL.parsePoolEndpoint(cfg.poolEndpoint || POOL.DEFAULT_POOL_ENDPOINT);
}

function getPoolDeviceId() {
  if (poolDeviceIdPromise) return poolDeviceIdPromise;
  poolDeviceIdPromise = new Promise((resolve) => {
    try {
      chrome.storage.local.get({ poolDeviceId: "" }, (got) => {
        const existing = got && typeof got.poolDeviceId === "string" ? got.poolDeviceId : "";
        if (existing.length >= 16) { resolve(existing); return; }
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const created = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        chrome.storage.local.set({ poolDeviceId: created }, () => resolve(created));
      });
    } catch (_e) {
      poolDeviceIdPromise = null;
      resolve("");
    }
  });
  return poolDeviceIdPromise;
}

const POOL_SHARED_VID_CAP = 500;

function bumpPoolStats(sharedAdd, savedAdd, videoHash) {
  if (!sharedAdd && !savedAdd) return Promise.resolve();
  poolStatsChain = poolStatsChain.then(async () => {
    try {
      const devId = await getPoolDeviceId();
      const devKey = (devId && devId.length >= 8) ? devId.slice(0, 8).toLowerCase() : "00000000";
      const [syncGot, localGot] = await Promise.all([
        new Promise((res) => {
          try { chrome.storage.sync.get({ poolStatsByDev: {} }, (g) => res(g || {})); }
          catch (_e) { res({}); }
        }),
        new Promise((res) => {
          try {
            chrome.storage.local.get(
              { poolStats: { sharedLines: 0, savedLines: 0, sharedVideos: 0 }, poolSharedVidHashes: [] },
              (g) => res(g || {})
            );
          } catch (_e) { res({}); }
        })
      ]);
      const rawSeen = (localGot && Array.isArray(localGot.poolSharedVidHashes)) ? localGot.poolSharedVidHashes : [];
      const seenVids = rawSeen.filter((h) => typeof h === "string" && /^[0-9a-f]{16}$/.test(h));
      let seenChanged = seenVids.length !== rawSeen.length;
      let videosAdd = 0;
      const vhKey = (sharedAdd > 0 && typeof videoHash === "string" && /^[0-9a-f]{16,64}$/i.test(videoHash))
        ? videoHash.slice(0, 16).toLowerCase()
        : "";
      if (vhKey) {
        const idx = seenVids.indexOf(vhKey);
        if (idx === -1) {
          videosAdd = 1;
          seenVids.push(vhKey);
          if (seenVids.length > POOL_SHARED_VID_CAP) {
            seenVids.splice(0, seenVids.length - POOL_SHARED_VID_CAP);
          }
          seenChanged = true;
        } else if (idx !== seenVids.length - 1) {
          seenVids.splice(idx, 1);
          seenVids.push(vhKey);
          seenChanged = true;
        }
      }
      let curMap = (syncGot && syncGot.poolStatsByDev && typeof syncGot.poolStatsByDev === "object")
        ? Object.assign({}, syncGot.poolStatsByDev) : {};
      const leg = (localGot && localGot.poolStats && typeof localGot.poolStats === "object")
        ? localGot.poolStats : { sharedLines: 0, savedLines: 0, sharedVideos: 0 };
      if (POOL) {
        if (!Object.keys(POOL.sanitizePoolStatsMap(curMap)).length &&
            ((Number(leg.sharedLines) || 0) > 0 || (Number(leg.savedLines) || 0) > 0 || (Number(leg.sharedVideos) || 0) > 0)) {
          curMap[devKey] = {
            s: Math.max(0, Math.floor(Number(leg.sharedLines) || 0)),
            v: Math.max(0, Math.floor(Number(leg.savedLines) || 0)),
            w: Math.max(0, Math.floor(Number(leg.sharedVideos) || 0)),
            t: Math.floor(Date.now() / 1000)
          };
        }
        const merged = POOL.mergePoolStats(curMap, devKey, sharedAdd, savedAdd, Math.floor(Date.now() / 1000), videosAdd);
        const localUpdate = { poolStats: merged.totals };
        if (seenChanged) localUpdate.poolSharedVidHashes = seenVids;
        await Promise.all([
          new Promise((r) => { try { chrome.storage.sync.set({ poolStatsByDev: merged.map }, r); } catch (_e) { r(); } }),
          new Promise((r) => { try { chrome.storage.local.set(localUpdate, r); } catch (_e) { r(); } })
        ]);
        return;
      }
      const next = {
        sharedLines: (Number(leg.sharedLines) || 0) + (Number(sharedAdd) || 0),
        savedLines: (Number(leg.savedLines) || 0) + (Number(savedAdd) || 0),
        sharedVideos: (Number(leg.sharedVideos) || 0) + videosAdd
      };
      const localUpdate = { poolStats: next };
      if (seenChanged) localUpdate.poolSharedVidHashes = seenVids;
      await new Promise((r) => { try { chrome.storage.local.set(localUpdate, r); } catch (_e) { r(); } });
    } catch (_e) { /* best-effort */ }
  });
  return poolStatsChain;
}

function poolBucketCacheGet(key) {
  const hit = poolBucketCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > POOL_BUCKET_TTL_MS) {
    poolBucketCache.delete(key);
    return null;
  }
  poolBucketCache.delete(key);
  poolBucketCache.set(key, hit);
  return hit.data;
}

function poolBucketCacheSet(key, data) {
  poolBucketCache.set(key, { at: Date.now(), data });
  if (poolBucketCache.size > POOL_BUCKET_MAX) {
    const oldest = poolBucketCache.keys().next().value;
    poolBucketCache.delete(oldest);
  }
  poolBucketPersist();
}

async function poolLookup(msg) {
  if (!cfg.poolRead || !POOL) return { ok: false };
  const ep = resolvePoolBase();
  if (!ep) return { ok: false };
  const trackKind = msg.trackKind === "asr" ? "asr" : (msg.trackKind === "manual" ? "manual" : "");
  const targetLang = String(msg.targetLang || "");
  const srcLang = String(msg.srcLang || "");
  const trackFp = String(msg.trackFp || "");
  if (!msg.videoId || !trackKind || !targetLang || !trackFp) return { ok: false };

  const vp = await POOL.videoHashAndPrefix(msg.videoId);
  if (!vp) return { ok: false };
  const packKey = await POOL.computePackKey(vp.videoHash, srcLang, trackKind, trackFp, targetLang);
  const cKey = ep.baseUrl + "|" + targetLang + "|" + trackKind + "|" + vp.prefix;
  await poolBucketHydrate();
  let bucket = poolBucketCacheGet(cKey);
  if (!bucket) {
    try {
      const url = ep.baseUrl + "/v1/bucket/" + encodeURIComponent(targetLang) + "/" + trackKind + "/" + vp.prefix + ".json";
      const res = await fetch(url, {
        cache: (Date.now() - poolLastWriteAt < 65000) ? "no-store" : "default",
        signal: AbortSignal.timeout(6000)
      });
      if (!res || !res.ok) return { ok: false };
      bucket = await res.json();
      poolBucketCacheSet(cKey, bucket);
    } catch (_e) {
      return { ok: false };
    }
  }
  const entry = bucket && bucket.entries && bucket.entries[packKey];
  const variants = entry && Array.isArray(entry.variants) ? entry.variants : [];
  if (!variants.length) return { ok: false, packKey };
  return { ok: true, packKey, variants };
}

async function hasLocalPoolShareAck() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ poolShareLocalAck: null, poolStats: { sharedLines: 0 } }, (got) => {
        got = got || {};
        if (got.poolShareLocalAck === true) return resolve(true);
        if (got.poolShareLocalAck === false) return resolve(false);
        const shared = Number((got.poolStats && got.poolStats.sharedLines) || 0);
        if (shared > 0) {
          try { chrome.storage.local.set({ poolShareLocalAck: true }); } catch (_e) { /* ignore */ }
          return resolve(true);
        }
        resolve(false);
      });
    } catch (_e) { resolve(false); }
  });
}

async function poolContrib(msg) {
  if (!cfg.poolShare || !POOL) return { ok: false };
  const acked = await hasLocalPoolShareAck();
  if (!acked) return { ok: false, reason: "no_local_ack" };
  const ep = resolvePoolBase();
  if (!ep) return { ok: false };
  // Lock translation metadata to the request snapshot captured when the line
  // was actually translated (never re-read live cfg after model switches).
  const snapEngine = (msg && typeof msg.engine === "string" && msg.engine) ? msg.engine : cfg.engine;
  const snapProvider = (msg && typeof msg.provider === "string" && msg.provider)
    ? msg.provider.toLowerCase() : String(cfg.byoProvider || "").toLowerCase();
  const snapHasCustomPrompt = (msg && "hasCustomPrompt" in msg)
    ? !!msg.hasCustomPrompt
    : !!(cfg.byoPromptOverride || String(cfg.byoPromptExtra || "").trim());
  const vmMeta = msg.videoMeta || {};
  const srcLang = String(msg.srcLang || vmMeta.srcLang || "").trim().toLowerCase();
  const trackFp = String(msg.trackFp || "").toLowerCase();
  const eligible = POOL.isPublicEligibleVideo({
    metaComplete: vmMeta.metaComplete === true,
    playableOk: vmMeta.playableOk === true,
    isPrivate: vmMeta.isPrivate,
    isUnlisted: vmMeta.isUnlisted,
    isLive: vmMeta.isLive,
    isUpcoming: vmMeta.isUpcoming,
    isMembersOnly: vmMeta.isMembersOnly,
    isPaid: vmMeta.isPaid,
    isAgeRestricted: vmMeta.isAgeRestricted,
    isScrapeFallback: !!vmMeta.isScrapeFallback,
    srcLang,
    trackKind: msg.trackKind,
    engine: snapEngine,
    provider: snapProvider,
    hasCustomPrompt: snapHasCustomPrompt
  });
  if (!eligible || !/^[0-9a-f]{24}$/.test(trackFp)) return { ok: false, reason: "ineligible" };

  const prov = PROVIDERS.get(snapProvider);
  if (!prov) return { ok: false, reason: "ineligible" };
  const snapModel = (msg && typeof msg.model === "string"
    ? msg.model
    : (cfg.byoModel || prov.defaultModel || "")).trim();
  if (!snapModel || !/^[\x21-\x7e]{1,128}$/.test(snapModel)) return { ok: false };

  const cues = POOL.sanitizeContribCues(msg.items, String(msg.targetLang || ""));
  if (!cues.length) return { ok: false, reason: "empty" };
  const vp = await POOL.videoHashAndPrefix(msg.videoId);
  if (!vp) return { ok: false };
  const packKey = await POOL.computePackKey(vp.videoHash, srcLang, msg.trackKind, trackFp, String(msg.targetLang || ""));
  const deviceId = await getPoolDeviceId();
  if (!deviceId) return { ok: false };
  const deviceHash = await POOL.sha256Hex(deviceId);
  const cuesDig = await POOL.cuesDigest(cues);
  const powBits = await getPoolPowBits(ep);
  const runOnce = async (attempt) => {
    const gap = 10500 - (Date.now() - poolLastContribAt);
    if (poolLastContribAt > 0 && gap > 0) {
      await new Promise((r) => setTimeout(r, gap));
    }
    // Re-check opt-in after waiting in the 10.5s chain so disabling sharing
    // immediately stops queued uploads.
    if (!cfg.poolShare) return { ok: false, reason: "disabled" };
    const powNonce = await POOL.solvePow(deviceHash, POOL.contribPowKey(packKey, cuesDig), powBits);
    if (!powNonce) return { ok: false };
    try {
      const res = await fetch(ep.baseUrl + "/v1/contrib", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoHash: vp.videoHash,
          srcLang,
          trackFp,
          packKey,
          targetLang: String(msg.targetLang || ""),
          trackKind: msg.trackKind,
          provider: snapProvider,
          model: snapModel,
          deviceId,
          powNonce,
          totalCues: Math.max(1, Number(msg.totalCues) || cues.length),
          cues
        }),
        signal: AbortSignal.timeout(10000)
      });
      const data = await res.json().catch(() => null);
      if (!res || !res.ok) {
        const errCode = (data && data.error) || "";
        if (attempt === 0 && (res.status === 429 && (errCode === "daily_limit_or_cooldown" || errCode === "ip_rate_limited") ||
            res.status === 409 && errCode === "conflict_retry")) {
          await new Promise((r) => setTimeout(r, res.status === 429 ? 10500 : 2500));
          return runOnce(1);
        }
        return { ok: false, error: errCode || ("http_" + (res ? res.status : 0)) };
      }
      poolLastContribAt = Date.now();
      if (data && data.ok && !data.skipped) {
        clearPoolBucketCacheFor(ep.baseUrl);
        const added = typeof data.added === "number" ? data.added : (data.merged === 0 ? 0 : cues.length);
        if (added > 0) bumpPoolStats(added, 0, vp.videoHash);
        return { ok: true, status: data.status || "community", count: added };
      }
      return { ok: false };
    } catch (_e) {
      return { ok: false };
    }
  };
  const task = poolContribChain.then(() => runOnce(0));
  poolContribChain = task.then(() => undefined, () => undefined);
  return task;
}

async function poolReport(msg) {
  const ep = resolvePoolBase();
  if (!ep || !POOL || !msg.packKey || !msg.variantId) return { ok: false };
  const deviceId = await getPoolDeviceId();
  if (!deviceId) return { ok: false };
  const deviceHash = await POOL.sha256Hex(deviceId);
  const powBits = await getPoolPowBits(ep);
  const powNonce = await POOL.solvePow(deviceHash, POOL.reportPowKey(msg.packKey, msg.variantId), powBits);
  if (!powNonce) return { ok: false };
  try {
    const res = await fetch(ep.baseUrl + "/v1/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packKey: String(msg.packKey),
        variantId: String(msg.variantId),
        deviceId,
        powNonce,
        reason: String(msg.reason || "quality").slice(0, 64)
      }),
      signal: AbortSignal.timeout(6000)
    });
    const data = await res.json().catch(() => null);
    if (!res || !res.ok) {
      return { ok: false, error: (data && data.error) || ("http_" + (res ? res.status : 0)) };
    }
    clearPoolBucketCacheFor(ep.baseUrl);
    return { ok: true, deduped: !!(data && data.deduped) };
  } catch (_e) {
    return { ok: false, error: "network" };
  }
}

async function poolUpvote(msg) {
  const ep = resolvePoolBase();
  if (!ep || !POOL || !msg.packKey || !msg.variantId) return { ok: false };
  const deviceId = await getPoolDeviceId();
  if (!deviceId) return { ok: false };
  const deviceHash = await POOL.sha256Hex(deviceId);
  const powBits = await getPoolPowBits(ep);
  const powNonce = await POOL.solvePow(deviceHash, POOL.upvotePowKey(msg.packKey, msg.variantId), powBits);
  if (!powNonce) return { ok: false };
  try {
    const res = await fetch(ep.baseUrl + "/v1/upvote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packKey: String(msg.packKey),
        variantId: String(msg.variantId),
        deviceId,
        powNonce
      }),
      signal: AbortSignal.timeout(6000)
    });
    const data = await res.json().catch(() => null);
    if (!res || !res.ok) {
      return { ok: false, error: (data && data.error) || ("http_" + (res ? res.status : 0)) };
    }
    clearPoolBucketCacheFor(ep.baseUrl);
    return { ok: true, deduped: !!(data && data.deduped), votesUp: Number((data && data.votesUp) || 0) };
  } catch (_e) {
    return { ok: false, error: "network" };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "uiTable") {
    uiTableFor().then((t) => sendResponse(t || null)).catch(() => sendResponse(null));
    return true;                                            // async reply
  }
  if (msg && msg.type === "guessTargetLang") {
    // The popup's reset, asking for the install-time guess again. One
    // implementation of "which language does this reader want", not two.
    deriveTargetLang(true, (code) => sendResponse({ ok: !!code, targetLang: code }));
    return true;                                            // async reply
  }
  if (msg && msg.type === "fontBytes") {
    // A font the reader imported on the settings page, wanted by the subtitle
    // layer. The copy lives in this extension's IndexedDB, which a content
    // script cannot open — so the bytes make one hop, as text. Only ids of
    // our own minting are looked up; anything else is answered with nothing.
    const F = self.YTDS_FONTS;
    const id = msg.id;
    // `why` tells the two refusals apart — a test cannot otherwise see whether
    // the id check exists, since a worker without the store says no to
    // everything.
    if (!F || !F.isImport(id)) { sendResponse({ ok: false, why: "notImport" }); return false; }
    // Only this extension's own pages and content scripts are answered.
    if (sender && sender.id && sender.id !== chrome.runtime.id) { sendResponse({ ok: false, why: "sender" }); return false; }
    F.importGet(id).then((rec) => {
      if (rec && rec.bytes) sendResponse({ ok: true, b64: F.b64(new Uint8Array(rec.bytes)), name: rec.name || "" });
      else sendResponse({ ok: false, why: "missing" });
    }).catch(() => sendResponse({ ok: false, why: "store" }));
    return true;                                            // async reply
  }
  if (msg && msg.type === "openOptions") {
    const safeHash = (typeof msg.hash === "string" &&
      /^#(?:setup|pool|start|langs|fonts|readaloud|general|about)$/.test(msg.hash))
      ? msg.hash : "";
    try {
      if (safeHash && chrome.tabs && typeof chrome.tabs.create === "function" &&
          chrome.runtime && typeof chrome.runtime.getURL === "function") {
        chrome.tabs.create({ url: chrome.runtime.getURL("options.html") + safeHash });
      } else {
        chrome.runtime.openOptionsPage();
      }
    } catch (_e) { /* ignore */ }
    sendResponse({ ok: true });
    return false;
  }
  if (msg && msg.type === "promoteJob") {
    const owner = sender && sender.tab ? sender.tab.id : undefined;
    const jobId = typeof msg.jobId === "string" ? msg.jobId : "";
    const promoted = promoteJob(byoLane, jobId, owner) || promoteJob(gtxLane, jobId, owner);
    sendResponse({ ok: true, promoted });
    return false;
  }
  if (msg && msg.type === "poolEnableShareFromPage") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    cfgReady.then(async () => {
      const ep = resolvePoolBase();
      if (!ep) { sendResponse({ ok: true, enabled: false, needPerm: true }); return; }
      let granted = false;
      try {
        granted = !!(chrome.permissions && await chrome.permissions.contains({ origins: [ep.origin + "/*"] }));
      } catch (_e) { granted = false; }
      if (!granted) {
        sendResponse({ ok: true, enabled: false, needPerm: true });
        return;
      }
      cfg.poolRead = true;
      cfg.poolShare = true;
      await new Promise((r) => {
        try { chrome.storage.sync.set({ poolRead: true, poolShare: true }, r); } catch (_e) { r(); }
      });
      await new Promise((r) => {
        try { chrome.storage.local.set({ poolShareLocalAck: true }, r); } catch (_e) { r(); }
      });
      sendResponse({ ok: true, enabled: true });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "replayTour") {
    replayTourOnAnyTab()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, reason: "noVideo" }));
    return true;
  }
  // The tlang rate-limit gate: content.js reports what inject saw, and asks
  // on every new video whether to even try. Every handler waits for hydration
  // first — a worker is killed after thirty seconds idle and the gate outlasts
  // that, so "cold worker, first message is about the gate" is the ordinary
  // case. The first cut answered from the unhydrated zeros: doubling restarted
  // from the base on every worker rebirth, and a clear against apparent zeros
  // was silently swallowed and then overwritten by hydration. Each chain
  // carries a catch: an answer of ok:false beats a channel that never closes.
  if (msg && msg.type === "tlangLimited") {
    cfgReady.then(() => hydrated).then(() => {
      sendResponse({ ok: true, gateUntil: tlangLimited() });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "tlangCleared") {
    cfgReady.then(() => hydrated).then(() => {
      tlangCleared();
      sendResponse({ ok: true });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  // The own-key lane's gate, asked the same way and for the same reason: the
  // download waits it out with a countdown instead of firing thirty chunks at
  // a door the worker already knows is shut. tlangGate above answers for
  // YouTube's whole-track lane; this one answers for the reader's own key.
  if (msg && msg.type === "byoGate") {
    cfgReady.then(() => hydrated).then(() => {
      const gated = Date.now() < byoLane.gateUntil;
      sendResponse({ ok: true, gated, gateUntil: byoLane.gateUntil });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "tlangGate") {
    cfgReady.then(() => hydrated).then(() => {
      const gated = Date.now() < tlangGate.gateUntil;
      // An expired gate answered about is a gate that can be put down: in auto
      // mode the steering itself keeps aligned tracks from ever arriving, so
      // the "success clears it" path is unreachable there and the backoff
      // would only ever grow across the whole browser session. Expiry is the
      // honest reset point — the next refusal starts again from the base,
      // which also restores the probing cadence instead of freezing it at the
      // cap. (A refusal DURING the window still doubles, as before.)
      if (!gated) tlangCleared();
      sendResponse({ ok: true, gated, gateUntil: tlangGate.gateUntil });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "videoLeft") {
    dropPlaybackJobs(gtxLane, "left the video");
    dropPlaybackJobs(byoLane, "left the video");
    // Read-aloud is playback too, and on a run of shorts a queue of lines for
    // a video nobody is watching is exactly the traffic that earns the next
    // rate limit — which the NEXT short then waits out in silence.
    dropPlaybackJobs(ttsLane, "left the video");
    sendResponse({ ok: true });
    return false;
  }
  if (msg && msg.type === "translate") {
    // What this line cost rides back with it, answered or not (see shareMeter).
    const usageTo = {};
    translate(msg.text, msg.targetLang, msg.urgent,
      sender && sender.tab ? sender.tab.id : undefined, usageTo,
      typeof msg.jobId === "string" ? msg.jobId : "")
      .then((translated) => sendResponse({ ok: true, translated, usage: spent(usageTo) }))
      .catch((err) => sendResponse({
        ok: false,
        error: String(err),
        code: (err && err.code) || "",
        netfail: !!(err && err.netfail),
        shed: !!(err && err.shed),
        stale: !!(err && err.stale),
        authFailed: !!(err && err.authFailed),
        noPerm: !!(err && err.noPerm),
        noKey: !!(err && err.noKey),
        whyKey: failKey(err),
        usage: spent(usageTo)
      }));
    return true; // keep the message channel open for the async response
  }
  if (msg && msg.type === "translateAligned") {
    const usageTo = {};
    translateAligned(msg.texts, msg.targetLang, msg.urgent,
      sender && sender.tab ? sender.tab.id : undefined, usageTo,
      typeof msg.jobId === "string" ? msg.jobId : "")
      .then((r) => sendResponse(Object.assign({ ok: true }, r, { usage: spent(usageTo) })))
      .catch((err) => sendResponse({
        ok: false,
        error: String(err),
        code: (err && err.code) || "",
        netfail: !!(err && err.netfail),
        shed: !!(err && err.shed),
        stale: !!(err && err.stale),
        whyKey: failKey(err),
        usage: spent(usageTo)
      }));
    return true;
  }
  if (msg && msg.type === "exportTranslate") {
    const usageTo = {};
    translateExport(msg.groups || [], msg.targetLang, usageTo)
      .then((values) => sendResponse({ ok: true, values, usage: spent(usageTo) }))
      .catch((err) => sendResponse({
        ok: false,
        error: String(err),
        code: (err && err.code) || "",
        netfail: !!(err && err.netfail),
        stale: !!(err && err.stale),
        authFailed: !!(err && err.authFailed),
        noPerm: !!(err && err.noPerm),
        noKey: !!(err && err.noKey),
        usage: spent(usageTo)
      }));
    return true;
  }
  if (msg && msg.type === "sumInfo") {
    cfgReady.then(async () => {
      let name = "", nameKey = "", configured = false, kind = "";
      try {
        const t = await resolveByo({ needModel: false });
        configured = true;
        kind = PROVIDERS.isQwenMtModel(t.provider, t.endpoint, t.model) ? "mt" : t.provider.kind;
        name = t.provider.short || t.provider.name || t.provider.id;
        // The worker has no locale table; the content script does. Send the
        // key so the confirm sentence can say "Browser", not 「浏览器」.
        nameKey = t.provider.shortKey || "";
      } catch (_e) { /* unconfigured: the empty state says so */ }
      sendResponse({ ok: true, configured: configured, kind: kind, name: name,
        nameKey: nameKey });
    }).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "sumMap") {
    const usageTo = {};
    sumJobChecked(sumMapMessages(String(msg.text || ""), msg.targetLang), msg.targetLang, "sum map", usageTo)
      .then((v) => sendResponse({ ok: true, notes: v, usage: spent(usageTo) }))
      .catch((err) => sendResponse({ ok: false,
        code: (err && err.code) || "failed", error: String(err), usage: spent(usageTo) }));
    return true;
  }
  if (msg && msg.type === "sumReduce") {
    const usageTo = {};
    sumJobChecked(sumReduceMessages((msg.notes || []).map(String), msg.targetLang), msg.targetLang, "sum reduce", usageTo)
      .then((v) => sendResponse({ ok: true, summary: v, usage: spent(usageTo) }))
      .catch((err) => sendResponse({ ok: false,
        code: (err && err.code) || "failed", error: String(err), usage: spent(usageTo) }));
    return true;
  }
  if (msg && msg.type === "sumOnce") {
    const usageTo = {};
    sumJobChecked(sumOnceMessages(String(msg.text || ""), msg.targetLang), msg.targetLang, "sum once", usageTo)
      .then((v) => sendResponse({ ok: true, summary: v, usage: spent(usageTo) }))
      .catch((err) => sendResponse({ ok: false,
        code: (err && err.code) || "failed", error: String(err), usage: spent(usageTo) }));
    return true;
  }
  if (msg && msg.type === "ttsModels") {
    cfgRefresh()
      .then(() => ttsModels(msg.provider))
      .then((r) => sendResponse(Object.assign({ ok: true }, r)))
      .catch((e) => sendResponse({ ok: false, code: (e && e.code) || "failed" }));
    return true;
  }
  if (msg && msg.type === "ttsVoices") {
    cfgReady
      .then(() => ttsVoices({ provider: msg.provider, targetLang: msg.targetLang }))
      // `names` rides along or the picker shows ids. ElevenLabs identifies a
      // voice by an opaque token and sends the human name separately, which
      // ttsVoices collects for exactly this reason — and this line used to
      // drop it on the floor, turning that provider's menu into a column of
      // tokens. It went unnoticed because that provider had never been called
      // for real.
      .then((r) => sendResponse({ ok: true, voices: r.voices,
        names: r.names || null, listable: r.listable,
        forKey: r.forKey || "", forBase: r.forBase || "" }))
      .catch((err) => sendResponse({
        ok: false,
        code: (err && err.code) || "failed",
        error: String(err)
      }));
    return true;
  }
  if (msg && msg.type === "byoModels") {
    cfgReady
      .then(cfgRefresh)
      .then(() => byoModels(msg.provider, { force: !!msg.force }))
      .then((r) => sendResponse({ ok: true, models: r.models,
        uncertain: r.uncertain || [],
        rateLimited: !!r.rateLimited,
        catalogStale: !!r.catalogStale,
        catalogGeneratedAt: r.catalogGeneratedAt || "",
        forKey: r.forKey || "", forBase: r.forBase || "" }))
      .catch((err) => sendResponse({
        ok: false,
        code: (err && err.code) || "failed",
        error: String(err)
      }));
    return true;
  }
  // What the settings page needs to look up a catalogue it stored earlier:
  // which endpoint and which key are in force right now, the key given only as
  // the same one-way fingerprint the list was tagged with. Deliberately not a
  // way to read a key — the fingerprint cannot be turned back into one, and
  // the settings page has never held key values.
  if (msg && msg.type === "catalogTag") {
    cfgReady
      .then(async () => {
        const kind = msg.kind === "tts" ? "tts" : "byo";
        if (kind === "tts") {
          const t = await resolveTts(undefined, msg.provider);
          return { base: ttsCatalogBase(t), key: t.key };
        }
        const t = await resolveByo({ needModel: false, provider: msg.provider });
        return { base: t.endpoint || "", key: t.key };
      })
      .then(async (r) => sendResponse({ ok: true, forBase: r.base,
        forKey: await keyFingerprint(r.key) }))
      // A provider with no key yet has no catalogue either; that is not an
      // error worth a message, it just means nothing will be restored.
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "byoTest") {
    cfgReady
      .then(cfgRefresh)
      .then(() => byoTest(msg.targetLang || "zh-CN"))
      .then((r) => sendResponse({ ok: true, sample: r.sample }))
      .catch((err) => sendResponse({
        ok: false,
        code: (err && err.code) || "failed",
        status: (err && err.httpStatus) || 0,
        error: String(err),
        detail: (err && err.detail) || ""
      }));
    return true;
  }
  if (msg && msg.type === "ttsTest") {
    cfgReady
      .then(cfgRefresh)
      .then(() => ttsTest(msg.voice, { provider: msg.provider, targetLang: msg.targetLang }))
      .then((r) => sendResponse({ ok: true, bytes: r.bytes, ms: r.ms, voice: r.voice,
        b64: r.b64, mime: r.mime, local: r.local, lang: r.lang,
        voices: r.voices, names: r.names, forKey: r.forKey, forBase: r.forBase }))
      .catch((err) => sendResponse({
        ok: false,
        code: (err && err.code) || "failed",
        error: String(err),
        // What the provider actually said. The translate test and the voice
        // list both carry this; the synthesis test dropped it, so the settings
        // page could only show the generic "try another voice" over a refusal
        // whose own words ("voice not found", "API not enabled") were the fix.
        detail: (err && err.detail) || ""
      }));
    return true;
  }
  if (msg && msg.type === "poolLookup") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    cfgReady
      .then(() => poolLookup(msg))
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "poolContrib") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    cfgReady
      .then(() => poolContrib(msg))
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "poolReport") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    cfgReady
      .then(() => poolReport(msg))
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "poolUpvote") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    cfgReady
      .then(() => poolUpvote(msg))
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.type === "poolNoteSaved") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    bumpPoolStats(0, Math.max(0, Math.min(200, Number(msg.count) || 0)));
    sendResponse({ ok: true });
    return true;
  }
  if (msg && msg.type === "bumpReviewUse") {
    if (!isYouTubeExtensionSender(sender)) { sendResponse({ ok: false }); return false; }
    const vid = String(msg.videoId || "").slice(0, 32);
    if (!vid || vid === lastReviewVid) {
      sendResponse({ ok: true, counted: false });
      return false;
    }
    lastReviewVid = vid;
    try {
      chrome.storage.local.get({ reviewFirstSeenAt: 0, reviewRenderCount: 0 }, (got) => {
        const curSeen = got && Number(got.reviewFirstSeenAt) > 0 ? Number(got.reviewFirstSeenAt) : Date.now();
        const nextCount = Math.min(REVIEW_COUNT_CAP, (got ? (Number(got.reviewRenderCount) || 0) : 0) + 1);
        try {
          chrome.storage.local.set({ reviewFirstSeenAt: curSeen, reviewRenderCount: nextCount }, () => {
            sendResponse({ ok: true, counted: true });
          });
        } catch (_e) {
          sendResponse({ ok: true, counted: false });
        }
      });
    } catch (_e) {
      sendResponse({ ok: false });
    }
    return true;
  }
  if (msg && msg.type === "ttsSpeak") {
    cfgReady
      .then(() => ttsSpeak(msg.text, msg.targetLang, msg.urgent))
      .then((r) => sendResponse({ ok: true, b64: r.b64, mime: r.mime, cached: r.cached,
        local: r.local, voice: r.voice, lang: r.lang }))
      .catch((err) => sendResponse({
        ok: false,
        // A shed is not a failure of this request, it is the lane still
        // waiting out a rate limit — which is what "limited" already says,
        // and what the extension is in fact doing. Reporting it as the
        // generic failure would blame the provider for the pacing we chose.
        code: (err && err.shed) ? "limited" : ((err && err.code) || "failed"),
        shed: !!(err && err.shed),
        error: String(err)
      }));
    return true;
  }
});
