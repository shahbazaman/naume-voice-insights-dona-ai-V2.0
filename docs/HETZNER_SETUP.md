# Hetzner All-in-One Migration & Hybrid Whisper Guide

Run everything on **one Hetzner Cloud server (`CX43` or `CX53`)**:
`Caddy (HTTPS)` + `web` + `worker` + `mongo:7` (160 GB+ NVMe) + `speaches` CPU (`int8`) for Whisper Call 1 STT + `gemini-3.1-flash-lite` for Call 2 analysis & on-demand translation.

> **Important Safety Rule:** Do **not** connect Hetzner to Northflank's MongoDB while Northflank is still running — two active workers polling one MongoDB queue will conflict. Hetzner runs its own internal `mongo:7`, so your Northflank setup stays 100% untouched until you are ready to switch over.

---

## Phase 1: 2-Hour Speed & Accuracy Benchmark (`CX43` ~ ₹6)

Before migrating anything, test whether `CX43` (`8 vCPU`, `16 GB RAM`) finishes a **10-minute call in `<= 150 seconds` (`>= 4x` real-time)**.

### 1.1 Sign Up on Hetzner (India Rules)
1. Open **https://console.hetzner.cloud** from your normal Indian home/office internet (**VPN OFF**).
2. Register using your **exact legal name** and a **physical bank credit card** (avoid virtual/prepaid cards).
3. Keep your **Passport** handy in case Hetzner requests ID verification or a **€20 (~₹2,095)** prepayment deposit (credited directly to your Hetzner balance).

