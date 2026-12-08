import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Types } from 'mongoose';
import { parseFile } from 'music-metadata';
import { env } from '../config/env.js';
import { AIAnalysis, Organization, Recording, Summary, Template, Transcript, Translation, User, UserGroup } from '../models/index.js';
import { storage } from './storage/index.js';
import { AiError } from './ai/provider.js';
import { classifyError, scrubErrorText } from './ai/retry.js';
import { estimateCostUsd } from './ai/index.js';
import { formatCompactTranscript, transcribe } from './ai/transcriptionService.js';
import { translateSegments } from './ai/translationService.js';
import { analyzeCall, deriveHeadline } from './ai/analysisServices.js';
import { MIME_BY_KIND, detectAudioKind } from '../utils/audio.js';
import { enhanceAudioForTranscription } from '../utils/audioEnhance.js';
import { notifyProcessingExhausted } from './notificationService.js';
import { logger } from '../utils/logger.js';

type Stage = 'transcription_completed' | 'translation_completed' | 'analysis_completed' | 'completed';
const setStatus = (id: unknown, status: Stage | 'processing' | 'pending', lastStage?: string) =>
  Recording.updateOne({ _id: id }, { status, $unset: { error: '' }, ...(lastStage ? { 'processing.lastStage': lastStage } : {}) });

export async function pruneRecordingAudio(recId: unknown, storageKey: string): Promise<void> {
  await storage().delete(storageKey).catch((e) => logger.warn({ err: (e as Error).message, recId: String(recId) }, 'storage delete failed'));
  await Recording.updateOne({ _id: recId }, { $unset: { storageKey: '' }, $set: { audioDeletedAt: new Date() } });
}

async function resolveEnhancement(rec: { organizationId: Types.ObjectId; userId: Types.ObjectId; templateId?: Types.ObjectId | null }): Promise<string | undefined> {
  const orgId = rec.organizationId;
  let tpl = rec.templateId ? await Template.findOne({ _id: rec.templateId, organizationId: orgId, status: 'active' }).lean() : null;
  if (!tpl) {
    const user = await User.findById(rec.userId).lean();
    const group = user?.groupId ? await UserGroup.findOne({ _id: user.groupId, organizationId: orgId }).lean() : null;
    if (group?.templateId) tpl = await Template.findOne({ _id: group.templateId, organizationId: orgId, status: 'active' }).lean();
  }
  tpl ??= await Template.findOne({ organizationId: orgId, isDefault: true, status: 'active' }).lean();
  return tpl?.instructions || undefined;
}

/** Validates the downloaded file by signature, size and duration before it is ever sent to an AI provider. */
export async function validateAudioFile(file: string): Promise<{ mimeType: string; duration?: number }> {
  const st = await stat(file);
  if (st.size > env().MAX_UPLOAD_MB * 1024 * 1024) throw new AiError('Recording exceeds the maximum allowed size', false, 'too_large');
  const sampleSize = Math.min(st.size, 65536);
  const fh = await open(file, 'r');
  const head = Buffer.alloc(sampleSize);
  const { bytesRead } = await fh.read(head, 0, sampleSize, 0); await fh.close();
  const kind = await detectAudioKind(head.subarray(0, bytesRead));
  if (!kind) throw new AiError('File is not a supported audio format', false, 'bad_audio');
  let duration: number | undefined;
  try { duration = (await parseFile(file, { duration: true })).format.duration; } catch { /* some containers have no duration header */ }
  // Never silently truncate: recordings above the configured limit are rejected with a clear message.
  if (duration && duration > env().MAX_DURATION_MIN * 60) throw new AiError(`Recording is longer than the ${env().MAX_DURATION_MIN} minute limit`, false, 'too_long');
  return { mimeType: MIME_BY_KIND[kind], duration };
}

/**
 * Idempotent stage machine: uploaded/pending -> processing -> transcription_completed -> translation_completed
 * -> analysis_completed -> completed (or failed). Every stage skips work that is already stored, so retries and
 * duplicate deliveries never pay for the same AI call twice.
 */
