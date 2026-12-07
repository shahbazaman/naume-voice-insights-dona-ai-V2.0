import { Schema, model, type InferSchemaType, Types } from 'mongoose';

export const RECORDING_STATUSES = [
  'uploaded', 'pending', 'processing', 'transcription_completed',
  'translation_completed', 'analysis_completed', 'completed', 'failed',
] as const;
export type RecordingStatus = (typeof RECORDING_STATUSES)[number];

const recordingSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deviceId: { type: Schema.Types.ObjectId, ref: 'Device', index: true },
    source: { type: String, enum: ['upload', 'android', 'integration'], required: true },
    filename: { type: String, required: true, maxlength: 200 },
    mimeType: { type: String },
    fileSize: { type: Number, min: 0 },
    duration: { type: Number, min: 0 }, // seconds
    storageKey: { type: String, unique: true, sparse: true },
    checksum: { type: String, index: true }, // sha256 of the audio
    language: { type: String },
    status: { type: String, enum: RECORDING_STATUSES, default: 'uploaded', index: true },
    error: { type: String, maxlength: 500 },
    // call metadata shown in the reference "Call Log"
    agentName: { type: String, trim: true, maxlength: 120, index: true },
    contactName: { type: String, trim: true, maxlength: 120 },
    phoneNumber: { type: String, trim: true, maxlength: 40 },
    direction: { type: String, enum: ['in', 'out'], default: 'out' },
    callDate: { type: Date, default: Date.now, index: true },
    callStatus: { type: String, maxlength: 40 },
    templateId: { type: Schema.Types.ObjectId, ref: 'Template' },
    consentConfirmed: { type: Boolean, default: false },
    // denormalised analysis summary so the Call Log needs no joins
    sentiment: { type: String, enum: ['positive', 'neutral', 'negative'] },
    scores: {
      professional: { type: Number, min: 0, max: 100 },
      happiness: { type: Number, min: 0, max: 100 },
      service: { type: Number, min: 0, max: 100 },
    },
    processing: {
      attempts: { type: Number, default: 0 },
      autoRetries: { type: Number, default: 0 },
      nextRetryAt: Date,
      lastRetryAt: Date,
      retryExhausted: { type: Boolean, default: false },
      startedAt: Date,
      completedAt: Date,
      lastStage: String,
    },
    retainUntil: { type: Date, index: true },
    audioDeletedAt: { type: Date },
    deletedAt: { type: Date },
  },
  { timestamps: true },
);
// Duplicate detection: same audio in the same organization only once (soft-deleted rows excluded).
recordingSchema.index({ organizationId: 1, checksum: 1 }, { unique: true, partialFilterExpression: { checksum: { $type: 'string' }, deletedAt: { $exists: false } } });
recordingSchema.index({ organizationId: 1, callDate: -1 });
recordingSchema.index({ status: 1, 'processing.retryExhausted': 1, 'processing.nextRetryAt': 1 });
export type RecordingDoc = InferSchemaType<typeof recordingSchema> & { _id: Types.ObjectId };
export const Recording = model('Recording', recordingSchema);
