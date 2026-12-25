package com.example.medtracker

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * bd med-4kmt.14.1: none of the three backup lists (cloud backup, device transfer, the rules before
 * Android 12) names the log's directory.
 */
class BackupRulesTest {
    private val secret = "no_backup/log"
    private val dirs = mapOf("root" to "", "file" to "files", "database" to "databases", "sharedpref" to "shared_prefs")

    /** What a list includes, as paths in the data directory. */
    private fun includes(list: Element): List<String> = list.getElementsByTagName("include").let { n -> List(n.length) { n.item(it) as Element } }.map {
        val base = dirs[it.getAttribute("domain").removePrefix("device_")] ?: error("unknown domain ${it.getAttribute("domain")}")
        File("/$base", it.getAttribute("path")).normalize().path.trim('/')
    }

    /** The included paths that hold, are, or lie in [secret]. */
    private fun leaks(paths: List<String>) = paths.filter { it.isEmpty() || "$secret/".startsWith("$it/") || it.startsWith("$secret/") }

    @Test
    fun noBackupListNamesTheLog() {
        for ((file, tag) in listOf("data_extraction_rules" to "cloud-backup", "data_extraction_rules" to "device-transfer", "backup_rules" to "full-backup-content")) {
            val found = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File("src/main/res/xml/$file.xml")).getElementsByTagName(tag)
            assertEquals("$tag in $file.xml", 1, found.length)
            val paths = includes(found.item(0) as Element)
            assertTrue("$tag includes nothing, which means everything", paths.isNotEmpty())
            assertEquals("$tag backs up the log", emptyList<String>(), leaks(paths))
        }
    }

    @Test
    fun theCheckSeesALeak() {
        val leaking = listOf("", "no_backup", "no_backup/log", "no_backup/log/host/active")
        assertEquals(leaking, leaks(leaking + "no_backup/move" + "shared_prefs/wg_trial.xml"))
    }
}
