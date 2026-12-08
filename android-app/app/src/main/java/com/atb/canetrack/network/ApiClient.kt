package com.atb.canetrack.network

import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

object ApiClient {

    fun sendBatch(serverUrl: String, pointJsonStrings: List<String>): Boolean {
        if (pointJsonStrings.isEmpty()) return true
        val baseUrl = serverUrl.trim().trimEnd('/')
        val url = URL("$baseUrl/api/tracking/batch")
        val arr = JSONArray()
        for (raw in pointJsonStrings) {
            arr.put(JSONObject(raw))
        }
        val body = JSONObject().put("points", arr).toString()
        return postJson(url, body)
    }

    fun registerDevice(
        serverUrl: String,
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
            .put("vehicleId", vehicleId)
            .put("name", vehicleName)
            .put("type", vehicleType)
            .put("driverName", driverName)
            .put("plateNumber", plateNumber)
            .put("loadStatus", loadStatus)
            .toString()
        return postJson(url, body)
    }

    private fun postJson(url: URL, jsonBody: String): Boolean {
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
