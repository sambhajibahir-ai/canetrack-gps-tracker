package com.atb.canetrack.data

import android.content.Context

data class DriverConfig(
    val serverUrl: String,
    val vehicleId: String,
    val vehicleName: String,
    val vehicleType: String,
    val driverName: String,
    val plateNumber: String,
    val loadStatus: String,
    val trackingActive: Boolean
)

class TrackingPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("canetrack_prefs", Context.MODE_PRIVATE)

    fun load(): DriverConfig {
        return DriverConfig(
            serverUrl = prefs.getString("server_url", "https://canetrack-gps-tracker.vercel.app") ?: "https://canetrack-gps-tracker.vercel.app",
            vehicleId = prefs.getString("vehicle_id", "CUTTER-01") ?: "CUTTER-01",
            vehicleName = prefs.getString("vehicle_name", "Sugarcane Cutter #1") ?: "Sugarcane Cutter #1",
            vehicleType = prefs.getString("vehicle_type", "cutter") ?: "cutter",
            driverName = prefs.getString("driver_name", "Driver") ?: "Driver",
            plateNumber = prefs.getString("plate_number", "") ?: "",
            loadStatus = prefs.getString("load_status", "cutting") ?: "cutting",
            trackingActive = prefs.getBoolean("tracking_active", false)
        )
    }

    fun save(config: DriverConfig) {
        prefs.edit()
            .putString("server_url", config.serverUrl.trim().trimEnd('/'))
            .putString("vehicle_id", config.vehicleId.trim())
            .putString("vehicle_name", config.vehicleName.trim())
            .putString("vehicle_type", config.vehicleType)
            .putString("driver_name", config.driverName.trim())
            .putString("plate_number", config.plateNumber.trim())
            .putString("load_status", config.loadStatus)
            .putBoolean("tracking_active", config.trackingActive)
            .apply()
    }

    fun setTrackingActive(active: Boolean) {
        prefs.edit().putBoolean("tracking_active", active).apply()
    }

    fun setLoadStatus(status: String) {
        prefs.edit().putString("load_status", status).apply()
    }
}
