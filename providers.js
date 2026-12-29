// providers.js — BYO-key translation providers (shared by the service worker,
// the popup and the options page). Loaded via importScripts() in background.js
// and plain <script> tags elsewhere, so it must stay dependency-free and assign
// onto the global.
//
// "kind" picks the adapter:
//   "llm"   -> OpenAI-compatible /chat/completions (or api: "vertex" for Vertex AI
//              Express Mode native :generateContent) (numbered-line batch protocol)
//   "deepl" -> DeepL v2 REST (natively batched, free/pro endpoint from the key)
//
// origin is what we ask for at runtime (chrome.permissions.request); it MUST be
// declared in manifest.optional_host_permissions or the request is rejected.
//
// extraHeaders / extraBody are per-provider request additions. extraBody exists
// for one reason: several Chinese endpoints default their "flash" models into
// chain-of-thought mode, which triples latency and can return an empty content
// field. DashScope takes enable_thinking:false to turn it off — measured on
// deepseek-v4-flash: 7.2s -> 1.8s for the same six-line batch, identical output
// (2026-07-25). Never send it to a provider that has not been checked:
// OpenAI rejects unknown body params outright.
//
// models[] is a SHORT curated list for the dropdown, and only for providers we
// have actually run. Everything else ships empty on purpose: the options page
// fills the list from the user's own key via GET /models, which cannot go stale
// the way a hard-coded default does (gemini-2.0-flash was already answering 429
// on free keys by the time we tested it).
//
// tint/initials drive the placeholder monogram tile in the options list until a
// real brand mark is added in provider-icons.js.

