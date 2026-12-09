import express, { Router } from 'express';
import * as A from '../controllers/auth.js';
import * as R from '../controllers/recordings.js';
import * as M from '../controllers/misc.js';
import * as N from '../controllers/notifications.js';
import { adminDashboard, aiHealthCheck, aiUsage, apiKeys, billing, groups, integrations, orgProfile, privileges, queue, settings, templates, users } from '../controllers/admin.js';
import { requireAdmin, requireAuth, requireDevice, requirePrivilege } from '../middleware/auth.js';
import { limits } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import * as V from '../validators/schemas.js';
import { dashboardQuery } from '../validators/schemas.js';
import { idParam } from '../validators/common.js';

export function buildRouter(): Router {
  const r = Router();
  const id = validate(idParam, 'params');
  const auth = requireAuth;

  r.get('/health', M.health); r.get('/health/ready', M.ready);

  // Authentication
  r.get('/auth/config', A.config);
  r.post('/auth/register', limits.auth(), validate(V.registerBody), A.register);
  r.post('/auth/login', limits.auth(), validate(V.loginBody), A.login);
  r.post('/auth/refresh', limits.refresh(), A.requireXhr, A.refresh);
  r.post('/auth/logout', A.requireXhr, A.logout);
  r.post('/auth/forgot-password', limits.passwordReset(), validate(V.forgotBody), A.forgot);
  r.post('/auth/reset-password', limits.passwordReset(), validate(V.resetBody), A.reset);
  r.get('/auth/me', auth, A.me);
  r.patch('/auth/profile', auth, validate(V.profileBody), A.updateProfile);
  r.post('/auth/change-password', limits.auth(), auth, validate(V.changePasswordBody), A.changePassword);

  // Recordings
  r.post('/recordings/upload-url', auth, limits.upload(), validate(V.uploadUrlBody), R.uploadUrl);
  r.post('/recordings/complete-upload', auth, limits.upload(), validate(V.completeUploadBody), R.completeUpload);
  r.get('/recordings', auth, validate(V.recordingsQuery, 'query'), R.list);
  r.get('/recordings/:id', auth, id, R.detail);
  r.delete('/recordings/:id', auth, id, R.remove);
  r.post('/recordings/:id/reprocess', auth, limits.ai(), id, R.reprocess);
  r.get('/recordings/:id/transcript', auth, id, R.transcript);
  r.patch('/recordings/:id/transcript', auth, id, validate(V.transcriptEditBody), R.editTranscript);
  r.get('/recordings/:id/translation', auth, id, R.translations);
  r.post('/recordings/:id/translate', auth, limits.ai(), id, validate(V.translateBody), R.translate);
  r.get('/recordings/:id/summary', auth, id, R.summary);
  r.get('/recordings/:id/insights', auth, id, R.insights);
  r.put('/recordings/:id/score-review', auth, id, validate(V.scoreReviewBody), R.reviewScores);
  r.get('/recordings/:id/audio-url', auth, id, R.audioUrl);
  r.get('/recordings/:id/history', auth, id, R.history);

  // Dashboard & reports
  r.get('/dashboard/stats', auth, validate(dashboardQuery, 'query'), M.stats);
  r.get('/dashboard/analytics', auth, validate(dashboardQuery, 'query'), M.stats);
  r.get('/dashboard/recent-recordings', auth, M.recentRecordings);
  r.get('/reports/recordings/:id/txt', auth, id, M.reportTxt);
  r.get('/reports/recordings/:id/pdf', auth, id, M.reportPdf);
  r.get('/reports/recordings/:id/docx', auth, id, M.reportDocx);
  r.get('/reports/analytics/csv', auth, M.reportCsv);

  // Android devices
  r.post('/devices/register', auth, limits.auth(), validate(V.deviceRegisterBody), R.registerDevice);
  r.get('/devices', auth, R.listDevices);
  r.delete('/devices/:id', auth, id, R.revokeDevice);
  r.get('/mobile/me', requireDevice, R.deviceAuthCheck);
  r.post('/mobile/sync/init', requireDevice, limits.upload(), validate(V.syncInitBody), R.syncInit);
  r.post('/mobile/sync/complete', requireDevice, limits.upload(), validate(V.completeUploadBody), R.syncComplete);
  r.get('/mobile/sync/history', requireDevice, R.syncHistory);
  r.get('/licences', auth, requireAdmin, R.listLicences);
  r.post('/licences', auth, requireAdmin, R.createLicence);

  // Admin
  r.get('/templates', auth, templates.list);
  r.post('/templates', auth, requirePrivilege('manage_templates'), validate(V.templateBody), templates.create);
  r.post('/templates/samples', auth, requirePrivilege('manage_templates'), templates.loadSamples);
  r.put('/templates/:id', auth, requirePrivilege('manage_templates'), id, validate(V.templateBody), templates.update);
  r.delete('/templates/:id', auth, requirePrivilege('manage_templates'), id, templates.remove);
  r.get('/user-groups', auth, requireAdmin, groups.list);
  r.post('/user-groups', auth, requireAdmin, validate(V.groupBody), groups.create);
  r.put('/user-groups/:id', auth, requireAdmin, id, validate(V.groupBody), groups.update);
  r.delete('/user-groups/:id', auth, requireAdmin, id, groups.remove);
  r.get('/admin/dashboard', auth, requireAdmin, adminDashboard);
  r.get('/admin/ai-usage', auth, requireAdmin, aiUsage);
  r.post('/admin/ai-health', auth, requireAdmin, limits.ai(), aiHealthCheck);
  r.get('/users', auth, requireAdmin, users.list);
  r.post('/users', auth, requireAdmin, validate(V.createUserBody), users.create);
  r.get('/users/:id', auth, requireAdmin, id, users.get);
  r.patch('/users/:id', auth, requireAdmin, id, validate(V.updateUserBody), users.update);
  r.post('/users/:id/temporary-password', auth, requireAdmin, id, validate(V.tempPasswordBody), users.setTemporaryPassword);
  r.put('/users/:id/privileges', auth, requireAdmin, id, validate(V.privilegesBody), users.setPrivileges);
  r.post('/users/:id/send-reset', auth, requireAdmin, id, users.sendReset);
  r.delete('/users/:id', auth, requireAdmin, id, users.remove);
  r.get('/privileges', auth, requireAdmin, privileges);
  r.get('/integrations', auth, requirePrivilege('manage_integrations'), integrations.list);
  r.post('/integrations', auth, requirePrivilege('manage_integrations'), validate(V.integrationBody), integrations.create);
  r.delete('/integrations/:id', auth, requirePrivilege('manage_integrations'), id, integrations.revoke);
  r.post('/integration/:orgSlug/call', limits.integration(), validate(V.integrationCallBody), integrations.ingest);
  r.get('/api-keys', auth, apiKeys.list);
  r.post('/api-keys', auth, requirePrivilege('manage_api_keys'), validate(V.apiKeyBody), apiKeys.create);
  r.delete('/api-keys/:id', auth, id, apiKeys.revoke);
  r.get('/settings', auth, requireAdmin, settings.get);
  r.put('/settings', auth, requirePrivilege('manage_settings'), validate(V.settingsBody), settings.update);
  r.get('/organization', auth, requireAdmin, orgProfile.get);
  r.put('/organization', auth, requireAdmin, validate(V.orgProfileBody), orgProfile.update);
  r.get('/billing', auth, requireAdmin, billing);
  r.get('/queue', auth, requirePrivilege('manage_queue'), queue.status);
  r.post('/queue/reprocess-failed', auth, requirePrivilege('manage_queue'), limits.ai(), queue.reprocessFailed);
  r.get('/notifications', auth, N.list);
  r.post('/notifications/read-all', auth, N.markAllRead);
  r.post('/notifications/:id/read', auth, id, N.markRead);

  // Dev-only local storage endpoints, authenticated by signed token. Raw body, no JSON parsing.
  r.put('/storage/local/:token', express.raw({ type: () => false, limit: 0 }), R.localPut);
  r.get('/storage/local/:token', R.localGet);
  return r;
}
