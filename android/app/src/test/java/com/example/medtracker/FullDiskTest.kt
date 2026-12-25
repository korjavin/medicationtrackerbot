package com.example.medtracker

import android.content.Context
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.io.File

/**
 * A full phone as a settings file meets it: the last stored values are its .bak and the file beside it can't be
 * written. With [spare], until [FullDisk] gives its spare file up.
 */
internal class FullPhone(private val xml: File, spare: Boolean) {
    private val real = FullDisk.spare

    init {
        assertTrue(xml.renameTo(File(xml.path + ".bak")) && xml.mkdir() && File(xml, "x").createNewFile())
        FullDisk.spare = { c ->
            object : File(real(c).path) {
                override fun delete() = if (!spare) false else super.delete().also { if (it && xml.isDirectory) xml.deleteRecursively() }
            }
        }
    }

    /** Room again, and the process is gone: the next one knows only what the disk has. */
    fun end() {
        FullDisk.spare = real
        if (xml.isDirectory) xml.deleteRecursively()
        ReflectionHelpers.setStaticField(Class.forName("android.app.ContextImpl"), "sSharedPrefsCache", null)
    }
}

/** bd med-ehnp: settings a full phone refuses. The reminders' own cases: NotificationsTest. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class FullDiskTest {
    private val c = RuntimeEnvironment.getApplication()
    private val file = File(c.dataDir, "shared_prefs/qa.xml")
    private val spare = FullDisk.spare(c)
    private fun prefs() = c.getSharedPreferences("qa", Context.MODE_PRIVATE)
    private fun save(n: Int) = prefs().let { FullDisk.save(c, it, it.edit().putInt("n", n)) }

    @After
    fun tidy() {
        spare.delete()
    }

    @Test
    fun aRefusedWriteGetsTheSparesRoom() {
        assertTrue(save(1))
        assertEquals("made while there is room", FullDisk.SPARE.toLong(), spare.length())
        val phone = FullPhone(file, spare = true)
        prefs().edit().putString("host", "a.test").apply() // refused too; the save takes it along
        assertTrue(save(2))
        assertEquals("it took the room back", FullDisk.SPARE.toLong(), spare.length())
        phone.end()
        assertEquals(mapOf("n" to 2, "host" to "a.test"), prefs().all.toMap())
    }

    @Test
    fun withoutTheSpareTheOldValuesStayWhole() {
        assertTrue(save(1))
        val phone = FullPhone(file, spare = false)
        assertFalse(save(2))
        assertEquals("this process goes on with the new ones", 2, prefs().getInt("n", 0))
        phone.end()
        assertEquals(mapOf("n" to 1), prefs().all.toMap())
        assertTrue(save(3))
    }
}
