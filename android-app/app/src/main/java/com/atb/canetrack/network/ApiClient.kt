package com.atb.canetrack.network

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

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

    fun sendBatch(
        serverUrl: String,
        clientId: String,
        otp: String,
        authToken: String,
        pointJsonStrings: List<String>
    ): Boolean {
        if (pointJsonStrings.isEmpty()) return true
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
        return postJson(url, body, authToken)
    }

    fun registerDevice(
        serverUrl: String,
        clientId: String,
        otp: String,
        authToken: String,
        vehicleId: String,
        vehicleName: String,
        vehicleType: String,
        driverName: String,
        plateNumber: String,
        loadStatus: String
    ): Boolean {
        val baseUrl = serverUrl.trim().trimEnd('/')
        val url = URL("$baseUrl/api/vehicles/register-device")
        val body = JSONObject()
            .put("clientId", clientId.trim().uppercase())
            .put("otp", otp.trim())
            .put("vehicleId", vehicleId)
            .put("name", vehicleName)
            .put("type", vehicleType)
            .put("driverName", driverName)
            .put("plateNumber", plateNumber)
            .put("loadStatus", loadStatus)
            .toString()
        return postJson(url, body, authToken)
    }

    private fun postJson(url: URL, jsonBody: String, authToken: String = ""): Boolean {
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
                writer.write(jsonBody)
                writer.flush()
            }
            val code = conn.responseCode
            code in 200..299
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }
}