export async function processRecording(recordingId: string, opts: { isLastAttempt?: boolean } = {}): Promise<'done' | 'skipped'> {
  const rec = await Recording.findById(recordingId);
  if (!rec || rec.deletedAt) return 'skipped';
  if (rec.status === 'completed') return 'skipped';
  const orgId = rec.organizationId;
  await Recording.updateOne({ _id: rec._id }, { status: 'processing', $unset: { error: '' }, 'processing.startedAt': new Date(), $inc: { 'processing.attempts': 1 } });
  let tmp: string | undefined;
  try {
    const [org, existingTranscript] = await Promise.all([
      Organization.findById(orgId).lean(),
      Transcript.findOne({ recordingId: rec._id }),
    ]);
    const effectiveMinSec = org?.settings?.minAiDurationSec ?? env().MIN_AI_DURATION_SEC;

    let transcript = existingTranscript;
    if (!transcript) {
      if (!rec.storageKey) throw new AiError('Recording has no audio and no transcript', false, 'no_input');
      tmp = await mkdtemp(path.join(tmpdir(), 'rec-'));
      const file = path.join(tmp, 'audio.bin');
      await storage().downloadToFile(rec.storageKey, file);
      const meta = await validateAudioFile(file);
      if (meta.duration !== undefined && !rec.duration) rec.duration = Math.round(meta.duration);

      if (meta.duration !== undefined && effectiveMinSec > 0 && meta.duration < effectiveMinSec) {
        const roundedDur = Math.round(meta.duration);
        await Recording.updateOne(
          { _id: rec._id },
          {
            status: 'completed',
            duration: rec.duration ?? roundedDur,
            $unset: { error: '', 'processing.nextRetryAt': '' },
            'processing.completedAt': new Date(),
            'processing.lastStage': 'skipped_short',
            'processing.retryExhausted': false,
          },
        );
        if (env().DELETE_AUDIO_ON_SUCCESS && rec.storageKey) {
          await pruneRecordingAudio(rec._id, rec.storageKey);
        }
        return 'skipped';
      }

      const aiAudio = await enhanceAudioForTranscription(file, meta.mimeType, tmp!);
      const t = await transcribe({ path: aiAudio.path, mimeType: aiAudio.mimeType });
      transcript = await Transcript.findOneAndUpdate(
        { recordingId: rec._id },
        { $setOnInsert: { recordingId: rec._id, organizationId: orgId, originalLanguage: t.language, fullText: t.fullText, segments: t.segments, speakers: t.speakers, timestampsAvailable: t.timestampsAvailable, model: t.model, usage: t.usage } },
        { upsert: true, new: true },
      );
      await Recording.updateOne({ _id: rec._id }, { language: t.language, duration: rec.duration });
    }
    await setStatus(rec._id, 'transcription_completed', 'transcription');

    const [enhancement, hasSum, hasAna] = await Promise.all([
      resolveEnhancement(rec),
      Summary.exists({ recordingId: rec._id }),
      AIAnalysis.exists({ recordingId: rec._id }),
    ]);
    const target = org?.settings?.defaultTranslationLanguage;
    const needsTr = Boolean(target && target !== transcript!.originalLanguage && !(await Translation.exists({ recordingId: rec._id, targetLanguage: target })));
    const text = transcript!.fullText ?? '';
    const compactTranscript = formatCompactTranscript(transcript!.segments, text);

    // Run optional translation and the single combined analysis call concurrently.
    await Promise.all([
      needsTr ? (async () => {
        const tr = await translateSegments(transcript!.segments.map((s) => ({ start: s.start ?? undefined, end: s.end ?? undefined, speakerId: s.speakerId ?? undefined, text: s.text })), transcript!.originalLanguage ?? '', target!);
        await Translation.updateOne({ recordingId: rec._id, targetLanguage: target }, { $setOnInsert: { organizationId: orgId, sourceLanguage: transcript!.originalLanguage, translatedText: tr.translatedText, translatedSegments: tr.translatedSegments, model: tr.model, usage: tr.usage } }, { upsert: true });
      })() : Promise.resolve(),
      (!hasSum || !hasAna) ? (async () => {
        const res = await analyzeCall(compactTranscript, enhancement);
        const usage = { inputTokens: res.usage.inputTokens ?? 0, outputTokens: res.usage.outputTokens ?? 0 };
        if (!hasSum) {
          const s = res.data.summary;
          await Summary.updateOne(
            { recordingId: rec._id },
            {
              $setOnInsert: {
                organizationId: orgId,
                overview: s.overview,
                keyPoints: s.key_points,
                customerRequirements: s.customer_requirements,
                decisions: s.decisions,
                actionItems: s.action_items,
                followUpSuggestions: s.follow_up_suggestions,
                importantEvents: s.important_events,
                outcome: s.outcome,
                keyHighlights: s.key_highlights,
                keywords: s.keywords,
                model: res.model,
                // Token usage for the combined call is recorded once on AIAnalysis (unless AIAnalysis already existed).
                usage: hasAna ? usage : { inputTokens: 0, outputTokens: 0 },
              },
            },
            { upsert: true },
          );
        }
        if (!hasAna) {
          const ins = res.data.insights;
          const headline = deriveHeadline(res.scores, res.data.performance.headline);
          await AIAnalysis.updateOne(
            { recordingId: rec._id },
            {
              $setOnInsert: {
                organizationId: orgId,
                sentiment: ins.sentiment,
                customerIntent: ins.customer_intent,
                topics: ins.topics,
                customerConcerns: ins.customer_concerns,
                urgency: ins.urgency,
                resolutionStatus: ins.resolution_status,
                recommendations: ins.recommended_actions,
                riskIndicators: ins.risk_indicators,
                callType: ins.call_type,
                performanceScores: res.scores,
                headline,
                model: res.model,
                mock: res.mock,
                usage: { ...usage, estimatedCostUsd: estimateCostUsd(usage) },
              },
            },
            { upsert: true },
          );
          await Recording.updateOne({ _id: rec._id }, { sentiment: ins.sentiment, scores: headline });
        }
      })() : Promise.resolve(),
    ]);
    await setStatus(rec._id, 'analysis_completed', 'analysis');
    await Recording.updateOne(
      { _id: rec._id },
      { status: 'completed', $unset: { error: '', 'processing.nextRetryAt': '' }, 'processing.completedAt': new Date(), 'processing.lastStage': 'completed', 'processing.retryExhausted': false },
    );
    if (env().DELETE_AUDIO_ON_SUCCESS && rec.storageKey) {
      await pruneRecordingAudio(rec._id, rec.storageKey);
    }
    return 'done';
  } catch (e) {
    const err = classifyError(e);
    const root = (e instanceof AiError && e.cause !== undefined ? e.cause : e) as {
      name?: string; code?: string | number; status?: number; statusCode?: number;
      message?: string; stack?: string; $metadata?: { httpStatusCode?: number };
      cause?: { name?: string; code?: string | number; message?: string };
    } | undefined;
    const rawMsg = scrubErrorText(root?.message ?? (typeof root === 'string' ? root : '')).slice(0, 300);
    const rawCause = scrubErrorText(root?.cause?.message ?? '').slice(0, 200);
    const rawStack = scrubErrorText(root?.stack ?? '').split('\n').slice(0, 4).join(' | ').slice(0, 400);
    logger.warn(
      {
        recordingId,
        code: err.code,
        transient: err.transient,
        rawName: root?.name,
        rawCode: root?.code ?? root?.cause?.code,
        httpStatus: root?.status ?? root?.statusCode ?? root?.$metadata?.httpStatusCode,
        rawMsg: rawMsg || undefined,
        rawCause: rawCause || undefined,
        rawStack: err.code === 'unknown' ? rawStack || undefined : undefined,
      },
      'processing error',
    );
    const final = !err.transient || opts.isLastAttempt;
    if (!final) {
      await Recording.updateOne({ _id: rec._id }, { status: 'pending', error: err.message.slice(0, 480) });
      throw err;
    }
    const orgCfg = await Organization.findById(orgId).select('settings.queue settings.notifyOnFailure').lean();
    const maxAutoRetries = orgCfg?.settings?.queue?.autoRetryMax ?? 5;
    const retryIntervalSec = orgCfg?.settings?.queue?.autoRetryIntervalSec ?? 300;
    const autoRetries = rec.processing?.autoRetries ?? 0;
    if (autoRetries < maxAutoRetries) {
      await Recording.updateOne(
        { _id: rec._id },
        {
          status: 'failed',
          error: err.message.slice(0, 480),
          'processing.retryExhausted': false,
          'processing.nextRetryAt': new Date(Date.now() + retryIntervalSec * 1000),
        },
      );
    } else {
      await Recording.updateOne(
        { _id: rec._id },
        {
          status: 'failed',
          error: err.message.slice(0, 480),
          'processing.retryExhausted': true,
          $unset: { 'processing.nextRetryAt': '' },
        },
      );
      await notifyProcessingExhausted({
        organizationId: orgId,
        userId: rec.userId,
        recordingId: rec._id,
        filename: rec.filename,
        contactName: rec.contactName,
        attempts: autoRetries,
        error: err.message,
        notifyAdmins: orgCfg?.settings?.notifyOnFailure !== false,
      }).catch((ne) => logger.warn({ err: (ne as Error).message }, 'failure notification error'));
    }
    throw err;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }); // temp audio removed on success AND failure
  }
}
