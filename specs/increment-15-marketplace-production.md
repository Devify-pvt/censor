# Increment 15 — Production Marketplace Architecture Audit

Baseline: `4474139b` (Increment 14 fix, which made `marketplace.url` / `marketplace.ttl` effective).

## 1. Current architecture (audited)

| Component | Owner | Behavior |
|---|---|---|
| Catalog sync | `packages/core/src/marketplace/registry.ts` | Global `MarketplaceRegistry` node; reads `${url}/v1/catalog.json` into `marketplace_category`, `marketplace_plugin`, `marketplace_version`; stores `marketplace.sync` (`{url, etag, fetchedAt}`) in KV; 15 min TTL; ETag conditional GET; on fetch/network/decode failure logs a warning and keeps the cached copy. |
| Config | `packages/schema/src/config/marketplace.ts`, `packages/core/src/config/normalize.ts`, `packages/server/src/handlers/marketplace.ts` | `marketplace.url` and `marketplace.ttl` supported since `4474139b`; `refresh` receives them per request; `OPENCODE_MARKETPLACE_URL` is a fallback in `MarketplaceRegistry.make`. |
| Discovery/search/details API | `packages/protocol/src/groups/marketplace.ts`, `packages/server/src/handlers/marketplace.ts` | Authenticated `/api/experimental/marketplace/plugins`, `/categories`, `/plugins/:pluginID`; `refresh()` before read so first request syncs. |
| Publisher trust | `packages/core/src/marketplace/trust.ts`, `signature.ts` | Persistent Ed25519 keys with SHA-256 fingerprint; revocation survives and outranks confirmation; stored keys win over offered keys. |
| Package storage | `packages/core/src/marketplace/store.ts`, `package-file.ts`, `package.ts` | Content-addressed archive store keyed by SHA-256; format-1 archive contains `plugin.json`, `signature.json`, files; downloadable via authenticated API. |
| Signing/verification | `packages/core/src/marketplace/signature.ts`, `install.ts`, `lifecycle.ts` | Ed25519 signature over canonical `{manifest, files: sha256 map}`; file checksums; permission consent; version compatibility; downgrade protection; publisher continuity. |
| Desktop UI | `packages/desktop/plugins/marketplace/init.js`, `view.js` | `/plugins` command; Marketplace, Installed, Publishers tabs; details page; download + install with two-step publisher confirmation. |

## 2. Infrastructure requirements

1. HTTPS origin serving `GET /v1/catalog.json` with `Content-Type: application/json`, `ETag`, `Cache-Control`, conditional `If-None-Match` (304), CORS if needed.
2. Stable production domain under an owned, DNS-resolvable zone.
3. Package download hosting: signed immutable archives addressed by SHA-256, or existing server package storage; downloads must be integrity-checked against the catalog checksum and package signature.
4. Publisher metadata (verified flag, trust key fingerprints) and version/channel/compatibility metadata in the catalog document.
5. Atomic catalog updates (replace built transactionally in the client's `replace`), versioned/managed publication pipeline, rollback to last known good catalog.
6. Error handling: upstream failure keeps cached catalog and never crashes server/desktop; retry on next request after TTL or forced refresh.

## 3. Domain and hosting reality (verified, not assumed)

- `https://marketplace.opencode.ai/v1/catalog.json` — **DNS does not resolve** (`marketplace.opencode.ai` NXDOMAIN). `opencode.ai` resolves to Cloudflare; `api.opencode.ai` resolves.
- `https://opencode.ai/files/*` is an existing deployed Cloudflare Worker + R2 bucket (`services/files`, pinned in `.github/release/targets/files/production/wrangler.json`) serving public immutable/cached objects with ETag, range support and CORS. It currently has no `/v1/catalog.json`, and no credentials to upload objects are available locally.
- `https://dev.opencode.ai/files/*` is the dev counterpart (R2 bucket `opencode-dev-files`).
- Censor domains `censor.ai` (Vercel, static landing) and `censor-ai.com` (domain lander) resolve, but no `marketplace.*`, `plugins.*`, `catalog.*`, `api.*`, `files.*` subdomains exist for either.
- No `gh`, `wrangler`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, AWS/Firebase/Vercel credentials, Git remote, or deploy authorization exist in this environment. `git remote -v` is empty.

## 4. Proposed architecture (blocked on deployment authorization)

Preferred, using existing deployed infrastructure where possible:

- **Catalog**: static JSON at `https://opencode.ai/files/marketplace/v1/catalog.json` backed by the existing `opencode-production-files` R2 bucket, published by a workflow (build → verify schema/signatures/checksums → upload → smoke test), with `ETag` + `Cache-Control: public, max-age=60` and an optional `marketplace/v1/catalog.sha256` sidecar.
- **Packages**: immutable signed archives at `https://opencode.ai/files/marketplace/packages/<sha256>.zip` (or each publisher's own HTTPS download URL in `VersionInfo.downloadUrl`), with SHA-256 verified against catalog and signature verified before install.
- **Default URL**: `DEFAULT_URL = "https://opencode.ai/files/marketplace"` (or a dedicated `https://marketplace.censor.ai` once provisioned); `marketplace.url` / `marketplace.ttl` and `OPENCODE_MARKETPLACE_URL` remain overrides.
- **Fallback**: never overwrite a non-empty cached catalog on failed refresh; exponential backoff / retry on next catalog request after TTL; keep offline mode intact.

## 5. Blocker

No reachable production catalog exists and no credentials or authorization to deploy one to any of the above hosts are present in this environment. Per the Increment 15 instruction ("If domain registration, credentials or deployment authorization are required, clearly identify the blocker instead of claiming production completion"), no production endpoint may be invented or hard-coded, and Phase 5 production verification cannot proceed.

Implementable without deployment authorization: hardening zero-config fetching/caching/retry and catalog integrity validation in the client. These are performed in this increment.
