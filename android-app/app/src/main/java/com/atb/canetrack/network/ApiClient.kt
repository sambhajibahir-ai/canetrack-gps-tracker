package com.atb.canetrack.network

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

data class DriverCommandResult(
    val ok: Boolean,
    val exists: Boolean,
    val gpsEnabled: Boolean,
    val command: String,
    val vehicleName: String? = null,
    val error: String? = null,
    val disconnected: Boolean = false
)

data class BatchSyncResult(
    val ok: Boolean,
    val gpsEnabled: Boolean,
    val removed: Boolean = false,
    val disconnected: Boolean = false
)

object ApiClient {

    fun driverLogin(
        serverUrl: String,
        clientId: String,
        vehicleId: String,
        otp: String
    ): String? {
        val baseUrl = serverUrl.trim().trimEnd('/')
        val url = URL("$baseUrl/api/auth/driver-login")
        val body = JSONObject()
            .put("clientId", clientId.trim().uppercase())
            .put("vehicleId", vehicleId.trim())
            .put("otp", otp.trim())
            .toString()

        var conn: HttpURLConnection? = null
        return try {
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 8000
                readTimeout = 8000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(body)
                writer.flush()
            }
            if (conn.responseCode in 200..299) {
                val respText = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                JSONObject(respText).optString("token").takeIf { it.isNotBlank() }
            } else {
                null
            }
        } catch (_: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    fun fetchDriverCommand(
        serverUrl: String,
        clientId: String,
        vehicleId: String,
        otp: String,
        authToken: String
    ): DriverCommandResult {
        val baseUrl = serverUrl.trim().trimEnd('/')
        val qClient = URLEncoder.encode(clientId.trim().uppercase(), "UTF-8")
        val qVeh = URLEncoder.encode(vehicleId.trim(), "UTF-8")
        val qOtp = URLEncoder.encode(otp.trim(), "UTF-8")
        val url = URL("$baseUrl/api/driver/command?clientId=$qClient&vehicleId=$qVeh&otp=$qOtp")

        var conn: HttpURLConnection? = null
        return try {
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 8000
                readTimeout = 8000
                if (authToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer $authToken")
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.let { BufferedReader(InputStreamReader(it)).use { r -> r.readText() } } ?: "{}"
            val json = JSONObject(text)
            if (code == 404) {
                DriverCommandResult(
                    ok = true,
                    exists = false,
                    gpsEnabled = false,
                    command = "removed",
                    error = json.optString("error", "Vehicle removed by Owner")
                )
            } else if (code == 401) {
                DriverCommandResult(
                    ok = true,
                    exists = true,
                    gpsEnabled = false,
                    command = "disconnected",
                    error = json.optString("error", "Disconnected by Owner"),
                    disconnected = true
                )
            } else if (code in 200..299) {
                DriverCommandResult(
                    ok = true,
                    exists = json.optBoolean("exists", true),
                    gpsEnabled = json.optBoolean("gpsEnabled", true),
                    command = json.optString("command", "start"),
                    vehicleName = json.optString("vehicleName", vehicleId)
                )
            } else {
                DriverCommandResult(
                    ok = false,
                    exists = true,
                    gpsEnabled = false,
                    command = "auth_error",
                    error = json.optString("error", "Auth error")
                )
            }
        } catch (_: Exception) {
            DriverCommandResult(ok = false, exists = true, gpsEnabled = true, command = "offline")
        } finally {
            conn?.disconnect()
        }
    }

    fun sendBatch(
        serverUrl: String,
        clientId: String,
        otp: String,
        authToken: String,
        pointJsonStrings: List<String>
    ): BatchSyncResult {
        if (pointJsonStrings.isEmpty()) return BatchSyncResult(ok = true, gpsEnabled = true)
        val baseUrl = serverUrl.trim().trimEnd('/')
        val url = URL("$baseUrl/api/tracking/batch")
        val arr = JSONArray()
        for (raw in pointJsonStrings) {
            arr.put(JSONObject(raw))
        }
        val body = JSONObject()
            .put("clientId", clientId.trim().uppercase())
            .put("otp", otp.trim())
            .put("points", arr)
            .toString()

        var conn: HttpURLConnection? = null
        return try {
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 8000
                readTimeout = 8000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (authToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer $authToken")
                }
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(body)
                writer.flush()
            }
            val code = conn.responseCode
            if (code == 404) {
                BatchSyncResult(ok = false, gpsEnabled = false, removed = true)
            } else if (code == 401) {
                BatchSyncResult(ok = false, gpsEnabled = false, disconnected = true)
            } else if (code in 200..299) {
                val respText = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                val json = JSONObject(respText)
                BatchSyncResult(
                    ok = true,
                    gpsEnabled = json.optBoolean("gpsEnabled", true)
                )
            } else {
                BatchSyncResult(ok = false, gpsEnabled = false)
            }
        } catch (_: Exception) {
            BatchSyncResult(ok = false, gpsEnabled = true)
        } finally {
            conn?.disconnect()
        }
    }
}
