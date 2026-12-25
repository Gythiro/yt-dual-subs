# Shared AI Translations Service (Cloudflare Workers + R2 + D1)

Open-source, zero-cost-tier backend for optional shared AI translations in Dual Subtitles for YouTube™.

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