### 1.2 Create Firewall (`voice-insights-fw`)
In Hetzner Cloud Console → select your project → left sidebar **Firewalls** → **Create Firewall**:
* **Inbound rules** (Allow):
  * `TCP` port `22` (SSH — later restrict to your IP if static)
  * `TCP` port `80` (HTTP redirect for Let's Encrypt)
  * `TCP` port `443` (HTTPS web app + mobile/browser)
  * *Do NOT open ports `27017` (MongoDB), `4000` (Express), or `8000` (Speaches) publicly.*

### 1.3 Create Server (`CX43`)
Left sidebar **Servers** → **Create Server**:
* **Location:** `Falkenstein` (`fsn1`) or `Nuremberg` (`nbg1`), Germany
* **Image:** `Ubuntu 24.04`
* **Type:** `Shared vCPU` → **`CX43`** (`8 vCPU`, `16 GB RAM`, `160 GB NVMe`, `€15.99/mo` = `€0.0256/hr`)
* **Networking:** **Public IPv4 ON** (`+€0.50/mo`), IPv6 ON
* **Firewalls:** Select `voice-insights-fw`
* **Backups:** **OFF**
* Click **Create & Buy Now** and copy the server's **IPv4 address** (`YOUR_SERVER_IP`).

### 1.4 Run the 10-Minute Call Benchmark (on Ubuntu SSH/Console)
Open Hetzner **Console** (top-right `>_` icon) or SSH (`ssh root@YOUR_SERVER_IP`):

```bash
curl -fsSL https://get.docker.com | sh

docker run -d --name speaches-test \
  -p 127.0.0.1:8000:8000 \
  -e WHISPER__INFERENCE_DEVICE=cpu \
  -e WHISPER__COMPUTE_TYPE=int8 \
  -e WHISPER__CPU_THREADS=8 \
  -e WHISPER__MODEL=deepdml/faster-whisper-large-v3-turbo-ct2 \
  -e API_KEY=test-secret-123 \
  ghcr.io/speaches-ai/speaches:latest-cpu
```

Verify health, preload the model, and benchmark 1 real 10-minute Malayalam `.wav` recording (`/root/sample.wav`):

```bash
curl http://127.0.0.1:8000/health

curl -X POST "http://127.0.0.1:8000/v1/models/deepdml/faster-whisper-large-v3-turbo-ct2" \
  -H "Authorization: Bearer test-secret-123"

apt-get update && apt-get install -y ffmpeg
ffmpeg -y -i /root/sample.wav -ac 1 -ar 16000 /root/sample_16k.wav

time curl -sS -X POST "http://127.0.0.1:8000/v1/audio/transcriptions" \
  -H "Authorization: Bearer test-secret-123" \
  -F "file=@/root/sample_16k.wav" \
  -F "model=deepdml/faster-whisper-large-v3-turbo-ct2" \
  -F "response_format=verbose_json" \
  -F "temperature=0" > /root/out.json

head -c 1500 /root/out.json
```

* **Pass criterion:** `real <= 2m30s` (`150s`) and clean Malayalam/English text.
* **If `> 160s`:** Either test `Systran/faster-whisper-medium` or use Hetzner's **1-click Resize → `CX53` (`16 vCPU`, `€29.99/mo`)** (turn off server → Rescale → `CX53` CPU-only).
* Clean up the standalone test container before Phase 2:

```bash
docker rm -f speaches-test
```

---

## Phase 2: Full Production Stack on Hetzner (Side-by-Side First)

### 2.1 Clone Repo & Configure `.env` on the Hetzner Server

```bash
git clone https://github.com/shahbazaman/naume-voice-insights-dona-ai-V2.0.git /opt/voice-insights
cd /opt/voice-insights/deploy/hetzner
cp hetzner.env.example .env
openssl rand -hex 32   # run twice to generate JWT_SECRET & ANDROID_SYNC_SECRET & WHISPER_API_KEY
nano .env
```

In `.env`:
* Set `APP_DOMAIN`, `FRONTEND_URL`, `BACKEND_URL` using your domain OR `YOUR_SERVER_IP.sslip.io` (instant free HTTPS via Caddy).
* Paste your `STORAGE_BUCKET`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_ENDPOINT`, `STORAGE_REGION`, and `GEMINI_API_KEY` from Northflank.
* Keep `WHISPER_FALLBACK_TO_GEMINI=false`, `GEMINI_MODEL=gemini-3.1-flash-lite`, `GEMINI_THINKING_BUDGET=0`, `MIN_AI_DURATION_SEC=10`, `DB_MAX_MB=0`.

### 2.2 Start the Full Stack

```bash
cd /opt/voice-insights/deploy/hetzner
docker compose -f docker-compose.hetzner.yml up -d --build
```

Preload the Whisper model into the persistent volume (one time):

```bash
source .env
curl -X POST "http://127.0.0.1:8000/v1/models/${WHISPER_MODEL}" \
  -H "Authorization: Bearer ${WHISPER_API_KEY}"
```

Check logs:

```bash
docker compose -f docker-compose.hetzner.yml logs -f caddy web worker
```

### 2.3 Allow Browser Audio Upload & Playback in Backblaze B2 CORS
Keep Northflank's URL in `allowedOrigins` while testing side-by-side — just **add** your new Hetzner HTTPS URL (`https://YOUR_SERVER_IP.sslip.io` or `https://calls.yourdomain.com`) to `allowedOrigins` on bucket `naume-voice-insights-audio` in Backblaze B2 (`s3_head`, `s3_put`, `s3_get`).

### 2.4 Verify & Final Cutover
1. Open `https://YOUR_SERVER_IP.sslip.io` in desktop and mobile browsers, register the admin user (`ALLOW_REGISTRATION=true` for first setup, then set `false` and `docker compose -f docker-compose.hetzner.yml up -d web`), upload a test call, verify playback + Whisper transcript + Gemini Call 2 insights.
2. When ready to switch staff over from Northflank:
   * Export Northflank MongoDB once (`mongodump`) and restore (`mongorestore --archive`) into Hetzner's `mongo` container (`docker compose -f docker-compose.hetzner.yml exec -T mongo mongorestore --archive < dump.archive`).
   * **Pause** (don't delete immediately) your Northflank `web` + `worker` services so you have a 1-click fallback if ever needed.
