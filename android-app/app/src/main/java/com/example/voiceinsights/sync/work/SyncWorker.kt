package com.example.voiceinsights.sync.work

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.documentfile.provider.DocumentFile
import androidx.work.*
import com.example.voiceinsights.sync.App
import com.example.voiceinsights.sync.AudioFilter
import com.example.voiceinsights.sync.Backoff
import com.example.voiceinsights.sync.data.SyncedFile
import com.example.voiceinsights.sync.net.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import okio.source
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Scan the user-selected folder -> record new files in Room -> hash (SHA-256) -> ask the server for a signed upload URL
 * -> stream the file straight to object storage -> tell the server it is complete (which queues AI processing).
 * Nothing is copied to app storage, and no audio content or file names are ever logged.
 */
class SyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    private val app = ctx.applicationContext as App
    private val dao get() = app.db.dao()

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val s = app.settings; val token = app.secure.get("device_token")
        if (!s.syncEnabled || token == null || s.serverUrl.isBlank() || s.folderUri == null || !s.consentAccepted) return@withContext Result.success()
        val auth = "Device $token"; val api = runCatching { Net.api(s.serverUrl) }.getOrElse { return@withContext Result.failure() }
        scan(Uri.parse(s.folderUri), s.syncFromMs)
        var transient = false
        for (f in dao.actionable()) {
            if (!Backoff.shouldRetry(f.attempts)) { dao.update(f.copy(status = "failed", error = "Gave up after ${Backoff.MAX_ATTEMPTS} attempts")); continue }
            when (val r = upload(api, auth, f)) {
                is Outcome.Ok -> Unit
                is Outcome.Transient -> { transient = true; dao.update(f.copy(status = "failed", attempts = f.attempts + 1, error = r.msg)) }
                is Outcome.Permanent -> dao.update(f.copy(status = "failed", attempts = Backoff.MAX_ATTEMPTS, error = r.msg))
                Outcome.Revoked -> { revoke(); return@withContext Result.failure() }
            }
        }
        val failed = dao.actionable().count { it.status == "failed" && Backoff.shouldRetry(it.attempts) }
        if (failed > 0 && s.syncEnabled) notifyProblem("$failed recording(s) could not be synced. They will be retried.")
        if (transient) Result.retry() else Result.success()
    }

    private suspend fun scan(tree: Uri, fromMs: Long) {
        val root = DocumentFile.fromTreeUri(applicationContext, tree) ?: return
        suspend fun walk(d: DocumentFile, depth: Int) {
            for (c in runCatching { d.listFiles() }.getOrDefault(emptyArray())) {
                if (c.isDirectory) { if (depth < 3) walk(c, depth + 1); continue }
                val name = c.name ?: continue
                if (!AudioFilter.isAudio(name) || c.length() <= 0 || c.lastModified() < fromMs) continue
                val status = if (AudioFilter.serverSupports(name)) "pending" else "skipped"
                dao.insert(SyncedFile(uri = c.uri.toString(), name = name, size = c.length(), lastModified = c.lastModified(), status = status,
                    error = if (status == "skipped") "Format not supported by the server" else null))
            }
        }
        walk(root, 0)
    }

    private sealed interface Outcome { data object Ok : Outcome; data object Revoked : Outcome; data class Transient(val msg: String) : Outcome; data class Permanent(val msg: String) : Outcome }

    private suspend fun upload(api: Api, auth: String, f: SyncedFile): Outcome {
        return try {
            val uri = Uri.parse(f.uri)
            val sha = f.sha256 ?: hash(uri).also { dao.update(f.copy(sha256 = it)) }
            dao.byHash(sha)?.let { if (it.id != f.id) { dao.update(f.copy(sha256 = sha, status = "duplicate", recordingId = it.recordingId, error = null)); return Outcome.Ok } }
            val durationSec = extractDurationSec(uri)
            val init = api.init(auth, SyncInitReq(f.name, AudioFilter.mimeFor(f.name), f.size, sha, duration = durationSec, callDate = java.time.Instant.ofEpochMilli(f.lastModified).toString()))
            if (init.code() == 409) { dao.update(f.copy(sha256 = sha, status = "duplicate", recordingId = Net.duplicateId(init.errorBody()?.string()), error = null)); return Outcome.Ok }
            if (init.code() == 401 || init.code() == 403) return Outcome.Revoked
            if (init.code() == 429 || init.code() >= 500) return Outcome.Transient("Server busy (${init.code()})")
            val target = init.body()?.data ?: return Outcome.Permanent(Net.errorMessage(init.errorBody()?.string()) ?: "Rejected by server (${init.code()})")
            require(target.upload.url.startsWith("https://")) { "Refusing non-HTTPS upload URL" }
            dao.update(f.copy(sha256 = sha, status = "uploading", recordingId = target.recordingId))

            val body = object : RequestBody() {
                override fun contentType() = AudioFilter.mimeFor(f.name).toMediaTypeOrNull()
                override fun contentLength() = f.size
                override fun writeTo(sink: BufferedSink) { applicationContext.contentResolver.openInputStream(uri)!!.use { sink.writeAll(it.source()) } }
            }
            val req = Request.Builder().url(target.upload.url).put(body).apply { target.upload.headers.forEach { (k, v) -> if (!k.equals("content-length", true)) header(k, v) } }.build()
            Net.client.newCall(req).execute().use { r ->
                if (r.code >= 500 || r.code == 429) return Outcome.Transient("Storage busy (${r.code})")
                if (!r.isSuccessful) return Outcome.Permanent("Upload refused (${r.code})")
            }
            val done = api.complete(auth, CompleteReq(target.recordingId))
            when {
                done.isSuccessful -> { dao.update(f.copy(sha256 = sha, status = "synced", recordingId = target.recordingId, error = null)); Outcome.Ok }
                done.code() == 401 || done.code() == 403 -> Outcome.Revoked
                done.code() >= 500 || done.code() == 429 -> Outcome.Transient("Server busy (${done.code()})")
                else -> Outcome.Permanent(Net.errorMessage(done.errorBody()?.string()) ?: "Server rejected the file (${done.code()})")
            }
        } catch (e: IOException) { Outcome.Transient("Network problem") }
        catch (e: SecurityException) { Outcome.Permanent("Access to this file was lost. Re-select the folder.") }
        catch (e: Exception) { Outcome.Permanent("Unexpected error") } // message deliberately generic: never log file names or content
    }

    private fun extractDurationSec(uri: Uri): Double? = runCatching {
        MediaMetadataRetriever().use { mmr ->
            mmr.setDataSource(applicationContext, uri)
            val ms = mmr.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: return@runCatching null
            ms / 1000.0
        }
    }.getOrNull()

    private fun hash(uri: Uri): String {
        val md = MessageDigest.getInstance("SHA-256"); val buf = ByteArray(64 * 1024)
        applicationContext.contentResolver.openInputStream(uri)!!.use { s -> while (true) { val n = s.read(buf); if (n < 0) break; md.update(buf, 0, n) } }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun revoke() {
        app.secure.put("device_token", null); app.settings.syncEnabled = false
        notifyProblem("This device was disconnected by your administrator. Sign in again to resume syncing.")
    }

    private fun notifyProblem(text: String) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(applicationContext, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val n = NotificationCompat.Builder(applicationContext, App.CHANNEL).setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle("Voice Insights Sync").setContentText(text).setAutoCancel(true).build()
        applicationContext.getSystemService(NotificationManager::class.java).notify(1, n)
    }

    companion object {
        private const val PERIODIC = "periodic_sync"; private const val NOW = "sync_now"
        private fun constraints(wifiOnly: Boolean) = Constraints.Builder().setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED).build()
        fun schedule(ctx: Context, wifiOnly: Boolean) {
            val req = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES).setConstraints(constraints(wifiOnly))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, req)
        }
        fun syncNow(ctx: Context, wifiOnly: Boolean) {
            WorkManager.getInstance(ctx).enqueueUniqueWork(NOW, ExistingWorkPolicy.KEEP, OneTimeWorkRequestBuilder<SyncWorker>().setConstraints(constraints(wifiOnly))
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build())
        }
        fun cancel(ctx: Context) { WorkManager.getInstance(ctx).cancelUniqueWork(PERIODIC); WorkManager.getInstance(ctx).cancelUniqueWork(NOW) }
    }
}