(function (root) {
  "use strict";

  const PROVIDERS = [
    {
      id: "deepseek", name: "DeepSeek", short: "DeepSeek", kind: "llm",
      baseUrl: "https://api.deepseek.com/v1",
      origin: "https://api.deepseek.com",
      // No hardcoded default model: models evolve quickly, so users pick from
      // the live list fetched with their key (or type a model ID directly).
      defaultModel: "",
      models: [],
      keyUrl: "https://platform.deepseek.com/api_keys",
      pricingUrl: "https://api-docs.deepseek.com/quick_start/pricing",
      tint: "#4D6BFE", initials: "DS"
    },
    {
      id: "openai", name: "OpenAI", short: "OpenAI", kind: "llm",
      baseUrl: "https://api.openai.com/v1",
      origin: "https://api.openai.com",
      // Deliberately blank: the GPT line moves fast and a stale default reads as
      // a broken extension. The options page pulls the live list instead.
      defaultModel: "",
      models: [],
      keyUrl: "https://platform.openai.com/api-keys",
      pricingUrl: "https://openai.com/api/pricing/",
      tint: "#10A37F", initials: "AI"
    },
    {
      id: "gemini", name: "Google Gemini", short: "Gemini", kind: "llm",
      // Gemini speaks OpenAI's shape on this sub-path only.
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      origin: "https://generativelanguage.googleapis.com",
      // Deliberately blank: users pick from the live model list fetched with
      // their key so retired or quota-exhausted versions are never preselected.
      defaultModel: "",
      models: [],
      keyUrl: "https://aistudio.google.com/apikey",
      pricingUrl: "https://ai.google.dev/gemini-api/docs/pricing",
      tint: "#4285F4", initials: "G"
    },
    {
      id: "claude", name: "Anthropic Claude", short: "Claude", kind: "llm",
      baseUrl: "https://api.anthropic.com/v1",
      origin: "https://api.anthropic.com",
      defaultModel: "",
      models: [],
      keyUrl: "https://platform.claude.com/settings/keys",
      pricingUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
      // Anthropic blocks browser-originated calls unless this opt-in is present.
      // UNVERIFIED — not yet tried against a live key.
      extraHeaders: { "anthropic-dangerous-direct-browser-access": "true" },
      // Anthropic's OpenAI compatibility layer covers /chat/completions; its
      // /v1/models endpoint uses native x-api-key and anthropic-version headers.
      modelsKeyHeader: "x-api-key",
      modelsHeaders: { "anthropic-version": "2023-06-01" },
      tint: "#D97757", initials: "C"
    },
    {
      id: "grok", name: "xAI Grok", short: "Grok", kind: "llm",
      baseUrl: "https://api.x.ai/v1",
      origin: "https://api.x.ai",
      defaultModel: "",
      models: [],
      keyUrl: "https://console.x.ai/",
      pricingUrl: "https://docs.x.ai/developers/pricing",
      tint: "#5A5A5A", initials: "X"
    },
    {
      id: "kimi", name: "Kimi (Moonshot)", short: "Kimi", kind: "llm",
      sites: [
        { host: "api.moonshot.cn", nameKey: "byoSiteCn", baseUrl: "https://api.moonshot.cn/v1",
          origin: "https://api.moonshot.cn",
          keyUrl: "https://platform.kimi.com/console/api-keys",
          pricingUrl: "https://platform.kimi.com/docs/pricing/chat" },
        { host: "api.moonshot.ai", nameKey: "byoSiteGlobal", baseUrl: "https://api.moonshot.ai/v1",
          origin: "https://api.moonshot.ai",
          keyUrl: "https://platform.kimi.ai/console/api-keys",
          pricingUrl: "https://platform.kimi.ai/docs/pricing/chat" }
      ],
      altOrigins: ["https://api.moonshot.ai"],
      baseUrl: "https://api.moonshot.cn/v1",
      origin: "https://api.moonshot.cn",
      defaultModel: "",
      models: [],
      keyUrl: "https://platform.kimi.com/console/api-keys",
      pricingUrl: "https://platform.kimi.com/docs/pricing/chat",
      tint: "#1F2937", initials: "K"
    },
    {
      id: "glm", name: "智谱 GLM", nameKey: "provGlm", short: "GLM", kind: "llm",
      sites: [
        { host: "open.bigmodel.cn", nameKey: "byoSiteCn", baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          origin: "https://open.bigmodel.cn",
          keyUrl: "https://bigmodel.cn/usercenter/apikeys",
          pricingUrl: "https://bigmodel.cn/pricing" },
        { host: "api.z.ai", nameKey: "byoSiteGlobal", baseUrl: "https://api.z.ai/api/paas/v4",
          origin: "https://api.z.ai",
          keyUrl: "https://z.ai/manage-apikey/apikey-list",
          pricingUrl: "https://docs.z.ai/guides/overview/pricing" }
      ],
      altOrigins: ["https://api.z.ai"],
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      origin: "https://open.bigmodel.cn",
      defaultModel: "",
      models: [],
      keyUrl: "https://bigmodel.cn/usercenter/apikeys",
      pricingUrl: "https://bigmodel.cn/pricing",
      tint: "#3859FF", initials: "智"
    },
    {
      id: "qwen", name: "Alibaba 百炼 (Qwen / DeepSeek)", nameKey: "provQwen",
      sites: [
        { host: "dashscope.aliyuncs.com", nameKey: "byoSiteCn",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          origin: "https://dashscope.aliyuncs.com",
          keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
          pricingUrl: "https://help.aliyun.com/zh/model-studio/model-pricing" },
        { host: "dashscope-intl.aliyuncs.com", nameKey: "byoSiteGlobal",
          baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
          origin: "https://dashscope-intl.aliyuncs.com",
          keyUrl: "https://modelstudio.console.alibabacloud.com/?tab=model#/api-key",
          pricingUrl: "https://www.alibabacloud.com/help/en/model-studio/model-pricing" }
      ],
      altOrigins: ["https://dashscope-intl.aliyuncs.com"],
      short: "百炼", shortKey: "provQwenShort", kind: "llm",
      // The generic host serves workspace-scoped ("sk-ws-…") Bailian keys too,
      // verified — so users never need the custom-endpoint path for it.
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      origin: "https://dashscope.aliyuncs.com",
      defaultModel: "",
      models: [],
      keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
      pricingUrl: "https://help.aliyun.com/zh/model-studio/model-pricing",
      tint: "#FF6A00", initials: "百"
    },
    {
      id: "doubao", name: "豆包 (火山方舟)", nameKey: "provDoubao",
      short: "豆包", shortKey: "provDoubaoShort", kind: "llm",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      origin: "https://ark.cn-beijing.volces.com",
      // Ark takes an endpoint id (ep-...) rather than a public model name.
      // The field said "model name" and offered to fetch a list, and neither is
      // what this provider wants — so the box says what to paste instead. A
      // literal, not a phrase: an endpoint id looks the same in every language.
      defaultModel: "",
      modelPlaceholder: "ep-20260101120000-abcde",
      // …and the line under the box has to agree with it. That line is shared
      // by every provider with no list to fetch, and it ends "or just type the
      // name" — so the box showed an endpoint id while the sentence beneath
      // asked for a name, and a reader who trusts sentences over placeholders
      // typed a public model name that this provider does not answer to.
      modelIsEndpointId: true,
      noModelList: true,
      models: [],
      keyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apikey",
      pricingUrl: "https://www.volcengine.com/docs/82379/1544106",
      tint: "#1664FF", initials: "豆"
    },
    {
      id: "siliconflow", name: "SiliconFlow 硅基流动", nameKey: "provSiliconflow", short: "SiliconFlow", kind: "llm",
      // SiliconFlow runs two independent platforms — a China site billed in RMB
      // and a global one — with separate registrations. A key from one is not
      // accepted by the other, which is how an overseas reader's perfectly
      // good key came back refused: the address was hard-coded to the China
      // site. Same story for the three below.
      sites: [
        { host: "api.siliconflow.cn", nameKey: "byoSiteCn", baseUrl: "https://api.siliconflow.cn/v1",
          origin: "https://api.siliconflow.cn",
          keyUrl: "https://cloud.siliconflow.cn/account/ak",
          pricingUrl: "https://siliconflow.cn/pricing" },
        { host: "api.siliconflow.com", nameKey: "byoSiteGlobal", baseUrl: "https://api.siliconflow.com/v1",
          origin: "https://api.siliconflow.com",
          keyUrl: "https://cloud.siliconflow.com/account/ak",
          pricingUrl: "https://www.siliconflow.com/pricing" }
      ],
      altOrigins: ["https://api.siliconflow.com"],
      baseUrl: "https://api.siliconflow.cn/v1",
      origin: "https://api.siliconflow.cn",
      defaultModel: "",
      models: [],
      modelsPath: "/models?sub_type=chat",
      keyUrl: "https://cloud.siliconflow.cn/account/ak",
      pricingUrl: "https://siliconflow.cn/pricing",
      tint: "#6E56CF", initials: "SF"
    },
    {
      id: "openrouter", name: "OpenRouter", short: "OpenRouter", kind: "llm",
      baseUrl: "https://openrouter.ai/api/v1",
      origin: "https://openrouter.ai",
      defaultModel: "",
      models: [],
      keyUrl: "https://openrouter.ai/keys",
      pricingUrl: "https://openrouter.ai/pricing",
      tint: "#6467F2", initials: "OR"
    },
    {
      id: "tokenhub", name: "腾讯 TokenHub", nameKey: "provTokenhub",
      short: "TokenHub", kind: "llm",
      baseUrl: "https://tokenhub.tencentmaas.com/v1",
      origin: "https://tokenhub.tencentmaas.com",
      defaultModel: "",
      models: [],
      keyUrl: "https://console.cloud.tencent.com/tokenhub",
      pricingUrl: "https://cloud.tencent.com/product/tokenhub",
      tint: "#0052D9", initials: "TH"
    },
    {
      id: "vertex", name: "Google Vertex AI", short: "Vertex AI",
      kind: "llm", api: "vertex", vertexModelProbe: true,
      baseUrl: "https://aiplatform.googleapis.com/v1",
      origin: "https://aiplatform.googleapis.com",
      defaultModel: "",
      models: [],
      // Used only as offline fallback probe candidates when remote catalogs are
      // unreachable; never preselected or rendered as hardcoded UI defaults.
      probeSeeds: ["gemini-3-flash-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite"],
      keyHint: "AQ.…",
      keyUrl: "https://console.cloud.google.com/apis/credentials",
      pricingUrl: "https://cloud.google.com/vertex-ai/generative-ai/pricing",
      modelsDocUrl: "https://cloud.google.com/vertex-ai/generative-ai/docs/models",
      tint: "#1A73E8", initials: "VA"
    },
    {
      id: "deepl", name: "DeepL", short: "DeepL", kind: "deepl",
      // Endpoint is picked from the key itself (":fx" suffix = Free tier), so
      // both origins ship in the whitelist and baseUrl is informational.
      baseUrl: "https://api-free.deepl.com",
      origin: "https://api-free.deepl.com",
      altOrigins: ["https://api.deepl.com"],
      defaultModel: "",
      models: [],
      keyUrl: "https://www.deepl.com/pro-api",
      pricingUrl: "https://www.deepl.com/pro",
      tint: "#0F2B46", initials: "DL"
    },
    {
      // The local-model path with the address already filled in. It is the
      // custom endpoint's most common destination by far (issue #4), and
      // asking someone to type http://localhost:11434/v1 is asking them to
      // know the port, the /v1, and that Ollama speaks OpenAI's dialect.
      //
      // Fixed address on purpose: byoBaseUrl is one key for the whole
      // extension, so a second editable endpoint would fight the custom one
      // for it. Ollama on another port is what Custom is still there for —
      // the guide says so.
      id: "ollama", name: "Ollama（本机）", nameKey: "provOllama", short: "Ollama", kind: "llm",
      // The guide has one local-model walkthrough, and it is Ollama's: the
      // address, the OLLAMA_ORIGINS line everybody trips over, which models
      // are worth running. A second section under its own name would be the
      // same page written twice.
      guideAnchor: "local",
      baseUrl: "http://localhost:11434/v1",
      origin: "http://localhost:11434",
      // Nothing to authenticate with: Ollama ignores auth, and an empty key
      // here means "send no Authorization header", not "not set up yet".
      noKey: true,
      localServer: true,
      defaultModel: "",
      models: [],
      keyUrl: "",
      pricingUrl: "",
      tint: "#1F2937", initials: "OL"
    },
    {
      id: "custom", name: "Custom (OpenAI-compatible)", nameKey: "byoCustom",
      kind: "llm",
      custom: true,
      short: "Custom", shortKey: "byoCustom",
      baseUrl: "",
      origin: "",
      defaultModel: "",
      models: [],
      keyUrl: "",
      pricingUrl: "",
      // Slate, not the plain grey it shared with Grok — the two sat in the
      // list as the same colourless tile.
      tint: "#5C6B7A", initials: "…"
    }
  ];

  const BY_ID = Object.create(null);
  for (const p of PROVIDERS) BY_ID[p.id] = p;

  function get(id) { return BY_ID[id] || null; }

  // Every origin we may ever ask for, for the manifest whitelist and its checks.
  function allOrigins() {
    const out = [];
    for (const p of PROVIDERS) {
      if (p.origin) out.push(p.origin);
      if (p.altOrigins) out.push(...p.altOrigins);
    }
    return out;
  }

  // Everything we would request for one provider, as match patterns. DeepL gets
  // both hosts at once: the free/pro split follows the key, and prompting again
  // after a plan change would read as a bug.
  // Which of a provider's platforms this reader is on. Unknown or unset means
  // the first, which is what everyone had before there was a choice — so an
  // existing setup keeps working without being asked anything.
  function siteFor(provider, host) {
    const list = provider && provider.sites;
    if (!list || !list.length) return null;
    return list.find((x) => x.host === host) || list[0];
  }

  // Ask for the host actually about to be used, not both of a provider's two.
  // Chrome's prompt names the domain, and naming one the reader has not chosen
  // is asking for access to somewhere we will never go.
  function originsFor(provider, customOrigin, siteHost) {
    if (!provider) return [];
    if (provider.custom) return customOrigin ? [customOrigin + "/*"] : [];
    const site = siteFor(provider, siteHost);
    if (site) return [site.origin + "/*"];
    return [provider.origin + "/*"].concat((provider.altOrigins || []).map((o) => o + "/*"));
  }

  // https only — with one carved-out exception — no credentials in the URL,
  // no trailing slash. Returns { baseUrl, origin } or null — the single gate
  // for user-supplied endpoints.
  //
  // The exception: plain http is allowed for the loopback hosts (localhost /
  // 127.0.0.1 / [::1]) and nothing else. The https rule exists to keep API
  // keys off cleartext networks; loopback traffic never reaches a network, so
  // the rule has nothing to protect there — and refusing it is what kept
  // local model servers (Ollama on 11434, LM Studio on 1234) unusable
  // (issue #4). "localhost." with a trailing dot and lookalike subdomains
  // (localhost.evil.com) resolve elsewhere and stay refused.
  //
  // Accepts EITHER a base URL or a full endpoint. Provider docs hand out the
  // full ".../v1/chat/completions" form as often as the base, and pasting that
  // into a base-URL field would otherwise produce
  // ".../chat/completions/chat/completions" and a 404 the user cannot explain.
  function isLoopbackHost(hostname) {
    const h = String(hostname || "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  }
  function parseCustomBase(input) {
    const raw = String(input || "").trim();
    if (!raw) return null;
    let u;
    try { u = new URL(raw); } catch (_e) { return null; }
    if (u.protocol !== "https:" &&
        !(u.protocol === "http:" && isLoopbackHost(u.hostname))) return null;
    if (u.username || u.password) return null;
    const path = u.pathname
      .replace(/\/+$/, "")
      .replace(/\/chat\/completions$/, "")
      .replace(/\/audio\/speech$/, "")
      .replace(/\/completions$/, "");
    return { baseUrl: u.origin + path, origin: u.origin };
  }

  // Endpoint for a resolved config. DeepL Free keys end in ":fx".
  // Qwen-MT text translation models require a single user message and
  // translation_options instead of system prompts or chat batch numbering.
  const QWEN_MT_RE = /^qwen-mt-(?:plus|turbo|flash|lite)(?:$|[-.])/i;
  function isQwenMtModel(provider, endpoint, modelId) {
    const id = String(modelId || "").trim();
    if (!id || !QWEN_MT_RE.test(id)) return false;
    const pid = provider && provider.id;
    if (pid === "qwen") return true;
    if (pid === "custom" && /(?:^|\/\/|\.)aliyuncs\.com(?:[:/]|$)/i.test(String(endpoint || ""))) {
      return true;
    }
    return false;
  }

  function endpointFor(provider, cfg) {
    if (!provider) return "";
    if (provider.kind === "deepl") {
      const free = /:fx$/.test(String((cfg && cfg.key) || ""));
      return (free ? "https://api-free.deepl.com" : "https://api.deepl.com") + "/v2";
    }
    const base = (cfg && cfg.baseUrl) || provider.baseUrl || "";
    return base.replace(/\/+$/, "");
  }

  // Model ids worth offering for subtitle translation. Gemini returns them
  // prefixed with "models/", and every provider mixes in things that cannot
  // translate a line of text (embeddings, TTS, image, rerank) or that would be
  // far too slow (reasoning/thinking variants — see the reasoning error code).
  const MODEL_REJECT =
    /embed|rerank|tts|audio|speech|image|vision|ocr|video|guard|moderation|whisper|search|live|realtime|codex|thinking|reasoner|-r1\b|[-/]asr\b|[-/]vl\b|[-/]omni\b|captioner|(?:^|[-/])(?:hi|hy-?)3d\b|[-/]3d\b|\bmusic\b|dubbing|voice-(?:clone|design)|simulmt|previs|panorama|world2-scene|gpt-3\.5-turbo-instruct|(?:^|[-/])(?:davinci|babbage)(?:$|[-.])|(?:^|[-/])(?:o\d+|gpt-5(?:\.\d+)?)-pro\b|computer-use|robotics|(?:^|[-/])aqa(?:$|[-.])|dall-e|(?:^|[-/])sora(?:$|[-.\d])|(?:^|[-/])wanx|(?:^|[-/])wan2(?:\.\d+)?(?:$|[-_])|(?:^|[-/])flux(?:$|[-.])|(?:^|[-/])kolors(?:$|[-.])|stable-diffusion|(?:^|[-/])cogview|(?:^|[-/])veo(?:$|[-.\d])|(?:^|[-/])lyria(?:$|[-.\d])|nano-banana|(?:^|[-/])imagine(?:$|[-.\d])|cosyvoice|sambert|paraformer|sensevoice|transcribe|glm-4-voice|(?:^|[-/])bge-|(?:^|[-/])q[wv]q(?:$|[-.])|glm-4v|(?:^|[-/])(?:charglm|emohaa|farui)(?:$|[-.])|qwen-doc|qwen-mt-uni|translation|translategemma|hunyuan-mt/i;

  // Narrower name guard used alongside modality metadata for Vertex AI catalogs:
  // keeps multimodal-input text models (which may carry "vision" in metadata or
  // ids) while rejecting dedicated media/embedding/speech publishers.
  const VERTEX_AUX_REJECT =
    /embed|rerank|tts|audio|speech|image|imagen|veo|lyria|ocr|video|guard|moderation|whisper|live|realtime|chirp|medlm|translation|codex|gemma|(?:^|[-/])(?:hi|hy-?)3d\b/i;

  function normalizeVertexModelId(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    s = s.replace(/^publishers\/google\/models\//i, "");
    s = s.replace(/^models\//i, "");
    s = s.replace(/^google\//i, "");
    s = s.replace(/:(?:free|nitro|thinking|exacto|floor|extended|beta)$/i, "");
    if (!/^[a-z0-9][a-z0-9._-]{1,127}$/i.test(s)) return "";
    return s;
  }

  // True when input accepts text and output is strictly text-only (no image,
  // audio, or video output). Null when metadata is absent so callers can keep
  // unknown entries as probe candidates rather than silently dropping them.
  function isTextOnlyModalities(inputMods, outputMods) {
    const ins = Array.isArray(inputMods)
      ? inputMods.map((x) => String(x || "").toLowerCase()).filter(Boolean) : [];
    const outs = Array.isArray(outputMods)
      ? outputMods.map((x) => String(x || "").toLowerCase()).filter(Boolean) : [];
    if (!ins.length && !outs.length) return null;
    if (ins.length && !ins.includes("text")) return false;
    if (!outs.length) return null;
    if (!outs.includes("text")) return false;
    return outs.every((m) => m === "text");
  }

  function isVertexCandidateId(raw) {
    const id = normalizeVertexModelId(raw);
    if (!id) return false;
    return !VERTEX_AUX_REJECT.test(id);
  }

  function extractVertexCandidatesFromCatalog(doc) {
    const out = [];
    const seen = new Set();
    const rows = (doc && Array.isArray(doc.models)) ? doc.models : [];
    for (const item of rows) {
      const rawId = typeof item === "string" ? item : (item && item.id);
      const id = normalizeVertexModelId(rawId);
      if (!id || VERTEX_AUX_REJECT.test(id) || seen.has(id)) continue;
      seen.add(id);
      const th = (item && typeof item === "object" &&
        (item.thinking === "level" || item.thinking === "budget" || item.thinking === "none"))
        ? item.thinking : "";
      out.push({ id, thinking: th });
    }
    const generatedAt = (doc && typeof doc.generatedAt === "string") ? doc.generatedAt : "";
    return { models: out, generatedAt };
  }

  function extractVertexCandidatesFromOpenRouter(doc) {
    const out = [];
    const seen = new Set();
    const rows = (doc && Array.isArray(doc.data)) ? doc.data : [];
    for (const m of rows) {
      if (!m || typeof m.id !== "string" || !m.id.startsWith("google/")) continue;
      const id = normalizeVertexModelId(m.id);
      if (!id || VERTEX_AUX_REJECT.test(id) || seen.has(id)) continue;
      const arch = m.architecture || {};
      let ins = arch.input_modalities;
      let outs = arch.output_modalities;
      if ((!Array.isArray(ins) || !Array.isArray(outs)) && typeof arch.modality === "string") {
        const arrow = arch.modality.toLowerCase().indexOf("->");
        if (arrow >= 0) {
          ins = arch.modality.slice(0, arrow).split("+").map((x) => x.trim()).filter(Boolean);
          outs = arch.modality.slice(arrow + 2).split("+").map((x) => x.trim()).filter(Boolean);
        }
      }
      if (isTextOnlyModalities(ins, outs) === false) continue;
      seen.add(id);
      const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
      const hasReason = params.includes("reasoning") || params.includes("include_reasoning");
      const thinking = /^gemini-[34]/i.test(id) ? "level"
        : /^gemini-(?:1\.|2\.0|2\.5-flash-lite)/i.test(id) ? "none"
        : /^gemini-2\.5-(flash|pro)/i.test(id) ? "budget"
        : (hasReason ? "level" : "");
      const createdRaw = Number(m.created) || 0;
      const created = createdRaw > 1e12 ? Math.floor(createdRaw / 1000) : createdRaw;
      out.push({ id, thinking, created });
    }
    return out;
  }

  function parseModelCreated(v) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      return v > 1e12 ? Math.floor(v / 1000) : v;
    }
    if (typeof v === "string" && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.floor(n / 1000) : n;
      const ts = Date.parse(v);
      if (Number.isFinite(ts) && ts > 0) return Math.floor(ts / 1000);
    }
    return 0;
  }

  function usableModels(items) {
    const seen = new Set();
    const out = [];
    let hasCreated = false;
    let idx = 0;
    for (const raw of items || []) {
      const rawId = typeof raw === "string" ? raw : (raw && raw.id);
      const id = String(rawId || "").replace(/^models\//, "");
      if (!id || MODEL_REJECT.test(id) || seen.has(id)) continue;
      if (raw && typeof raw === "object" && raw.architecture && typeof raw.architecture === "object") {
        const arch = raw.architecture;
        let ins = arch.input_modalities;
        let outs = arch.output_modalities;
        if ((!Array.isArray(ins) || !Array.isArray(outs)) && typeof arch.modality === "string") {
          const arrow = arch.modality.toLowerCase().indexOf("->");
          if (arrow >= 0) {
            ins = arch.modality.slice(0, arrow).split("+").map((x) => x.trim()).filter(Boolean);
            outs = arch.modality.slice(arrow + 2).split("+").map((x) => x.trim()).filter(Boolean);
          }
        }
        if (isTextOnlyModalities(ins, outs) === false) continue;
      }
      seen.add(id);
      const rawTs = (raw && typeof raw === "object")
        ? (raw.created != null ? raw.created : raw.created_at)
        : 0;
      const created = parseModelCreated(rawTs);
      if (created > 0) hasCreated = true;
      out.push({ id, created, idx: idx++ });
    }
    if (hasCreated) {
      out.sort((a, b) => {
        const ca = a.created > 0 ? 1 : 0;
        const cb = b.created > 0 ? 1 : 0;
        if (ca !== cb) return cb - ca;
        if (ca && b.created !== a.created) return b.created - a.created;
        return a.idx - b.idx;
      });
    }
    return out.map((x) => x.id);
  }

  // Error code (from background.js) -> i18n key. Lives here so the popup and
  // the options page cannot drift apart on what a code means.
  // A voice id is not a name. "zh-CN-XiaoxiaoMultilingualNeural" tells a user
  // nothing they can act on, and a dropdown of thirteen of them is a wall.
  // Azure bakes the two facts that matter into the id — who the voice is, and
  // which language it grew up speaking, which is the accent it carries into
  // every other one — so the label is parsed rather than kept in a table that
  // would drift from the list above. Providers whose ids are already words
  // (alloy, Kore) are left alone.
  // A provider locale ("zh-CN", "en-US") onto one of our fifty target-language
  // codes, so the label can borrow the language's own name from languages.js
  // instead of keeping a second list of them here.
  const VOICE_LOCALE_LANG = {
    "zh-CN": "zh-CN", "zh-TW": "zh-TW", "en-US": "en", "en-GB": "en",
    "en-AU": "en", "ja-JP": "ja", "ko-KR": "ko", "de-DE": "de", "fr-FR": "fr",
    "fr-CA": "fr", "es-ES": "es", "es-MX": "es", "it-IT": "it",
    "pt-BR": "pt", "pt-PT": "pt", "ru-RU": "ru", "nl-NL": "nl", "pl-PL": "pl",
    "tr-TR": "tr", "sv-SE": "sv", "th-TH": "th", "vi-VN": "vi", "id-ID": "id",
    "ar-SA": "ar", "hi-IN": "hi", "uk-UA": "uk"
  };

  // Chirp 3 HD ships the same thirty names across every locale it supports, and
  // the gender belongs to the voice, not to the locale. Checked against
  // Google's own voices.list for cmn-CN and en-US (2026-08-22): thirty names in
  // both, zero disagreements — so one table answers for all fifty target
  // languages. Google publishes this; nothing here is invented. It is the one
  // understandable thing about a menu of star names, and the cheapest possible
  // equivalent of what Azure's ids already carry.
  const CHIRP3_GENDER = {
    Achernar: "f", Achird: "m", Algenib: "m", Algieba: "m", Alnilam: "m",
    Aoede: "f", Autonoe: "f", Callirrhoe: "f", Charon: "m", Despina: "f",
    Enceladus: "m", Erinome: "f", Fenrir: "m", Gacrux: "f", Iapetus: "m",
    Kore: "f", Laomedeia: "f", Leda: "f", Orus: "m", Puck: "m",
    Pulcherrima: "f", Rasalgethi: "m", Sadachbia: "m", Sadaltager: "m",
    Schedar: "m", Sulafat: "f", Umbriel: "m", Vindemiatrix: "f",
    Zephyr: "f", Zubenelgenubi: "m"
  };

  // Which engine generation a fetched Google id belongs to. The id carries it,
  // so the menu can group by it instead of listing four families as one wall.
  // The provider is optional and only matters for the one case where the id
  // carries no tier but the voice still belongs to one: a Google family short
  // name ("Achernar") IS a Chirp 3 HD voice — the worker builds the full id
  // from it. Without this the collapsed names from mergeFetched land in the
  // untiered bucket and Google's best tier is the one group with no heading.
  function ttsVoiceTier(voiceId, p) {
    const m = /^[a-z]{2,3}-[A-Z]{2}-(Chirp3-HD|Neural2|Wavenet|Standard|Studio|Polyglot)-/
      .exec(String(voiceId || ""));
    if (m) return m[1];
    if (p && p.kind === "google-tts" && (p.voices || []).indexOf(voiceId) >= 0) return "Chirp3-HD";
    return "";
  }

  // A fetched id and a built-in short name are often the SAME voice under two
  // spellings: Google answers "cmn-CN-Chirp3-HD-Achernar" for the "Achernar"
  // already in the family list, and an exact-string merge kept both. Measured
  // against the live list on 2026-08-22: of the 38 voices cmn-CN returns, 30
  // were that, so the button's real yield is eight and the menu it produced was
  // 44% echo. Keeping the SHORT name is the deliberate half of this: the short
  // one follows the reader across all fifty languages, the full one is pinned
  // to the language it was fetched for.
  //
  // What the first version got wrong: it DROPPED the echo, and the language
  // catalogue then showed only what was left. Those thirty were not noise —
  // they are Chirp 3 HD, the best tier Google sells and the one the default
  // (Kore) lives in, and the fetch answering with them is positive proof they
  // work in this language. So pressing "fetch" made the thirty best voices,
  // and the default among them, vanish from the menu until you pressed the way
  // back.
  // So: the echo is COLLAPSED onto the short name, not dropped. Same one-entry-
  // per-voice result, same short spelling that follows the reader — but the
  // voice stays on the menu. Confirmed names come first: they are the better
  // tier, and the family default is among them.
  function ttsMergeFetched(p, fetched) {
    const family = (p && p.voices) || [];
    const seen = new Set();
    const confirmed = [];
    const fresh = [];
    for (const id of fetched || []) {
      if (!id) continue;
      const echoOf = family.find((b) => id === b || id.slice(-(b.length + 1)) === "-" + b);
      const keep = echoOf || id;
      if (seen.has(keep)) continue;
      seen.add(keep);
      (echoOf ? confirmed : fresh).push(keep);
    }
    return confirmed.concat(fresh);
  }

  // Turn an id into something a person can choose between. Three shapes reach
  // here and each carries a different useful fact:
  //   Azure       — who the voice is, and the accent its home locale gives it
  //   Chirp 3     — a star name, which says nothing, plus a published gender
  //   Google full — the engine generation, which is the real difference between
  //                 cmn-CN-Wavenet-A and cmn-CN-Standard-A
  // Anything else is returned untouched rather than mangled into a guess.
  // The nine ElevenLabs ids this extension ships are that service's own
  // long-standing defaults, and every one of them has a name people know it
  // by. Without this the menu is nine twenty-character tokens, which read as
  // "the voices are all garbled" — exactly what an opaque id looks like when
  // the row beside it says Achernar.
  const ELEVEN_NAMES = {
    "21m00Tcm4TlvDq8ikWAM": ["Rachel", "f"],
    "AZnzlk1XvdvUeBnXmlld": ["Domi", "f"],
    "EXAVITQu4vr4xnSDxMaL": ["Bella", "f"],
    "ErXwobaYiN019PkySvjV": ["Antoni", "m"],
    "MF3mGyEYCl7XYWbV9V6O": ["Elli", "f"],
    "TxGEqnHWrfWFTfGW9XjX": ["Josh", "m"],
    "VR6AewLTigWG4xSOukaG": ["Arnold", "m"],
    "pNInz6obpgDQGcFmaJgB": ["Adam", "m"],
    "yoZ06aMxZJJ28mfd3POQ": ["Sam", "m"]
  };

  function ttsVoiceLabel(voiceId, langNativeName, genderWord) {
    const id = String(voiceId || "");
    const el = ELEVEN_NAMES[id];
    if (el) {
      const g = genderWord ? genderWord(el[1]) : "";
      return g ? el[0] + " · " + g : el[0];
    }
    // Azure numbers its revisions inside the name — Xiaoxiao2, JennyV2 — so the
    // name part has to admit digits here exactly as the shape check does, or a
    // voice that is accepted for speaking is still shown as a raw id.
    // Match the whole middle rather than trying to spell Azure's taxonomy in
    // one pattern: it stacks decorations (Multilingual, Turbo, Dialects) and
    // then numbers the revision after them — JennyMultilingualV2Neural. A
    // pattern that guesses the order drops the names it does not predict back
    // to a raw id, which is the failure this is here to prevent.
    const az = /^([a-z]{2,3})-([A-Z]{2})-(.+)Neural$/.exec(id);
    if (az) {
      const person = az[3].replace(/(?:Multilingual|Turbo|Dialects)(?:V\d+)?$/, "") || az[3];
      const code = VOICE_LOCALE_LANG[az[1] + "-" + az[2]];
      const home = code && langNativeName ? langNativeName(code) : "";
      return home ? person + " · " + home : person;
    }
    const tier = ttsVoiceTier(id);
    if (tier) {
      const rest = id.slice(id.indexOf(tier) + tier.length + 1);
      // A Chirp 3 full id is the same voice as the short name we already ship;
      // label it the same way so the two spellings never read as two voices.
      if (tier === "Chirp3-HD") return ttsVoiceLabel(rest, langNativeName, genderWord);
      return tier + " · " + rest;
    }
    const g = CHIRP3_GENDER[id];
    if (g) {
      const word = genderWord ? genderWord(g) : "";
      return word ? id + " · " + word : id;
    }
    return id;
  }

  // The machine's own voices, narrowed to the language being read. Chrome
  // fills this table asynchronously and the first synchronous call is empty,
  // so every caller also has to repaint on "voiceschanged" — this decides only
  // WHICH of the arrived voices belong to the language. Both surfaces read it
  // from here rather than each keeping its own copy: the popup and the
  // settings page disagreeing about what is on offer is how the picker starts
  // naming a voice that is not the one speaking. Falling back to the whole set
  // when nothing matches beats an empty menu — some systems tag a voice with
  // the base language only.
  // Apple ships two packs of machine voices with every Mac — Eloquence (the
  // eight names below, each cloned per language) and the Effects novelties.
  // Measured on one Mac: 111 of 199 voices were these. They are
  // accessibility voices, not junk, so they stay choosable — but at the
  // BOTTOM, under their own heading,
  // burying the usable ones. Matched by the base name before the bracket;
  // macOS localises voice names on non-English systems, in which case the
  // match simply misses and the voice stays in the main list — degraded, not
  // wrong. Windows has neither pack, so the group never appears there.
  const MAC_MACHINE_VOICES = new Set([
    // Eloquence
    "Eddy", "Flo", "Grandma", "Grandpa", "Reed", "Rocko", "Sandy", "Shelley",
    // Effects
    "Albert", "Bad News", "Bahh", "Bells", "Boing", "Bubbles", "Cellos",
    "Good News", "Jester", "Organ", "Superstar", "Trinoids", "Whisper",
    "Wobble", "Zarvox"
  ]);
  function ttsLocalVoiceIsMachine(name) {
    const base = String(name || "").split(" (")[0];
    return MAC_MACHINE_VOICES.has(base);
  }

  // The one list both surfaces render, split so both can head the machine
  // voices the same way. localVoiceNames stays the flat answer — ordinary
  // voices first, machine voices last — so every existing caller gets the
  // ordering for free.
  // Language tags for the SAME language, as the various speech engines spell
  // them. A bare prefix comparison is not enough: Chrome and macOS label
  // Mandarin voices cmn-Hans-CN as often as zh-CN, and a reader whose target
  // is zh then matched nothing — which fell through to "show everything" and
  // put all hundred-and-ninety-odd voices of every language in the menu. That
  // is the list one real browser produced. The other groups here are the same story in
  // languages we also translate into.
  const TTS_LANG_KIN = [
    ["zh", "cmn", "yue", "wuu", "hak", "nan"],
    ["no", "nb", "nn"],
    ["he", "iw"],
    ["id", "in"],
    ["fil", "tl"],
    ["pt", "pt"],
    ["sr", "sh", "hr", "bs"]
  ];

  function ttsLangKin(base) {
    for (const row of TTS_LANG_KIN) if (row.includes(base)) return row;
    return [base];
  }

  function ttsLocalVoiceSplit(synth, lang) {
    if (!synth) return { normal: [], machine: [] };
    let all = [];
    try { all = synth.getVoices() || []; } catch (_e) { return { normal: [], machine: [] }; }
    const base = String(lang || "").split("-")[0].toLowerCase();
    const kin = ttsLangKin(base);
    const hit = all.filter(
      (v) => kin.includes(String(v.lang || "").toLowerCase().split("-")[0]));
    const names = (hit.length ? hit : all).map((v) => v.name);
    return {
      normal: names.filter((n) => !ttsLocalVoiceIsMachine(n)),
      machine: names.filter(ttsLocalVoiceIsMachine),
      // Whether this list is actually THIS language's. The fallback above
      // hands back every voice on the machine when nothing matched, which is
      // the difference between "here are your Swahili voices" and "here is
      // everything, and none of it reads Swahili" — a caller that cannot tell
      // the two apart offers an English voice for a Swahili line and says
      // nothing. Measured 2026-09-03: a Mac with 180 voices, 0 for sw, read
      // the Swahili translation aloud in Samantha, with neither surface
      // mentioning it.
      matched: hit.length > 0
    };
  }

  function ttsLocalVoiceNames(synth, lang) {
    const s = ttsLocalVoiceSplit(synth, lang);
    return s.normal.concat(s.machine);
  }

  // A fetched voice is not in the built-in table, so it is recognised by shape:
  // Azure ships "<lang>-<REGION>-<Name>Neural", Google full names that already
  // carry their locale and family. Anything else is not this provider's and is
  // refused rather than spliced into a request that cannot work.
  function ttsVoiceShapeOk(p, voice) {
    // The name part carries digits in Azure's own catalogue — Xiaoxiao2Neural,
    // JennyMultilingualV2Neural are how it numbers revisions. Spelling it
    // [A-Za-z]+ refused every one of them, so a voice the settings page had
    // just fetched and offered was replaced by the default without a word.
    // Still alphanumeric and still anchored to the -Neural suffix, so nothing
    // that could rewrite a request gets through.
    if (p.kind === "azure-speech") return /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+Neural$/.test(voice);
    if (p.kind === "google-tts") {
      // The family segment is not enumerated. Google has shipped Journey, News,
      // Casual and Chirp-HD since this line was written, and a list of family
      // names refuses a voice the user has just FETCHED FROM GOOGLE — the one
      // kind of name that is certainly real — so the family default spoke
      // instead. Unlike Azure and ElevenLabs, this value goes into a JSON field
      // rather than a URL, so what has to be excluded is a separator, not an
      // unfamiliar word: locale prefix, then hyphen-joined alphanumerics only.
      return /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+(-[A-Za-z0-9]+)+$/.test(voice);
    }
    // ElevenLabs ids are opaque 20-character tokens; anything else did not come
    // from its list and must not be pasted into a URL path.
    if (p.kind === "elevenlabs") return /^[A-Za-z0-9]{16,32}$/.test(voice);
    return false;
  }

  // "Does this voice belong to this provider" — the one question the engine and
  // both pickers have to answer the same way. They did not: the worker counted
  // the built-in family PLUS anything shaped like this provider's (which is
  // what fetching a language's voices hands back), while the popup counted the
  // family alone. So a fetched voice was drawn as the family default and the
  // menu named Kore while the engine spoke cmn-CN-Neural2-C. Same disease as
  // the usability predicate that had to be pulled together in 1bf5ee4.
  function ttsVoiceOwned(p, voice) {
    if (!p || !voice) return false;
    // The local engine's voices are whatever this machine has; the page that
    // enumerated them is the only authority, so nothing here can vet them.
    if (p.localVoices) return true;
    // A custom server's voices are whatever it serves; the user's typed name
    // is the only authority there — same reasoning as the local engine above.
    // A NAME, though: the preview path hands this whatever the message
    // carried, and "anything truthy" would bless an object as a voice.
    if (p.custom) return typeof voice === "string";
    if ((p.voices || []).includes(voice)) return true;
    return !!p.listVoices && ttsVoiceShapeOk(p, voice);
  }

  // Which locale each provider speaks a target language in. These live here
  // rather than in the worker because both pickers need the same answer: a
  // voice fetched for one language must not be NAMED by a menu when the
  // engine will not use it for the language being read now.
  // Chirp 3 HD locales, per Google's published list (untested against a live
  // key).
  // A target language that is not in the family is an honest unsupportedTarget,
  // never an English voice mangling someone else's language.
  const GOOGLE_TTS_LANG = {
    "en": "en-US", "de": "de-DE", "es": "es-ES", "fr": "fr-FR", "it": "it-IT",
    "ja": "ja-JP", "ko": "ko-KR", "nl": "nl-NL", "pl": "pl-PL", "pt": "pt-BR",
    "ru": "ru-RU", "th": "th-TH", "tr": "tr-TR", "vi": "vi-VN", "id": "id-ID",
    "hi": "hi-IN", "ar": "ar-XA", "uk": "uk-UA", "sw": "sw-KE", "bn": "bn-IN",
    "mr": "mr-IN", "ta": "ta-IN", "te": "te-IN", "ur": "ur-IN",
    // Chirp 3 grew from 29 locales to 57 between the 2026-01 snapshot this table
    // was written from and 2026-08. Everything below was being told "this
    // provider does not support your language" while Google supported it all
    // along — a wrong answer, not a missing feature.
    "sv": "sv-SE", "da": "da-DK", "no": "nb-NO", "fi": "fi-FI", "cs": "cs-CZ",
    "el": "el-GR", "hu": "hu-HU", "ro": "ro-RO", "bg": "bg-BG", "sk": "sk-SK",
    "sl": "sl-SI", "hr": "hr-HR", "sr": "sr-RS", "lt": "lt-LT", "lv": "lv-LV",
    "et": "et-EE", "iw": "he-IL",
    // Traditional Chinese has no Chirp 3 locale of its own; mainland Mandarin is
    // the closest voice Google offers, and saying nothing at all would be worse.
    "zh-CN": "cmn-CN", "zh-TW": "cmn-CN"
    // Still genuinely absent from Chirp 3, and correctly reported as such:
    // fa, ms, fil, af, ca, eu, is.
  };

  // Our fifty target codes onto the Azure locale whose voices speak them. Only
  // needed to narrow the "list every voice" response — synthesis itself needs no
  // locale, because the multilingual family follows the text.
  const AZURE_TTS_LOCALE = {
    "zh-CN": "zh-CN", "zh-TW": "zh-TW", "en": "en-US", "ja": "ja-JP",
    "ko": "ko-KR", "es": "es-ES", "fr": "fr-FR", "de": "de-DE", "ru": "ru-RU",
    "pt": "pt-BR", "it": "it-IT", "ar": "ar-SA", "hi": "hi-IN", "id": "id-ID",
    "th": "th-TH", "vi": "vi-VN", "nl": "nl-NL", "pl": "pl-PL", "tr": "tr-TR",
    "uk": "uk-UA", "sv": "sv-SE", "da": "da-DK", "no": "nb-NO", "fi": "fi-FI",
    "cs": "cs-CZ", "el": "el-GR", "hu": "hu-HU", "ro": "ro-RO", "bg": "bg-BG",
    "sk": "sk-SK", "sl": "sl-SI", "hr": "hr-HR", "sr": "sr-RS", "lt": "lt-LT",
    "lv": "lv-LV", "et": "et-EE", "iw": "he-IL", "fa": "fa-IR", "bn": "bn-IN",
    "ta": "ta-IN", "te": "te-IN", "mr": "mr-IN", "ur": "ur-PK", "ms": "ms-MY",
    "fil": "fil-PH", "sw": "sw-KE", "af": "af-ZA", "ca": "ca-ES", "eu": "eu-ES",
    "is": "is-IS"
  };

  // Does this voice apply to the language being read RIGHT NOW? A short family
  // name always does — that is what "follows the reader" means. A fetched name
  // carries the locale it was fetched for, and outside that locale the engine
  // falls back to the family default. A menu that keeps naming it there is the
  // same lie as naming a voice from another provider.
  function ttsVoiceAppliesTo(p, voice, targetLang) {
    if (!p || !voice) return false;
    // The family this extension SHIPS is cross-language by construction — that
    // is the whole reason those twelve Azure entries are the Multilingual ones.
    // Their ids carry a locale because that is where the accent comes from, not
    // where the voice may be used, and reading the prefix as a restriction
    // threw the family out: measured 10 of 12 refused while reading Chinese and
    // 12 of 12 reading Taiwanese Chinese, the default among them. Only a voice
    // from OUTSIDE this list — one the user fetched for a particular language —
    // is pinned to it.
    if ((p.voices || []).indexOf(voice) >= 0) return true;
    const carried = /^([a-z]{2,3}-[A-Z]{2})-/.exec(voice);
    if (!carried) return true;
    const want = p.kind === "google-tts" ? GOOGLE_TTS_LANG[targetLang || ""]
      : p.kind === "azure-speech" ? AZURE_TTS_LOCALE[targetLang || ""] : "";
    return !want || carried[1] === want;
  }

  const ERROR_KEYS = {
    noProvider: "byoErrNoProvider",
    noKey: "byoErrNoKey",
    badKey: "byoErrBadKey",
    noModel: "byoErrNoModel",
    noModelEmpty: "byoErrNoModelEmpty",
    notApi: "byoErrNotApi",
    badBaseUrl: "byoErrBadBaseUrl",
    // A key pasted into the address itself: the address is synced, the key
    // field is not, so this is the one way a key could leave the machine.
    urlHasKey: "byoErrUrlHasKey",
    noPerm: "byoErrNoPerm",
    auth: "byoErrAuth",
    forbidden: "byoErrForbidden",
    limited: "byoErrLimited",
    quota: "byoErrQuota",
    badRequest: "byoErrBadRequest",
    protoIncompatible: "byoErrProtoIncompatible",
    badShape: "byoErrBadShape",
    reasoning: "byoErrReasoning",
    netfail: "byoErrNetfail",
    unsupportedTarget: "byoErrUnsupportedTarget",
    noRegion: "ttsErrNoRegion",
    // Read-aloud's own "the provider said no": byoErrBadRequest names a model
    // name and a base URL, and the read-aloud card has neither field.
    refused: "ttsErrRefused",
    // This computer has no voices at all: not a connection problem.
    noSynth: "ttsNoSynth",
    // …and its own "nothing came back to play": badShape asks for a
    // non-thinking model, which is a sentence about translation.
    noAudio: "ttsErrNoAudio"
  };

  // "Cannot reach it" means something else for an endpoint the reader typed in
  // themselves. A public API that will not answer is a network or a regional
  // problem; a server of their own is usually either not running or not yet
  // allowing the extension to call it — and a browser cannot tell those two
  // apart, because a CORS refusal reaches script as an ordinary network error.
  // So that message names both, and names the setting that fixes the second.
  // A 403 from a server on this machine is not an account problem — Ollama and
  // LM Studio refuse a browser origin they were never told to allow, and say
  // it with 403. Telling that reader to check a balance, or a key they never
  // typed (these presets are keyless), sends them somewhere that does not
  // exist.
  // "Set OLLAMA_ORIGINS, or flip the CORS switch in LM Studio" is the right
  // advice for a server on this machine and misleading for anything else: a
  // custom endpoint pointed at a public https host that fails to resolve got
  // told to go and configure Ollama. So the local wording follows the ADDRESS,
  // not merely the fact that the reader typed one.
  function isLoopback(origin) {
    const h = String(origin || "").replace(/^https?:\/\//, "").split(/[:/]/)[0].toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
  }

  // Does a typed address carry a credential in its query string? Addresses
  // (custom endpoints, both translation and read-aloud) live in
  // chrome.storage.sync; keys live in local. A key smuggled into the address
  // would ride sync to the browser account — the one thing the privacy page
  // promises never happens — so the address is refused before it is saved.
  // Visible ASCII only (0x21..0x7e) for non-empty API keys; empty string stays
  // valid so keyless presets (Ollama, unauthenticated Custom) continue to work.
  function isValidApiKey(key) {
    const s = String(key || "");
    if (!s) return true;
    return !/[^\x21-\x7e]/.test(s);
  }

  const SECRET_PARAM = /[?&#](api[_-]?key|apikey|key|token|access[_-]?token|secret|password|passwd|sig|signature|credential)=/i;
  function urlCarriesSecret(raw) {
    return SECRET_PARAM.test(String(raw || ""));
  }

  function errorKey(code, provider, origin) {
    const own = provider && (provider.localServer ||
      (provider.custom && (origin === undefined || isLoopback(origin))));
    if (code === "netfail" && own) return "byoErrNetfailLocal";
    if (code === "forbidden" && own) return "byoErrForbiddenLocal";
    return ERROR_KEYS[code] || "byoErrFailed";
  }

  // ---- read-aloud (TTS) providers ----------------------------------------
  // A separate registry: synthesis is not translation, and the two feed
  // different pickers with different lifecycles. The voices listed for Azure
  // and Google are their MULTILINGUAL families on purpose: the text being
  // spoken is the translation, which can be any of the 50 target languages,
  // so a voice pinned to one language would be wrong the moment the user
  // switches targets. Their two hosts ship in optional_host_permissions
  // together with the PRIVACY paragraph and the store justification — the
  // same change or nothing.
  const TTS_PROVIDERS = [
    {
      id: "openai-tts", name: "OpenAI TTS", short: "OpenAI", kind: "openai-speech",
      listModels: true,
      baseUrl: "https://api.openai.com/v1",
      origin: "https://api.openai.com",
      defaultModel: "gpt-4o-mini-tts",
      // The documented speech models. gpt-4o-mini-tts is the default (the
      // newer voices need it); tts-1/-hd stay for anyone matching older docs.
      models: ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"],
      // The speech voices are a fixed, documented set — no list endpoint to ask.
      // The documented set, all of them cross-language. ballad/verse/marin/cedar
      // arrived after the first cut and need gpt-4o-mini-tts, which is the
      // default model above.
      voices: ["alloy", "ash", "ballad", "cedar", "coral", "echo", "fable",
               "marin", "nova", "onyx", "sage", "shimmer", "verse"],
      defaultVoice: "alloy",
      keyHint: "sk-…",
      keyUrl: "https://platform.openai.com/api-keys",
      pricingUrl: "https://openai.com/api/pricing/",
      tint: "#10A37F", initials: "AI"
    },
    {
      id: "google-tts", name: "Google Cloud TTS", short: "Google", kind: "google-tts",
      baseUrl: "https://texttospeech.googleapis.com",
      origin: "https://texttospeech.googleapis.com",
      defaultModel: "",
      // Chirp 3 HD short names; the worker builds "<locale>-Chirp3-HD-<name>"
      // from the CURRENT target language (see GOOGLE_TTS_LANG in background.js),
      // so one picked voice follows the user across languages.
      // The full documented Chirp 3 set. Eight was a cut made when there was
      // no way to hear one before choosing it; Preview makes the rest useful
      // rather than a wall of names.
      voices: [
        "Achernar", "Achird", "Algenib", "Algieba", "Alnilam", "Aoede",
        "Autonoe", "Callirrhoe", "Charon", "Despina", "Enceladus", "Erinome",
        "Fenrir", "Gacrux", "Iapetus", "Kore", "Laomedeia", "Leda", "Orus",
        "Pulcherrima", "Puck", "Rasalgethi", "Sadachbia", "Sadaltager",
        "Schedar", "Sulafat", "Umbriel", "Vindemiatrix", "Zephyr",
        "Zubenelgenubi"
      ],
      defaultVoice: "Kore",
      // Google can be asked for the voices of ONE language; the built-in list
      // above stays as the offline answer and as the cross-language family.
      listVoices: true,
      keyHint: "AIza…",
      keyUrl: "https://console.cloud.google.com/apis/credentials",
      pricingUrl: "https://cloud.google.com/text-to-speech/pricing",
      tint: "#1967D2", initials: "G"
    },
    {
      // The only one that asks for nothing. Chrome already ships voices; this
      // is the entry that lets someone hear the feature at all before deciding
      // whether it is worth an API key — and the answer to "read-aloud needs a
      // paid account" being the first thing a new user meets. Quality is
      // whatever the operating system has. It asks for no key and no host of
      // OURS — which is not the same as "nothing leaves the machine", and the
      // shorter claim that used to stand here was false: Chrome's own online
      // voices (localService === false; the ones named "Google …") hand the
      // line to their maker to be synthesized. resolveTts and PRIVACY.md say
      // so; this comment was the source of a settings-page sentence that went
      // on promising the opposite in twenty languages.
      id: "local-speech", name: "浏览器内置（免费）", nameKey: "provLocalSpeech",
      // shortKey too: the bare short leaked Chinese into nineteen
      // locales' popup voice row.
      short: "浏览器", shortKey: "provLocalSpeechShort", kind: "local-speech",
      baseUrl: "", origin: "",
      keyless: true,
      // The machine decides. The settings page fills this from
      // speechSynthesis.getVoices() for the language being read.
      voices: [], defaultVoice: "",
      localVoices: true,
      keyHint: "",
      tint: "#5f6368", initials: "◎"
    },
    {
      // The one provider whose key many users already have: 百炼 is a
      // translation provider here too, and its host is already declared. Its
      // reason to exist next to the others is what none of them offer —
      // Chinese regional voices (Beijing, Shanghai, Sichuan, Cantonese…) —
      // and Mandarin that Chinese listeners rate above the global engines.
      id: "qwen-tts", name: "阿里云百炼 Qwen-TTS", nameKey: "provQwenTts",
      short: "Qwen-TTS", kind: "qwen-tts",
      baseUrl: "https://dashscope.aliyuncs.com",
      origin: "https://dashscope.aliyuncs.com",
      // Same two platforms as the translate side's 百炼 entry.
      sites: [
        { host: "dashscope.aliyuncs.com", nameKey: "byoSiteCn", baseUrl: "https://dashscope.aliyuncs.com",
          origin: "https://dashscope.aliyuncs.com" },
        { host: "dashscope-intl.aliyuncs.com", nameKey: "byoSiteGlobal", baseUrl: "https://dashscope-intl.aliyuncs.com",
          origin: "https://dashscope-intl.aliyuncs.com" }
      ],
      altOrigins: ["https://dashscope-intl.aliyuncs.com"],
      defaultModel: "qwen3-tts-flash",
      // The documented sisters on the same endpoint; the console lists more
      // (dated snapshots, realtime) that the picker's free-entry can reach.
      models: ["qwen3-tts-flash", "qwen3-tts-instruct-flash", "qwen-tts"],
      // A spread rather than all forty-eight (a wall of names helps nobody):
      // Mandarin personas of both genders, the international-flavoured ones,
      // and the dialects — which are the reason to pick this provider at all.
      // Widened from 12 to 22 because these voices are the draw; the full
      // documented list stays in the official voice-list page.
      voices: [
        "Cherry", "Serena", "Ethan", "Chelsie", "Momo", "Vivian", "Moon",
        "Kai", "Neil", "Seren", "Nofish",
        "Jennifer", "Ryan", "Katerina",
        "Dylan", "Jada", "Sunny", "Eric", "Rocky", "Kiki", "Li", "Peter"
      ],
      defaultVoice: "Cherry",
      keyHint: "sk-…",
      keyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
      pricingUrl: "https://help.aliyun.com/zh/model-studio/models",
      tint: "#FF6A00", initials: "百"
    },
    {
      // The one to reach for when the language is not Chinese: a voice library
      // an order of magnitude larger than anyone else's, cross-language like
      // OpenAI's, and its own cloned voices if the user has made any. Plain
      // binary mp3, which is the cleanest shape any of these providers has.
      id: "elevenlabs", name: "ElevenLabs", nameKey: "provElevenlabs", short: "ElevenLabs", kind: "elevenlabs",
      listModels: true,
      // This base carries no version, because each endpoint names its own
      // (/v1/text-to-speech, /v2/voices). The model list has to say so too —
      // hanging "/models" off the bare host is a 404, so the "your model has
      // been retired" notice could never fire for this provider.
      modelsPath: "/v1/models",
      // …and its own header. Every other listable speech provider here is
      // OpenAI-compatible and takes a Bearer token; this one refuses that.
      keyHeader: "xi-api-key",
      baseUrl: "https://api.elevenlabs.io",
      origin: "https://api.elevenlabs.io",
      // Multilingual v2 is the default on purpose: v3 speaks more languages
      // but is not the model a new key reaches first, and the store copy must
      // describe what people actually get.
      defaultModel: "eleven_multilingual_v2",
      // The current API model family: v2 is the safe default, the 2.5 pair is
      // cheaper/faster, v3 is the newest and the reason this picker exists.
      models: ["eleven_multilingual_v2", "eleven_turbo_v2_5",
               "eleven_flash_v2_5", "eleven_v3"],
      // Voice ids, not names — ElevenLabs identifies by id and the label comes
      // from the list endpoint. These are the documented stock voices.
      voices: [
        "21m00Tcm4TlvDq8ikWAM", "AZnzlk1XvdvUeBnXmlld", "EXAVITQu4vr4xnSDxMaL",
        "ErXwobaYiN019PkySvjV", "MF3mGyEYCl7XYWbV9V6O", "TxGEqnHWrfWFTfGW9XjX",
        "VR6AewLTigWG4xSOukaG", "pNInz6obpgDQGcFmaJgB", "yoZ06aMxZJJ28mfd3POQ"
      ],
      defaultVoice: "21m00Tcm4TlvDq8ikWAM",
      listVoices: true,
      keyHint: "sk_…",
      keyUrl: "https://elevenlabs.io/app/settings/api-keys",
      pricingUrl: "https://elevenlabs.io/pricing",
      tint: "#000000", initials: "11"
    },
    {
      id: "azure-speech", name: "Azure Speech", short: "Azure", kind: "azure-speech",
      // The real endpoint is region-scoped: https://<region>.tts.speech…;
      // the region comes from settings (needsRegion below), baseUrl is unused.
      baseUrl: "",
      origin: "https://*.tts.speech.microsoft.com",
      // Azure China is a separate cloud (operated by 21Vianet) with its own
      // accounts and its own domain; a key from one cloud is not accepted by
      // the other. Only the host suffix differs — the region the reader types
      // still goes in front of it.
      sites: [
        { host: "tts.speech.microsoft.com", nameKey: "byoSiteGlobal", suffix: "tts.speech.microsoft.com",
          origin: "https://*.tts.speech.microsoft.com" },
        { host: "tts.speech.azure.cn", nameKey: "byoSiteCn", suffix: "tts.speech.azure.cn",
          origin: "https://*.tts.speech.azure.cn" }
      ],
      altOrigins: ["https://*.tts.speech.azure.cn"],
      needsRegion: true,
      defaultModel: "",
      // The Multilingual neural family switches language by itself — the only
      // kind that can follow a translation whose language the user may change.
      // Multilingual voices only — one voice follows the user across all fifty
      // target languages. The home locale is
      // still audible in the accent, so the list covers the flavours our users
      // actually read in rather than only American English: Chinese first,
      // since "the Chinese voices are better elsewhere" is what prompted this.
      voices: [
        "zh-CN-XiaoxiaoMultilingualNeural", "zh-CN-YunfanMultilingualNeural",
        "ja-JP-MasaruMultilingualNeural", "ko-KR-HyunsuMultilingualNeural",
        "en-US-AvaMultilingualNeural", "en-US-AndrewMultilingualNeural",
        "en-US-EmmaMultilingualNeural", "en-US-BrianMultilingualNeural",
        "de-DE-SeraphinaMultilingualNeural", "fr-FR-VivienneMultilingualNeural",
        "es-ES-ArabellaMultilingualNeural", "it-IT-IsabellaMultilingualNeural"
      ],
      defaultVoice: "en-US-AvaMultilingualNeural",
      // Azure lists every voice it has, with no language filter — the worker
      // narrows it to the language being read before anything reaches a menu.
      listVoices: true,
      keyHint: "",
      keyUrl: "https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices",
      pricingUrl: "https://azure.microsoft.com/pricing/details/cognitive-services/speech-services/",
      tint: "#0078D4", initials: "Az"
    },
    {
      // The read-aloud twin of the translation pane's "custom": a local TTS
      // server speaking the OpenAI shape (Piper wrappers, Kokoro-FastAPI,
      // openai-edge-tts all ship /v1/audio/speech). Same rules as its sibling:
      // the address is ITS OWN key (ttsBaseUrl — two editable endpoints
      // sharing one key overwrite each other), an empty key means "send no
      // Authorization header", and the voice is hand-typed because these
      // servers rarely publish a voice list.
      id: "custom-speech", name: "Custom (OpenAI-compatible)", nameKey: "byoCustom",
      // `GET /v1/audio/voices` is what the self-hosted OpenAI-compatible
      // speech servers answer on — AllTalk, Kokoro-FastAPI, openai-edge-tts
      // all serve it. It is not in OpenAI's own spec, so a server that has
      // never heard of it answers 404 and the reader keeps typing the name,
      // exactly as before. This is the one provider we ship no voices for,
      // which makes it the one where guessing a name is hardest.
      listVoices: true,
      listModels: true,
      kind: "openai-speech",
      custom: true,
      short: "Custom", shortKey: "byoCustom",
      baseUrl: "", origin: "",
      // The OpenAI-compat convention: servers that ignore the field accept it,
      // servers that require one (openai-edge-tts) want exactly this.
      defaultModel: "tts-1",
      models: [],
      voices: [], defaultVoice: "",
      keyHint: "",
      keyUrl: "", pricingUrl: "",
      // Same slate as the translation pane's custom tile — they are one idea.
      tint: "#5C6B7A", initials: "…"
    }
  ];
  const TTS_BY_ID = Object.create(null);
  for (const p of TTS_PROVIDERS) TTS_BY_ID[p.id] = p;

  // ---- key for a catalogue fetched with the reader's own key ----------------
  // Written by the settings page (the only thing that fetches) and read by the
  // popup, which shows what was fetched but never fetches itself. It lives here
  // because both surfaces must spell the key the SAME way: two spellings of one
  // key are two caches, and the popup would come up empty for a list the
  // settings page can plainly see.
  //
  // Two spellings of one server are likewise one server: a trailing slash and a
  // capitalised host would each get their own entry, and the list would come and
  // go depending on which was stored last.
  function normBase(u) {
    const s = String(u || "").trim();
    if (!s) return "";
    try {
      const url = new URL(s);
      url.hash = ""; url.search = "";
      return (url.protocol + "//" + url.host.toLowerCase() +
        url.pathname.replace(/\/+$/, "")).toLowerCase();
    } catch (_e) {
      return s.replace(/\/+$/, "").toLowerCase();
    }
  }

  // NUL between the parts, not a space: a base URL cannot contain one, so no
  // combination of values can spell the same key as a different combination.
  function catalogKey(kind, providerId, forBase, forKey) {
    return kind + "\u0000" + providerId + "\u0000" +
      normBase(forBase) + "\u0000" + (forKey || "");
  }

  // The half of a restore that decides anything — which stored list belongs to
  // the endpoint and key in force. A wrong answer here is the dangerous kind
  // (one server's models shown for another, or one key's voices for a key that
  // may not use them), so it stays a pure function both surfaces can be tested
  // against directly.
  root.YTDS_CATALOG = {
    key: catalogKey,
    normBase,
    pick: (store, kind, providerId, tag) => {
      if (!store || !tag || !tag.ok) return null;
      const hit = store[catalogKey(kind, providerId, tag.forBase, tag.forKey)];
      return hit && hit.items && hit.items.length ? hit : null;
    }
  };

  root.YTDS_PROVIDERS = {
    list: PROVIDERS,
    get,
    allOrigins,
    originsFor,
    siteFor,
    parseCustomBase,
    endpointFor,
    isQwenMtModel,
    usableModels,
    normalizeVertexModelId,
    isTextOnlyModalities,
    isVertexCandidateId,
    extractVertexCandidatesFromCatalog,
    extractVertexCandidatesFromOpenRouter,
    errorKey,
    isValidApiKey,
    isLoopback,
    urlCarriesSecret,
    tts: {
      list: TTS_PROVIDERS,
      get: (id) => TTS_BY_ID[id] || null,
      voiceLabel: ttsVoiceLabel,
      localVoiceNames: ttsLocalVoiceNames,
      localVoiceSplit: ttsLocalVoiceSplit,
      voiceShapeOk: ttsVoiceShapeOk,
      voiceOwned: ttsVoiceOwned,
      voiceTier: ttsVoiceTier,
      mergeFetched: ttsMergeFetched,
      voiceAppliesTo: ttsVoiceAppliesTo,
      localeFor: { google: GOOGLE_TTS_LANG, azure: AZURE_TTS_LOCALE }
    }
  };
})(typeof self !== "undefined" ? self : this);
