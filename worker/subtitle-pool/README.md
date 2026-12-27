# Shared AI Translations Service (Cloudflare Workers + R2 + D1)

Source-available, zero-cost-tier backend for optional shared AI translations in Dual Subtitles for YouTube™.

## Privacy & Architecture Summary

- **k-anonymity reads**: clients send only the first 4 hex digits of `sha256(videoId)` (`GET /v1/bucket/{targetLang}/{trackKind}/{prefix}.json`) and match full track fingerprints locally.
- **Translations only**: never stores raw YouTube source captions, video titles, user accounts, or raw IP addresses.
- **Append-only revisions**: R2 objects are written to `packs/{packKey}/{variantId}/rev-{n}.json` and never overwritten in place.
- **Multi-provider moderation**: keeps up to 3 variants per track, ranks by verification and community feedback, and hides flagged variants automatically after 2 independent reports.

## Quick Deploy (Free `*.workers.dev`, D1-only or R2 + D1)

By default the Worker stores pack revisions and bucket JSON inside D1's `blob_store` table so it runs on the free tier with no R2 subscription needed. You can optionally attach an R2 bucket (`binding = "BUCKET"`) in `wrangler.toml` for larger scale.

```bash
cd worker/subtitle-pool
npx wrangler login
npx wrangler d1 create ytds-subtitle-pool-db
# Optional: npx wrangler r2 bucket create ytds-subtitle-pool
# Paste the printed database_id into wrangler.toml (do not commit the real ID)
npx wrangler d1 execute ytds-subtitle-pool-db --remote --file=./schema.sql
npx wrangler secret put DEVICE_SALT
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

Set the resulting `https://ytds-subtitle-pool.<your-subdomain>.workers.dev` URL in the extension's **Settings -> Shared AI translations** field (or update `DEFAULT_POOL_ENDPOINT` in `pool.js` before shipping).

## Security & Operational Controls

- **Write Origin allowlist**: `POST /v1/contrib`, `/v1/report`, and `/v1/upvote` reject empty `Origin` headers and allow only the official store extension origin by default. Configure extra testing/browser origins via the comma-separated `ALLOWED_WRITE_ORIGINS` env var.
- **Emergency read-only switch**: set `READ_ONLY = "1"` in Worker variables to pause all writes (`503 read_only`) without affecting reads.
- **Global daily write cap**: `GLOBAL_DAILY_WRITE_LIMIT` (default `5000`) caps total writes per UTC day using the `daily_global` table. For existing D1 deployments, run:
  `CREATE TABLE IF NOT EXISTS daily_global (day_key TEXT PRIMARY KEY, writes INTEGER NOT NULL DEFAULT 0);`
- **Self-upvote prevention**: `pack_contributors` tracks every device/IP that created or merged cues into a pack variant so contributors cannot upvote their own shared translations (`403 self_upvote_not_allowed`). For existing D1 deployments, run:
  `CREATE TABLE IF NOT EXISTS pack_contributors (pack_key TEXT NOT NULL, variant_id TEXT NOT NULL, device_hash TEXT NOT NULL, ip_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY (pack_key, variant_id, device_hash));`

## License & Data Use

This backend is governed by the repository's [Source-Available Non-Commercial License](../../LICENSE) (`v4.1.1+`). The official hosted endpoint and shared community subtitle translations served through it are strictly for personal, non-commercial use via official extension builds — third-party builds, scraping, mirroring, and commercial use are not permitted.
