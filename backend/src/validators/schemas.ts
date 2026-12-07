import { z } from 'zod';
import { email, langCode, objectId, pagination, password } from './common.js';
import { PRIVILEGE_KEYS } from '../utils/privileges.js';

export const registerBody = z.strictObject({
  organizationName: z.string().trim().min(2).max(120),
  name: z.string().trim().min(1).max(120),
  email, password, acceptTerms: z.literal(true, { error: 'You must accept the terms and privacy policy' }),
});
export const loginBody = z.strictObject({ email, password: z.string().min(1).max(128) });
export const forgotBody = z.strictObject({ email });
export const resetBody = z.strictObject({ token: z.string().min(20).max(200), password });
export const changePasswordBody = z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: password });
export const profileBody = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(), phone: z.string().trim().max(40).optional(),
});

export const uploadUrlBody = z.strictObject({
  filename: z.string().trim().min(1).max(200),
  mimeType: z.string().trim().min(3).max(100),
  fileSize: z.number().int().positive(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/i, 'sha-256 hex digest required').transform((s) => s.toLowerCase()),
  duration: z.number().nonnegative().max(60 * 60 * 24).optional(),
  agentName: z.string().trim().max(120).optional(),
  contactName: z.string().trim().max(120).optional(),
  phoneNumber: z.string().trim().max(40).optional(),
  direction: z.enum(['in', 'out']).optional(),
  callDate: z.coerce.date().optional(),
  consentConfirmed: z.literal(true, { error: 'You must confirm you are authorized to upload this recording' }),
});
export const completeUploadBody = z.strictObject({ recordingId: objectId });

export const recordingsQuery = pagination.extend({
  q: z.string().trim().max(100).optional(),
  agent: z.string().trim().max(120).optional(),
  status: z.enum(['uploaded', 'pending', 'processing', 'transcription_completed', 'translation_completed', 'analysis_completed', 'completed', 'failed']).optional(),
  sentiment: z.enum(['positive', 'neutral', 'negative']).optional(),
  direction: z.enum(['in', 'out']).optional(),
  language: z.string().max(10).optional(),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(),
  sort: z.enum(['callDate', 'duration', 'createdAt']).default('callDate'),
  order: z.enum(['asc', 'desc']).default('desc'),
});
export const translateBody = z.strictObject({ targetLanguage: langCode, regenerate: z.boolean().optional() });
export const transcriptEditBody = z.strictObject({
  segments: z.array(z.strictObject({ start: z.number().optional(), end: z.number().optional(), speakerId: z.string().max(20).optional(), text: z.string().max(5000) })).max(5000).optional(),
  speakers: z.array(z.strictObject({ id: z.string().max(20), label: z.string().trim().min(1).max(60) })).max(20).optional(),
});
export const scoreReviewBody = z.strictObject({
  professional: z.number().min(0).max(100).optional(), happiness: z.number().min(0).max(100).optional(), service: z.number().min(0).max(100).optional(),
});

export const dashboardQuery = z.object({
  period: z.enum(['all', 'today', 'yesterday', '7d', '30d', 'custom']).default('all'),
  from: z.coerce.date().optional(), to: z.coerce.date().optional(), agent: z.string().trim().max(120).optional(),
});

export const templateBody = z.strictObject({
  name: z.string().trim().min(1).max(120), description: z.string().max(400).default(''),
  instructions: z.string().max(20000).default(''), isDefault: z.boolean().default(false), status: z.enum(['active', 'inactive']).default('active'),
});
export const groupBody = z.strictObject({
  name: z.string().trim().min(1).max(120), description: z.string().max(400).default(''),
  templateId: objectId.nullable().optional(), status: z.enum(['active', 'inactive']).default('active'),
});
export const integrationBody = z.strictObject({
  name: z.string().trim().min(1).max(120), clientId: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{1,60}$/).optional(),
  description: z.string().max(400).default(''),
});
export const apiKeyBody = z.strictObject({ name: z.string().trim().min(1).max(120) });

export const createUserBody = z.strictObject({
  email, name: z.string().trim().max(120).optional(), role: z.enum(['admin', 'member']).default('member'),
  mode: z.enum(['invite', 'password']).default('invite'), password: password.optional(),
  mustChangePassword: z.boolean().optional(), agentName: z.string().trim().max(120).optional(),
  groupId: objectId.nullable().optional(), licenceId: objectId.optional(),
}).refine((v) => v.mode !== 'password' || !!v.password, { message: 'password required', path: ['password'] });
export const tempPasswordBody = z.strictObject({
  password, mustChangePassword: z.boolean().default(true),
});
export const updateUserBody = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(), role: z.enum(['admin', 'member']).optional(),
  status: z.enum(['active', 'disabled']).optional(), agentName: z.string().trim().max(120).optional(),
  groupId: objectId.nullable().optional(),
});
export const privilegesBody = z.strictObject({ privileges: z.array(z.enum(PRIVILEGE_KEYS as [string, ...string[]])).max(50) });

export const settingsBody = z.strictObject({
  demoMode: z.boolean().optional(),
  queue: z.strictObject({
    maxPerMin: z.number().int().min(1).max(120),
    intervalSec: z.number().int().min(1).max(3600),
    maxRetries: z.number().int().min(0).max(10),
    autoRetryMax: z.number().int().min(0).max(20).optional(),
    autoRetryIntervalSec: z.number().int().min(30).max(86400).optional(),
  }).optional(),
  defaultTranslationLanguage: z.union([langCode, z.literal('')]).optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  minAiDurationSec: z.number().int().min(0).max(600).optional(),
  notifyOnFailure: z.boolean().optional(),
  aiTokenBudget: z.number().int().min(0).max(1_000_000_000_000).nullable().optional(),
});
export const orgProfileBody = z.strictObject({
  name: z.string().trim().min(2).max(120).optional(),
  addressLine1: z.string().max(200).optional(), addressLine2: z.string().max(200).optional(), city: z.string().max(100).optional(),
  state: z.string().max(100).optional(), zip: z.string().max(20).optional(), country: z.string().max(100).optional(),
  email: z.union([email, z.literal('')]).optional(), contactNumber: z.string().max(40).optional(), taxId: z.string().max(60).optional(),
  timezone: z.string().max(60).optional(),
});

export const deviceRegisterBody = z.strictObject({
  deviceName: z.string().trim().min(1).max(120), manufacturer: z.string().max(60).optional(), androidVersion: z.string().max(20).optional(),
  licenceCode: z.string().max(40).optional(),
});
export const syncInitBody = uploadUrlBody.omit({ consentConfirmed: true }).extend({ consentConfirmed: z.literal(true) });
export const integrationCallBody = z.object({
  agent: z.string().max(120).optional(), contact: z.string().max(120).optional(), phone: z.string().max(40).optional(),
  direction: z.enum(['in', 'out']).optional(), duration: z.number().nonnegative().optional(), date: z.coerce.date().optional(),
  transcript: z.string().max(200_000).optional(), externalId: z.string().max(120).optional(),
});
