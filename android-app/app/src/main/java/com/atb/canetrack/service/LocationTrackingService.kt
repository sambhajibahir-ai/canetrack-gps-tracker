package com.atb.canetrack.service

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.atb.canetrack.MainActivity
import com.atb.canetrack.R
import com.atb.canetrack.data.OfflineQueueDb
import com.atb.canetrack.data.TrackingPrefs
import com.atb.canetrack.network.ApiClient
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class LocationTrackingService : Service(), LocationListener {

    companion object {
        const val ACTION_START = "com.atb.canetrack.action.START"
        const val ACTION_STOP = "com.atb.canetrack.action.STOP"
        const val ACTION_SYNC_NOW = "com.atb.canetrack.action.SYNC_NOW"
        const val ACTION_TELEMETRY_UPDATE = "com.atb.canetrack.action.TELEMETRY_UPDATE"

        const val EXTRA_LAT = "lat"
        const val EXTRA_LNG = "lng"
        const val EXTRA_SPEED = "speed"
        const val EXTRA_QUEUE_COUNT = "queue_count"
        const val EXTRA_LAST_SYNC = "last_sync"
        const val EXTRA_RUNNING = "running"
        const val EXTRA_OWNER_GPS_ENABLED = "owner_gps_enabled"

        private const val CHANNEL_ID = "canetrack_gps_channel"
        private const val NOTIFICATION_ID = 1001
    }

    private lateinit var prefs: TrackingPrefs
    private lateinit var queueDb: OfflineQueueDb
    private lateinit var locationManager: LocationManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var syncExecutor: ScheduledExecutorService? = null
    private var gpsListenersRegistered = false
    private var ownerGpsEnabled = true
    private var lastLat: Double? = null
    private var lastLng: Double? = null
    private var lastSpeedKmh: Double = 0.0
    private var lastSyncText: String = "Waiting..."

    override fun onCreate() {
        super.onCreate()
        prefs = TrackingPrefs(this)
        queueDb = OfflineQueueDb(this)
        locationManager = getSystemService(Context.LOCATION_SERVICE) as LocationManager
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_SYNC_NOW -> {
                syncExecutor?.execute { pollCommandAndSync() }
            }
            else -> {
                prefs.setTrackingActive(true)
                startAsForeground()
                startSyncLoop()
                broadcastStatus(running = true)
            }
        }
        return START_STICKY
    }

    private fun startAsForeground() {
        val cfg = prefs.load()
        val notification = buildNotification("Connected: ${cfg.vehicleId} (Checking Owner GPS...)")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        acquireWakeLock()
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CaneTrack::GpsWakeLock").apply {
            acquire(12 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun startLocationUpdates() {
        mainHandler.post {
            if (gpsListenersRegistered) return@post
            val fineGranted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED
            if (!fineGranted) return@post

            try {
                if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER,
                        5000L,
                        5f,
                        this,
                        Looper.getMainLooper()
                    )
                }
                if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                    locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER,
                        15000L,
                        20f,
                        this,
                        Looper.getMainLooper()
                    )
                }
                gpsListenersRegistered = true
            } catch (_: SecurityException) {
            }
        }
    }

    private fun stopLocationUpdates() {
        mainHandler.post {
            try {
                locationManager.removeUpdates(this)
            } catch (_: Exception) {
            }
            gpsListenersRegistered = false
        }
    }

    private fun startSyncLoop() {
        if (syncExecutor != null) return
        syncExecutor = Executors.newSingleThreadScheduledExecutor().apply {
            scheduleWithFixedDelay({ pollCommandAndSync() }, 0, 10, TimeUnit.SECONDS)
        }
    }

    private fun pollCommandAndSync() {
        val cfg = prefs.load()
        var token = cfg.authToken
        if (token.isBlank()) {
            token = ApiClient.driverLogin(cfg.serverUrl, cfg.clientId, cfg.vehicleId, cfg.driverOtp).orEmpty()
            if (token.isNotBlank()) {
                prefs.setAuthToken(token)
            }
        }

        val cmd = ApiClient.fetchDriverCommand(
            serverUrl = cfg.serverUrl,
            clientId = cfg.clientId,
            vehicleId = cfg.vehicleId,
            otp = cfg.driverOtp,
            authToken = token
        )

        if (cmd.ok && (!cmd.exists || cmd.disconnected)) {
            // Vehicle removed or driver disconnected by Owner -> unlock and stop service
            ownerGpsEnabled = false
            prefs.setAuthToken("")
            prefs.setTrackingActive(false)
            lastSyncText = if (cmd.disconnected) "Disconnected by Owner" else "Removed by Owner"
            stopLocationUpdates()
            broadcastStatus(running = false)
            mainHandler.post {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return
        }

        if (cmd.ok) {
            ownerGpsEnabled = cmd.gpsEnabled
            if (ownerGpsEnabled) {
                startLocationUpdates()
                updateNotification("Live GPS Active (${cfg.vehicleId})")
            } else {
                stopLocationUpdates()
                lastSyncText = "GPS Stopped by Owner"
                updateNotification("GPS Stopped by Owner (${cfg.vehicleId})")
            }
        }

        if (ownerGpsEnabled) {
            flushQueue(token)
        } else {
            broadcastStatus(running = prefs.load().trackingActive)
        }
    }

    override fun onLocationChanged(location: Location) {
        if (!ownerGpsEnabled) return
        val cfg = prefs.load()
        val speedKmh = if (location.hasSpeed()) (location.speed * 3.6) else 0.0
        lastLat = location.latitude
        lastLng = location.longitude
        lastSpeedKmh = speedKmh

        val isoFmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }

        val json = JSONObject()
            .put("vehicleId", cfg.vehicleId)
            .put("loadStatus", cfg.loadStatus)
            .put("lat", location.latitude)
            .put("lng", location.longitude)
            .put("speedKmh", Math.round(speedKmh * 10.0) / 10.0)
            .put("heading", if (location.hasBearing()) location.bearing.toInt() else 0)
            .put("accuracyMeters", if (location.hasAccuracy()) location.accuracy.toInt() else 0)
            .put("batteryPct", readBatteryPct())
            .put("timestamp", isoFmt.format(Date(location.time)))

        queueDb.enqueue(json.toString())
        updateNotification("Live: ${cfg.vehicleId} • ${Math.round(speedKmh)} km/h")
        broadcastStatus(running = true)
        syncExecutor?.execute { flushQueue(prefs.load().authToken) }
    }

    private fun flushQueue(tokenArg: String) {
        val cfg = prefs.load()
        val token = tokenArg.ifBlank { cfg.authToken }
        while (ownerGpsEnabled) {
            val batch = queueDb.peekBatch(50)
            if (batch.isEmpty()) break
            val res = ApiClient.sendBatch(
                serverUrl = cfg.serverUrl,
                clientId = cfg.clientId,
                otp = cfg.driverOtp,
                authToken = token,
                pointJsonStrings = batch.map { it.payloadJson }
            )
            if (res.removed || res.disconnected) {
                ownerGpsEnabled = false
                prefs.setAuthToken("")
                prefs.setTrackingActive(false)
                stopLocationUpdates()
                lastSyncText = if (res.disconnected) "Disconnected by Owner" else "Removed by Owner"
                mainHandler.post {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
                break
            }
            if (res.ok) {
                queueDb.deleteIds(batch.map { it.rowId })
                if (!res.gpsEnabled) {
                    ownerGpsEnabled = false
                    stopLocationUpdates()
                    lastSyncText = "GPS Stopped by Owner"
                    break
                }
                val timeFmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
                lastSyncText = "Synced ${timeFmt.format(Date())}"
            } else {
                lastSyncText = "Offline / Auth Check"
                break
            }
        }
        broadcastStatus(running = prefs.load().trackingActive)
    }

    private fun readBatteryPct(): Int {
        val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
        val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        return pct.coerceIn(0, 100)
    }

    private fun broadcastStatus(running: Boolean) {
        val intent = Intent(ACTION_TELEMETRY_UPDATE).apply {
            setPackage(packageName)
            putExtra(EXTRA_RUNNING, running)
            putExtra(EXTRA_OWNER_GPS_ENABLED, ownerGpsEnabled)
            putExtra(EXTRA_LAT, lastLat ?: Double.NaN)
            putExtra(EXTRA_LNG, lastLng ?: Double.NaN)
            putExtra(EXTRA_SPEED, lastSpeedKmh)
            putExtra(EXTRA_QUEUE_COUNT, queueDb.count())
            putExtra(EXTRA_LAST_SYNC, lastSyncText)
        }
        sendBroadcast(intent)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_LOW
            )
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm.notify(NOTIFICATION_ID, buildNotification(text))
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (prefs.load().trackingActive) {
            val restartIntent = Intent(applicationContext, LocationTrackingService::class.java).apply {
                action = ACTION_START
            }
            val pendingIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                PendingIntent.getForegroundService(
                    applicationContext,
                    1002,
                    restartIntent,
                    PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
                )
            } else {
                PendingIntent.getService(
                    applicationContext,
                    1002,
                    restartIntent,
                    PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE
                )
            }
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager
            alarmManager.set(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + 1000L,
                pendingIntent
            )
        }
    }

    override fun onDestroy() {
        stopLocationUpdates()
        syncExecutor?.shutdownNow()
        syncExecutor = null
        releaseWakeLock()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
