package com.example.medtracker

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * bd med-4kmt.8, acceptance 11: the second copy of the records "isn't sent anywhere". None of the three
 * backup lists (cloud backup, device transfer, the rules before Android 12) may name the copy directory
 * or the prefs file with its promotion time and tooLarge.
 */
class BackupRulesTest {
    private val secret = listOf("no_backup/copy", "shared_prefs/${Copy.FILE}.xml")
    private val dirs = mapOf("root" to "", "file" to "files", "database" to "databases", "sharedpref" to "shared_prefs")

    /** What a list includes, as paths in the data directory. */
    private fun includes(list: Element): List<String> = list.getElementsByTagName("include").let { n -> List(n.length) { n.item(it) as Element } }.map {
        val base = dirs[it.getAttribute("domain").removePrefix("device_")] ?: error("unknown domain ${it.getAttribute("domain")}")
        File(base, it.getAttribute("path")).normalize().path.trim('/')
    }

    /** The included paths that hold, are, or lie in one of [secret]. */
    private fun leaks(paths: List<String>) = paths.filter { p ->
        secret.any { s -> p.isEmpty() || p == "." || s == p || s.startsWith("$p/") || p.startsWith("$s/") || "$p.xml" == s }
    }

    private fun lists(): Map<String, List<String>> = listOf("data_extraction_rules" to "cloud-backup", "data_extraction_rules" to "device-transfer", "backup_rules" to "full-backup-content")
        .associate { (file, tag) ->
            val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File("src/main/res/xml/$file.xml"))
            val found = doc.getElementsByTagName(tag)
            assertEquals("$tag in $file.xml", 1, found.length)
            tag to includes(found.item(0) as Element)
        }

    @Test
    fun noBackupListNamesTheCopyOrItsSettings() {
        for ((list, paths) in lists()) {
            assertTrue("$list includes nothing, which means everything", paths.isNotEmpty())
            assertEquals("$list backs up the second copy", emptyList<String>(), leaks(paths))
        }
    }

    @Test
    fun theCheckSeesALeak() {
        val leaking = listOf("no_backup", "no_backup/copy", "no_backup/copy/older", "shared_prefs", "shared_prefs/wg_local_copy.xml", "shared_prefs/wg_local_copy", "")
        assertEquals(leaking, leaks(leaking + "shared_prefs/wg_trial.xml" + "no_backup/move"))
    }
}
