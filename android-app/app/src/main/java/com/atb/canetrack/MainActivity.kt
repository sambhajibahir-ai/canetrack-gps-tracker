package com.atb.canetrack

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.atb.canetrack.data.DriverConfig
import com.atb.canetrack.data.OfflineQueueDb
import com.atb.canetrack.data.TrackingPrefs
import com.atb.canetrack.service.LocationTrackingService
import java.util.Locale

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: TrackingPrefs
    private lateinit var queueDb: OfflineQueueDb

    private lateinit var etServerUrl: EditText
    private lateinit var etClientId: EditText
    private lateinit var etDriverOtp: EditText
    private lateinit var etVehicleId: EditText
    private lateinit var etVehicleName: EditText
    private lateinit var spVehicleType: Spinner
    private lateinit var etDriverName: EditText
    private lateinit var etPlateNumber: EditText
    private lateinit var spLoadStatus: Spinner
    private lateinit var tvStatus: TextView
    private lateinit var tvTelemetry: TextView
    private lateinit var btnToggleShift: Button
    private lateinit var btnBatteryOpt: Button

    private val vehicleTypeValues = listOf("cutter", "tractor", "truck", "support")
    private val vehicleTypeLabels = listOf(
        "Sugarcane Cutter Machine",
        "Tractor",
        "Sugarcane Truck",
        "Support Vehicle"
    )

    private val loadStatusValues = listOf(
        "cutting",
        "loading",
        "loaded_to_mill",
        "unloading",
        "returning_empty",
        "idle"
    )
    private val loadStatusLabels = listOf(
        "Cutting Cane",
        "Loading Cane",
        "Loaded -> Mill",
        "Unloading at Mill",
        "Returning Empty",
        "Idle / Parked"
    )

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val fineGranted = results[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_FINE_LOCATION
            ) == PackageManager.PERMISSION_GRANTED

        if (fineGranted) {
            requestBackgroundLocationIfNeeded()
            startTrackingService()
        } else {
            Toast.makeText(
                this,
                "Location permission is required to track vehicle GPS.",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    private val telemetryReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != LocationTrackingService.ACTION_TELEMETRY_UPDATE) return
            val running = intent.getBooleanExtra(LocationTrackingService.EXTRA_RUNNING, false)
            val ownerGpsEnabled = intent.getBooleanExtra(LocationTrackingService.EXTRA_OWNER_GPS_ENABLED, true)
            val lat = intent.getDoubleExtra(LocationTrackingService.EXTRA_LAT, Double.NaN)
            val lng = intent.getDoubleExtra(LocationTrackingService.EXTRA_LNG, Double.NaN)
            val speed = intent.getDoubleExtra(LocationTrackingService.EXTRA_SPEED, 0.0)
            val queueCount = intent.getIntExtra(LocationTrackingService.EXTRA_QUEUE_COUNT, 0)
            val lastSync = intent.getStringExtra(LocationTrackingService.EXTRA_LAST_SYNC) ?: "--"

            updateUiState(running, ownerGpsEnabled, lat, lng, speed, queueCount, lastSync)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        prefs = TrackingPrefs(this)
        queueDb = OfflineQueueDb(this)

        etServerUrl = findViewById(R.id.etServerUrl)
        etClientId = findViewById(R.id.etClientId)
        etDriverOtp = findViewById(R.id.etDriverOtp)
        etVehicleId = findViewById(R.id.etVehicleId)
        etVehicleName = findViewById(R.id.etVehicleName)
        spVehicleType = findViewById(R.id.spVehicleType)
        etDriverName = findViewById(R.id.etDriverName)
        etPlateNumber = findViewById(R.id.etPlateNumber)
        spLoadStatus = findViewById(R.id.spLoadStatus)
        tvStatus = findViewById(R.id.tvStatus)
        tvTelemetry = findViewById(R.id.tvTelemetry)
        btnToggleShift = findViewById(R.id.btnToggleShift)
        btnBatteryOpt = findViewById(R.id.btnBatteryOpt)

        spVehicleType.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            vehicleTypeLabels
        )
        spLoadStatus.adapter = ArrayAdapter(
            this,
            android.R.layout.simple_spinner_dropdown_item,
            loadStatusLabels
        )

        loadSavedConfig()

        btnToggleShift.setOnClickListener {
            if (prefs.load().trackingActive) {
                Toast.makeText(
                    this,
                    "Connected and locked. Only the Owner can disconnect this vehicle.",
                    Toast.LENGTH_SHORT
                ).show()
                return@setOnClickListener
            }
            saveCurrentConfig()
            ensurePermissionsAndStart()
        }

        findViewById<Button>(R.id.btnUpdateStatus).setOnClickListener {
            saveCurrentConfig()
            Toast.makeText(this, "Status updated for next GPS sync", Toast.LENGTH_SHORT).show()
            if (prefs.load().trackingActive) {
                val syncIntent = Intent(this, LocationTrackingService::class.java).apply {
                    action = LocationTrackingService.ACTION_SYNC_NOW
                }
                startService(syncIntent)
            }
        }

        btnBatteryOpt.setOnClickListener {
            openBatteryOptimizationSettings()
        }
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(LocationTrackingService.ACTION_TELEMETRY_UPDATE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(telemetryReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(telemetryReceiver, filter)
        }
        val cfg = prefs.load()
        updateUiState(cfg.trackingActive, true, Double.NaN, Double.NaN, 0.0, queueDb.count(), "--")
    }

    override fun onStop() {
        super.onStop()
        try {
            unregisterReceiver(telemetryReceiver)
        } catch (_: Exception) {
        }
    }

    private fun loadSavedConfig() {
        val cfg = prefs.load()
        etServerUrl.setText(cfg.serverUrl)
        etClientId.setText(cfg.clientId)
        etDriverOtp.setText(cfg.driverOtp)
        etVehicleId.setText(cfg.vehicleId)
        etVehicleName.setText(cfg.vehicleName)
        etDriverName.setText(cfg.driverName)
        etPlateNumber.setText(cfg.plateNumber)

        val typeIdx = vehicleTypeValues.indexOf(cfg.vehicleType).coerceAtLeast(0)
        spVehicleType.setSelection(typeIdx)

        val loadIdx = loadStatusValues.indexOf(cfg.loadStatus).coerceAtLeast(0)
        spLoadStatus.setSelection(loadIdx)
    }

    private fun saveCurrentConfig() {
        val current = prefs.load()
        val newClientId = etClientId.text.toString().ifBlank { "DEMO" }.trim().uppercase()
        val newOtp = etDriverOtp.text.toString().trim()
        val newVehicleId = etVehicleId.text.toString().ifBlank { "CUTTER-01" }.trim()
        val credsChanged = newClientId != current.clientId ||
            newOtp != current.driverOtp ||
            newVehicleId != current.vehicleId
        val config = DriverConfig(
            serverUrl = etServerUrl.text.toString(),
            clientId = newClientId,
            driverOtp = newOtp,
            authToken = if (credsChanged) "" else current.authToken,
            vehicleId = newVehicleId,
            vehicleName = etVehicleName.text.toString().ifBlank { "Sugarcane Machine" },
            vehicleType = vehicleTypeValues.getOrElse(spVehicleType.selectedItemPosition) { "cutter" },
            driverName = etDriverName.text.toString().ifBlank { "Driver" },
            plateNumber = etPlateNumber.text.toString(),
            loadStatus = loadStatusValues.getOrElse(spLoadStatus.selectedItemPosition) { "cutting" },
            trackingActive = current.trackingActive
        )
        prefs.save(config)
    }

    private fun ensurePermissionsAndStart() {
        val needed = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = needed.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            permissionLauncher.launch(missing.toTypedArray())
        } else {
            requestBackgroundLocationIfNeeded()
            startTrackingService()
        }
    }

    private fun requestBackgroundLocationIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val bgGranted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.ACCESS_BACKGROUND_LOCATION
            ) == PackageManager.PERMISSION_GRANTED
            if (!bgGranted) {
                permissionLauncher.launch(arrayOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
            }
        }
    }

    private fun startTrackingService() {
        val intent = Intent(this, LocationTrackingService::class.java).apply {
            action = LocationTrackingService.ACTION_START
        }
        ContextCompat.startForegroundService(this, intent)
    }

    private fun openBatteryOptimizationSettings() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                    data = Uri.parse("package:$packageName")
                }
                startActivity(intent)
            } else {
                Toast.makeText(this, "Battery optimization already disabled.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun updateUiState(
        running: Boolean,
        ownerGpsEnabled: Boolean,
        lat: Double,
        lng: Double,
        speed: Double,
        queueCount: Int,
        lastSync: String
    ) {
        etServerUrl.isEnabled = !running
        etClientId.isEnabled = !running
        etDriverOtp.isEnabled = !running
        etVehicleId.isEnabled = !running
        btnToggleShift.isEnabled = !running

        if (running) {
            tvStatus.text = if (ownerGpsEnabled) {
                getString(R.string.status_active)
            } else {
                getString(R.string.status_paused_owner)
            }
            btnToggleShift.text = getString(R.string.btn_locked_by_owner)
        } else {
            tvStatus.text = getString(R.string.status_stopped)
            btnToggleShift.text = getString(R.string.btn_start_shift)
        }

        val coordText = if (!lat.isNaN() && !lng.isNaN()) {
            String.format(Locale.US, "%.5f, %.5f", lat, lng)
        } else {
            "Waiting for GPS fix"
        }
        tvTelemetry.text = String.format(
            Locale.US,
            "GPS: %s\nSpeed: %.1f km/h\nOffline Queue: %d pts\nSync: %s",
            coordText,
            speed,
            queueCount,
            lastSync
        )
    }
}
