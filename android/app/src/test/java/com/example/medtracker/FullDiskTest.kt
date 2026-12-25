package com.example.medtracker

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.io.IOException

/** bd med-ehnp: settings a full phone refuses. The reminders' own cases: NotificationsTest. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class FullDiskTest {
    private val c = RuntimeEnvironment.getApplication()
    private val file = File(c.dataDir, "shared_prefs/qa.xml")
    private val backup = File(file.path + ".bak")
    private fun prefs() = c.getSharedPreferences("qa", Context.MODE_PRIVATE)
    private fun nextProcess() = ReflectionHelpers.setStaticField(Class.forName("android.app.ContextImpl"), "sSharedPrefsCache", null)

    @Test
    fun aRefusedWriteIsReadBackByTheNextProcessAsItWasInMemory() {
        assertTrue(prefs().edit().putString("host", "old.test").putString("gone", "x".repeat(400)).commit())
        assertTrue(file.renameTo(backup) && file.mkdir() && File(file, "x").createNewFile())
        prefs().edit().putBoolean("yes", true).putInt("n", -3).apply() // refused too; the later save takes it along
        val text = "<a href=\"x\">&amp; 'é' \uD83D\uDC8A\n</a>"
        assertTrue(FullDisk.save(c, "qa", prefs().edit().putString("host", text).putLong("at", 1L shl 40).remove("gone")))
        val memory = prefs().all.toMap()
        assertEquals(setOf("host", "yes", "n", "at"), memory.keys)
        assertTrue(file.deleteRecursively())
        nextProcess()
        assertEquals(memory, prefs().all.toMap())
        assertTrue("room again: Android's own write", FullDisk.save(c, "qa", prefs().edit().putInt("n", 4)))
        nextProcess()
        assertEquals(memory + ("n" to 4), prefs().all.toMap())
    }

    @Test
    fun nothingToOverwriteIsReported() {
        c.deleteSharedPreferences("qa")
        // Both, or Android moves the one aside and writes.
        for (f in listOf(file, backup)) assertTrue(f.mkdirs() && File(f, "x").createNewFile())
        assertFalse(FullDisk.save(c, "qa", prefs().edit().putInt("n", 1)))
        for (f in listOf(file, backup)) f.deleteRecursively()
    }

    /** A disk that takes no more than the old file had: the reminders furthest away go first, only there. */
    @Test
    fun aListTooLongForTheOldFileLosesItsLastReminders() {
        val f = File(c.cacheDir, "list.xml").apply { writeText("o".repeat(600)) }
        val full = { to: File, bytes: ByteArray ->
            to.writeBytes(bytes.take(600).toByteArray()) // it stops halfway
            if (bytes.size > 600) throw IOException("No space left")
        }
        val rows = listOf(500, 100, 400, 300, 200).map { JSONObject().put("fireAtUnix", it).put("body", "b".repeat(80)) }
        assertTrue(FullDisk.overwrite(f, mutableMapOf("host" to "a.test", "rows" to JSONArray(rows).toString()), Notifications::dropLast, full))
        val left = f.readText()
        assertTrue(left.endsWith("</map>\n") && "a.test" in left)
        assertEquals(listOf("100", "200", "300"), Regex("fireAtUnix&quot;:(\\d+)").findAll(left).map { it.groupValues[1] }.toList())

        f.writeText("o".repeat(600))
        assertFalse("nothing to leave out", FullDisk.overwrite(f, mutableMapOf("host" to "h".repeat(800)), { false }, full))
        assertEquals("the old file is whole again", "o".repeat(600), f.readText())
    }
}
