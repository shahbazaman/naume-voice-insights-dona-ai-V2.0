import { Schema, model, type InferSchemaType } from 'mongoose';
import { env } from '../config/env.js';

const envDefault = <T>(fn: () => T, fallback: T) => () => {
  try { return fn(); } catch { return fallback; }
};

const orgSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    subscriptionPlan: { type: String, default: 'trial' },
    trialEndsAt: { type: Date },
    seats: { type: Number, default: 5 },
    profile: {
      addressLine1: String, addressLine2: String, city: String, state: String, zip: String,
      country: String, email: String, contactNumber: String, taxId: String, timezone: { type: String, default: 'UTC' },
    },
    settings: {
      demoMode: { type: Boolean, default: false },
      queue: {
        maxPerMin: { type: Number, default: 6, min: 1, max: 120 },
        intervalSec: { type: Number, default: 10, min: 1, max: 3600 },
        maxRetries: { type: Number, default: 3, min: 0, max: 10 },
        autoRetryMax: { type: Number, default: 5, min: 0, max: 20 },
        autoRetryIntervalSec: { type: Number, default: 300, min: 30, max: 86400 },
      },
      defaultTranslationLanguage: { type: String, default: '' }, // '' = no automatic translation
      preferredLanguages: { type: [String], default: ['en', 'ml', 'hi', 'ta', 'te', 'kn', 'ar'] },
      retentionDays: { type: Number, default: envDefault(() => env().AUDIO_RETENTION_DAYS, 30), min: 1, max: 3650 },
      minAiDurationSec: { type: Number, default: envDefault(() => env().MIN_AI_DURATION_SEC, 10), min: 0, max: 600 },
      notifyOnFailure: { type: Boolean, default: true },
      aiTokenBudget: { type: Number, min: 0 },
    },
  },
  { timestamps: true },
);
export type OrganizationDoc = InferSchemaType<typeof orgSchema>;
export const Organization = model('Organization', orgSchema);
