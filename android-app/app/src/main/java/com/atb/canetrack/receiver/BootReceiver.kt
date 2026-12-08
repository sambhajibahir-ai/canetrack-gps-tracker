package com.atb.canetrack.receiver

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.atb.canetrack.data.TrackingPrefs
import com.atb.canetrack.service.LocationTrackingService

/**
 * Automatically resumes shift GPS tracking if the driver's Android phone reboots
 * while a shift was active.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED) return
        val prefs = TrackingPrefs(context)
        if (prefs.load().trackingActive) {
            val serviceIntent = Intent(context, LocationTrackingService::class.java).apply {
                action = LocationTrackingService.ACTION_START
            }
            ContextCompat.startForegroundService(context, serviceIntent)
        }
    }
}
