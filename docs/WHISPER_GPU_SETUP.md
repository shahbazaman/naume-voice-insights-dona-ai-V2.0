# Whisper Cloud GPU Hybrid Setup (Call 1 Free STT + Call 2 Gemini Text-Only)

This setup routes **Call 1 (Audio Transcription)** to your own `faster-whisper` GPU container (**₹0/minute** API fees) while keeping **Call 2 (Summary, Insights, Professional/Happiness/Service Scores)** and optional translation on `gemini-3.1-flash-lite` text-only (~₹2,337/month for 14,040 calls).

## 1. Launch Whisper on a Cloud GPU VPS (Recommended: Vast.ai or RunPod)
Rent a budget NVIDIA GPU instance (**RTX 3060 12 GB** or **RTX 4060 8 GB**, ~\$0.06–\$0.10/hr) with Docker and NVIDIA runtime, open TCP port `8000` (protected by a strong API key + HTTPS reverse proxy/tunnel), and start Speaches / `faster-whisper-server`:

```bash
docker run -d --gpus all --restart unless-stopped \
  -p 8000:8000 \
  -e WHISPER__MODEL=Systran/faster-whisper-large-v3 \
  -e API_KEY="your-long-random-whisper-secret" \
  ghcr.io/speaches-ai/speaches:latest-cuda
```

> **Security:** Put HTTPS in front (e.g. Cloudflare Tunnel or Caddy TLS) so audio and `WHISPER_API_KEY` are always encrypted in transit.

## 2. Enable Hybrid Mode in Northflank (`app-env`)
Add these variables to Northflank `app-env` → **Save** → **Restart** `web` and `worker`:

| Variable | Value |
| --- | --- |
| `WHISPER_URL` | `https://whisper.yourdomain.com` *(or full `/v1/audio/transcriptions` URL)* |
| `WHISPER_API_KEY` | `<your-long-random-whisper-secret>` |
| `WHISPER_MODEL` | `Systran/faster-whisper-large-v3` |
| `WHISPER_FALLBACK_TO_GEMINI` | `false` *(keeps brief GPU restarts in retry queue instead of billing Gemini audio)* |
| `GEMINI_MODEL` | `gemini-3.1-flash-lite` *(used for text-only Call 2 analysis & translation)* |
| `AUDIO_DENOISE_ENABLED` | `true` *(feeds clean 16 kHz mono FLAC directly into Whisper)* |
| `AUDIO_TRIM_SILENCE` | `true` |

## 3. Cost-Safety Guard
- With `WHISPER_FALLBACK_TO_GEMINI=false` (default), if your GPU server restarts temporarily, jobs stay `pending` in MongoDB's FIFO queue and auto-retry without silently triggering per-minute Gemini audio charges.
- Leave `WHISPER_URL` blank anytime to run 100% on Gemini directly.
