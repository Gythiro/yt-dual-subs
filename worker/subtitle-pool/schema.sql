-- Cloudflare D1 schema for the community AI subtitle pool.
-- Stores only hashed identifiers, translated cue pointers, and moderation metadata.
-- Never stores raw YouTube source captions, video titles, user accounts, or raw IPs.

CREATE TABLE IF NOT EXISTS devices (
  device_hash TEXT PRIMARY KEY,
  first_seen INTEGER NOT NULL,
  good_count INTEGER NOT NULL DEFAULT 0,
  report_strikes INTEGER NOT NULL DEFAULT 0,
  day_key TEXT NOT NULL DEFAULT '',
  day_contribs INTEGER NOT NULL DEFAULT 0,
  report_day_key TEXT NOT NULL DEFAULT '',
  day_reports INTEGER NOT NULL DEFAULT 0,
  up_day_key TEXT NOT NULL DEFAULT '',
  day_upvotes INTEGER NOT NULL DEFAULT 0,
  last_contrib INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ip_limits (
  ip_hash TEXT PRIMARY KEY,
  day_key TEXT NOT NULL,
  day_contribs INTEGER NOT NULL DEFAULT 0,
  day_reports INTEGER NOT NULL DEFAULT 0,
  day_upvotes INTEGER NOT NULL DEFAULT 0,
  last_write INTEGER NOT NULL DEFAULT 0,
  last_report INTEGER NOT NULL DEFAULT 0,
  last_upvote INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pow_nonces (
  nonce_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pow_nonces_created
  ON pow_nonces (created_at);

CREATE TABLE IF NOT EXISTS packs (
  pack_key TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  video_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  src_lang TEXT NOT NULL DEFAULT '',
  track_fp TEXT NOT NULL DEFAULT '',
  target_lang TEXT NOT NULL,
  track_kind TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'community',
  coverage REAL NOT NULL DEFAULT 0,
  cue_count INTEGER NOT NULL DEFAULT 0,
  total_cues INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 1,
  r2_key TEXT NOT NULL,
  votes_down INTEGER NOT NULL DEFAULT 0,
  votes_up INTEGER NOT NULL DEFAULT 0,
  contributors INTEGER NOT NULL DEFAULT 1,
  last_device_hash TEXT NOT NULL DEFAULT '',
  last_ip_hash TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pack_key, variant_id)
);

CREATE INDEX IF NOT EXISTS idx_packs_bucket
  ON packs (target_lang, track_kind, prefix, status);

CREATE INDEX IF NOT EXISTS idx_packs_video
  ON packs (video_hash);

CREATE TABLE IF NOT EXISTS reports (
  pack_key TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pack_key, variant_id, device_hash)
);

CREATE TABLE IF NOT EXISTS upvotes (
  pack_key TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pack_key, variant_id, device_hash)
);

CREATE TABLE IF NOT EXISTS takedowns (
  video_hash TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_global (
  day_key TEXT PRIMARY KEY,
  writes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pack_contributors (
  pack_key TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pack_key, variant_id, device_hash)
);

-- Optional object-store fallback used when no R2 bucket binding is configured
-- (enables full deployment on the card-free Cloudflare D1 free tier).
CREATE TABLE IF NOT EXISTS blob_store (
  key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
