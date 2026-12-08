package com.atb.canetrack.data

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

data class QueuedPoint(
    val rowId: Long,
    val payloadJson: String
)

/**
 * Local SQLite buffer for GPS pings captured when cellular signal is weak or unavailable
 * in sugarcane fields. Points are synced in batches once connectivity is restored.
 */
class OfflineQueueDb(context: Context) :
    SQLiteOpenHelper(context, "canetrack_queue.db", null, 1) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS gps_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                payload TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            """.trimIndent()
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        db.execSQL("DROP TABLE IF EXISTS gps_queue")
        onCreate(db)
    }

    fun enqueue(payloadJson: String) {
        val db = writableDatabase
        val values = ContentValues().apply {
            put("payload", payloadJson)
            put("created_at", System.currentTimeMillis())
        }
        db.insert("gps_queue", null, values)
        // Keep queue bounded to latest 5,000 points to protect device storage
        db.execSQL(
            "DELETE FROM gps_queue WHERE id NOT IN (SELECT id FROM gps_queue ORDER BY id DESC LIMIT 5000)"
        )
    }

    fun peekBatch(limit: Int = 50): List<QueuedPoint> {
        val list = mutableListOf<QueuedPoint>()
        val db = readableDatabase
        db.rawQuery(
            "SELECT id, payload FROM gps_queue ORDER BY id ASC LIMIT ?",
            arrayOf(limit.toString())
        ).use { cursor ->
            while (cursor.moveToNext()) {
                list.add(
                    QueuedPoint(
                        rowId = cursor.getLong(0),
                        payloadJson = cursor.getString(1)
                    )
                )
            }
        }
        return list
    }

    fun deleteIds(ids: List<Long>) {
        if (ids.isEmpty()) return
        val placeholders = ids.joinToString(",") { "?" }
        val args = ids.map { it.toString() }.toTypedArray()
        writableDatabase.delete("gps_queue", "id IN ($placeholders)", args)
    }

    fun count(): Int {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM gps_queue", null).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }
}
