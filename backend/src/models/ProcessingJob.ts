import { Schema, model } from 'mongoose';

export const processingJobSchema = new Schema({
  organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
  recordingId: { type: Schema.Types.ObjectId, ref: 'Recording', required: true, index: true },
  jobType: { type: String, enum: ['process', 'translate'], default: 'process' },
  idempotencyKey: { type: String, required: true, unique: true },
  status: { type: String, enum: ['pending', 'processing', 'completed', 'failed', 'cancelled'], default: 'pending', index: true },
  attempts: { type: Number, default: 0 },
  nextRunAt: { type: Date, default: Date.now, index: true },
  lockedAt: { type: Date },
  workerId: { type: String },
  error: { type: String, maxlength: 500 },
  startedAt: Date,
  completedAt: Date,
  durationMs: Number,
}, { timestamps: true });

processingJobSchema.index({ status: 1, nextRunAt: 1, createdAt: 1, _id: 1 });

export const ProcessingJob = model('ProcessingJob', processingJobSchema);

export const workerHeartbeatSchema = new Schema({
  _id: { type: String, required: true },
  workerId: { type: String, required: true },
  driver: { type: String, required: true },
  concurrency: { type: Number, default: 1 },
  lastSeenAt: { type: Date, required: true, index: true },
  pid: { type: Number },
  activeJobs: { type: Number, default: 0 },
}, { timestamps: true });

export const WorkerHeartbeat = model('WorkerHeartbeat', workerHeartbeatSchema);
