# Northflank Deployment Guide (2 Services + 1 MongoDB Addon)

This architecture is designed to run on **Northflank Free Developer Sandbox (`2 Services + 1 Database Addon`)** and scale cleanly to Northflank Paid or any Docker VPS without Redis or serverless functions.

## Architecture Overview

- **Addon (`mongodb`):** Northflank managed MongoDB database (stores recordings, transcripts, AI outputs, strict FIFO `ProcessingJob` queue, and worker heartbeats — **Redis is not required**).
- **Service 1 (`web`):** Always-on Node Express server (`npm start` -> `node backend/dist/server.js`) serving both `/api/*` and the built Vite React SPA + PWA (`frontend/dist`) on port `4000`.
- **Service 2 (`worker`):** Private always-on background worker (`npm run start:worker` -> `node backend/dist/workers/worker.js`) claiming MongoDB jobs strictly one-by-one in FIFO order (`WORKER_CONCURRENCY=1`).
- **Object Storage:** Private **Backblaze B2** bucket (`STORAGE_PROVIDER=s3`) using presigned `PUT`/`GET` URLs so audio bytes flow directly between browser/Android and B2 without buffering through Node.

---

## 1. Create the MongoDB Addon

1. In your Northflank project, create a **Database Addon** -> **MongoDB**.
2. Wait for provisioning to complete and note the connection string secret (usually exposed via Northflank secret groups or addon linking as `MONGODB_URI` / `MONGO_URI`).

---

## 2. Create Service 1 (`web`)

1. Create a **Combined Service** (Build & Deploy from Git repo using the root `Dockerfile`, or deploy the prebuilt image).
2. **Networking:** Expose port **`4000`** as **HTTP (Public)**.
3. **Start Command:** `npm start`
4. **Health Checks (Probes):**
   - **Readiness probe:** HTTP `GET /api/health/ready` on port `4000`
   - **Liveness probe:** HTTP `GET /api/health` on port `4000`
5. Link the shared environment/secret group and the MongoDB addon URI to `MONGODB_URI`.

---

## 3. Create Service 2 (`worker`)

1. Create a second **Combined Service** pointing to the **same Git repo and root `Dockerfile`** (or the same built image).
2. **Networking:** **Private / No public ports** (do not expose this service publicly).
3. **Start Command:** `npm run start:worker`
4. Link the exact same shared environment/secret group and `MONGODB_URI` as `web`.

---

## 4. Required Environment Variables (Both `web` and `worker`)

Generate strong secrets locally before pasting into Northflank:

```bash
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('ANDROID_SYNC_SECRET=' + require('crypto').randomBytes(24).toString('hex'))"
```

Set these variables in a shared Northflank **Secret Group** linked to both `web` and `worker`:

| Variable | Value / Example | Notes |
| --- | --- | --- |
| `NODE_ENV` | `production` | Enforces strict security & production checks |
| `PORT` | `4000` | Public HTTP port for `web` |
| `MONGODB_URI` | `<from Northflank MongoDB addon>` | Read/write URI for the app database |
| `JWT_SECRET` | `<64-char hex>` | Minimum 32 chars |
| `ANDROID_SYNC_SECRET` | `<48-char hex>` | Minimum 16 chars |
| `FRONTEND_URL` | `https://<your-northflank-domain>` | Exact origin, no trailing slash, no `*` |
| `BACKEND_URL` | `https://<your-northflank-domain>` | Same origin when `SERVE_FRONTEND=true` |
| `SERVE_FRONTEND` | `true` | Serves `frontend/dist` + PWA from Express |
| `TRUST_PROXY` | `1` | Correctly resolves client IP behind Northflank proxy |
| `QUEUE_DRIVER` | `mongo` | Strict FIFO MongoDB queue (no Redis needed) |
| `WORKER_CONCURRENCY` | `1` | Strict 1-by-1 FIFO execution |
| `QUEUE_POLL_MS` | `1500` | Poll interval when queue is idle |
| `STALE_LOCK_MS` | `600000` | 10-minute crash/restart lock recovery |
| `STORAGE_PROVIDER` | `s3` | Direct presigned B2 uploads/downloads |
| `STORAGE_BUCKET` | `<your-b2-bucket-name>` | Private Backblaze B2 bucket |
| `STORAGE_ENDPOINT` | `https://s3.<region>.backblazeb2.com` | e.g. `https://s3.us-west-004.backblazeb2.com` |
| `STORAGE_REGION` | `<region>` | e.g. `us-west-004` |
| `STORAGE_ACCESS_KEY` | `<b2-key-id>` | Application Key ID scoped to the bucket |
| `STORAGE_SECRET_KEY` | `<b2-application-key>` | Application Key secret |
| `AI_MODE` | `gemini` | Required in production |
| `GEMINI_API_KEY` | `<your-gemini-api-key>` | Google AI Studio key |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Low-cost model for text analysis & translation |
| `GEMINI_TRANSCRIBE_MODEL` | `gemini-3.5-flash` *(optional)* | Stronger Flash model for Call 1 verbatim audio transcription (defaults to `GEMINI_MODEL`) |
| `GEMINI_THINKING_BUDGET` | `0` | Disables reasoning output tokens where supported |
| `MIN_AI_DURATION_SEC` | `10` | Skips Gemini on short/unanswered calls (<10s) |
| `AUDIO_RETENTION_DAYS` | `30` | Days before raw B2 audio is pruned (transcripts kept) |
| `DELETE_AUDIO_ON_SUCCESS` | `false` | Set `true` to delete raw B2 audio right after completion |
| `ALLOW_REGISTRATION` | `true` | Set to `false` after creating the first admin account |

---

## 5. Backblaze B2 Bucket CORS Rules

To allow browsers and the PWA to upload directly via presigned `PUT` URLs and stream playback via presigned `GET` URLs without routing audio bytes through the Node server, configure CORS on your **private** Backblaze B2 bucket (replace `https://<your-northflank-domain>` with your actual `FRONTEND_URL`):

```json
[
  {
    "corsRuleName": "voice-insights-direct-upload-and-playback",
    "allowedOrigins": [
      "https://<your-northflank-domain>"
    ],
    "allowedOperations": [
      "s3_put",
      "s3_get",
      "s3_head"
    ],
    "allowedHeaders": [
      "content-type",
      "content-length",
      "range"
    ],
    "exposeHeaders": [
      "ETag",
      "Content-Length",
      "Content-Range",
      "Accept-Ranges"
    ],
    "maxAgeSeconds": 3600
  }
]
```

> **Tip:** On Backblaze B2's free 10 GB tier, keep `AUDIO_RETENTION_DAYS=7` to `30` (or `DELETE_AUDIO_ON_SUCCESS=true`). The worker automatically deletes expired B2 objects hourly while preserving transcripts, summaries, scores, and translations in MongoDB indefinitely.
