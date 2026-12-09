import { Schema, model, type Types } from 'mongoose';

const deviceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    deviceName: { type: String, required: true, maxlength: 120 },
    manufacturer: { type: String, maxlength: 60 },
    androidVersion: { type: String, maxlength: 20 },
    deviceTokenHash: { type: String, required: true, unique: true },
    syncEnabled: { type: Boolean, default: true },
    revokedAt: { type: Date },
    lastSyncAt: { type: Date },
    licenceId: { type: Schema.Types.ObjectId, ref: 'DeviceLicence' },
  },
  { timestamps: true },
);
export const Device = model('Device', deviceSchema);

const licenceSchema = new Schema(
  {
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    code: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    deviceId: { type: Schema.Types.ObjectId, ref: 'Device' },
  },
  { timestamps: true },
);
export const DeviceLicence = model('DeviceLicence', licenceSchema);

export const activeDeviceFilter = (organizationId: Types.ObjectId | string) => ({
  organizationId,
  syncEnabled: true,
  $or: [{ revokedAt: { $exists: false } }, { revokedAt: null }],
});

export const unusedLicenceFilter = (organizationId: Types.ObjectId | string) => ({
  organizationId,
  $or: [{ deviceId: { $exists: false } }, { deviceId: null }],
});
