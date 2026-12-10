# xAI Subscription OAuth Provider (`xai-plan`)

## Goal
Let users sign in with their xAI subscription (SuperGrok / X Premium+) via OAuth 2.0 to run Bots on xAI Grok models through a distinct `xai-plan` (`xAI (plan)`) provider route, without supplying an `XAI_API_KEY` or disturbing an existing API-key `xai` route.

## Architecture
- **Host OAuth & lifecycle (`ds-bot/src/host/xai-plan.js`)**:
  - Talks to xAI's public OAuth 2.0 issuer (`https://auth.x.ai`) using the published client ID (`b1a00492-073a-47ea-816f-4c329264a828`) and scopes (`openid profile email offline_access grok-cli:access api:access`).
  - Supports **RFC 8628 Device Code flow** by default (works across Desktop and Web on the computer) plus **PKCE browser loopback** (`http://127.0.0.1:56121/callback`, falling back to device flow on `EADDRINUSE`, with manual callback-URL/code paste fallback).
  - Stores OAuth access and refresh tokens exclusively in DS Bot's encrypted secret store with `scope: []` (never exposed to Bots, renderer, or DSH settings); persists only non-sensitive metadata (`account`, `expiresAt`, `established`, `issuer`, `needsSignIn`) atomically in `xai-plan.json` (`0o600`, fsynced before rename, registered in `storage-manifest.js`).
  - Serializes all credential writes/deletes through a single-channel `authQueue` with single-flight token refresh and monotonic `sessionGen` fencing so sign-out/cancel/re-sign-in cannot be overwritten by an in-flight refresh, and read-only windows never mutate shared DSH routes or rotate refresh tokens.
  - Revokes refresh and access tokens against `/oauth2/revoke` on sign-out while retaining the `xai-plan` model route (mirroring `openai-chatgpt`) so Bots keep their model selections across sign-out/sign-in.
  - Registers channel endpoints via `registerChannelRoutes('xai-plan', xaiPlanRoutes(rt))` (`xai-plan`, `xai-plan-cancel`, `xai-plan-sign-out`, `xai-plan-models` are team endpoints; `xai-plan-sign-in` and `xai-plan-code` are computer-only, matching ChatGPT).
- **Loopback HTTP relay (`ds-bot/src/host/xai-plan-relay.js`)**:
  - Binds `127.0.0.1:0` with a 32-byte per-launch random bearer secret stored under `XAI_PLAN_API_KEY` in DSH's credential store; validates `Host` and `Authorization` in constant time (`timingSafeEqual`).
  - Pins upstream requests strictly to `https://api.x.ai/v1` (rejecting off-origin URLs, backslashes, userinfo, and HTTP 3xx redirects with `502`).
  - Allows only `GET /v1/models`, `POST /v1/responses`, and `POST /v1/chat/completions`, enforces a 32 MiB request body cap, streams SSE via `Readable.fromWeb` + `pipeline`, aborts upstream on client disconnect, and performs a single forced refresh retry on upstream `401` before response headers are sent.
- **Provider integration (`ds-bot/src/host/providers.js`)**:
  - Marks `xai-plan` with `auth: 'xai-plan'`, `key.writable: false`, `removable: false`, and editable fields `['models', 'retryPolicy']`.
  - Refuses manual API key edits or route removal on `xai-plan`, directing users to xAI plan sign-in/sign-out.
  - Applies `fallbackXaiReasoningEfforts` when saving or refreshing `xai-plan` models.
- **Client UI (`ds-bot/src/client/xai-plan-settings.js`, `providers-page.js`)**:
  - Listed as its own `xAI (plan)` entry in `Settings → Models → Add a provider` (without cluttering the `xai` API-key form).
  - Opens a dedicated `xAI (plan)` page with an `Account` card (`.bt-set-card` / `.bt-set-row`) and a single primary `Sign in with xAI` action (browser PKCE loopback with automatic `EADDRINUSE` fallback to device code, plus an inline `Use a device code instead` switch while signing in); hides API key, endpoint, and floating `Add provider` save bar before sign-in, then transitions directly into `provider:xai-plan` once connected.
