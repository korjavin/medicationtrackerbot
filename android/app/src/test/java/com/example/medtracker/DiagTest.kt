package com.example.medtracker

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagTest {
    private val base = "app.example.com"

    @Test
    fun redactsHostsAndCert() {
        val out = Diag.redact(
            """{"rp":"abc.app.example.com","message":"origin android:apk-key-hash:AbC-12_x= at https://APP.example.com/"}""",
            base,
        )
        assertFalse(out, out.contains("abc"))
        assertFalse(out, out.lowercase().contains("example.com"))
        assertTrue(out, Regex("<sub-[0-9a-f]{6}>\\.<base>").containsMatchIn(out))
        assertTrue(out, out.contains("android:apk-key-hash:<cert>"))
        assertTrue(out, out.contains("https://<base>/"))
        // Stable per label, different across labels.
        assertEquals(Diag.redact("abc.$base", base), Diag.redact("ABC.$base", base))
        assertFalse(Diag.redact("abc.$base", base) == Diag.redact("abd.$base", base))
    }

    @Test
    fun appendIsOneLineAndCapped() {
        var log = ""
        for (i in 1..Diag.CAP + 5) log = Diag.append(log, "entry $i\nsecond line", base, "T")
        val lines = log.lines()
        assertEquals(Diag.CAP, lines.size)
        assertEquals("T entry 6 second line", lines.first())
        assertEquals("T entry ${Diag.CAP + 5} second line", lines.last())
        assertTrue(Diag.append("", "x".repeat(10_000), base, "T").length <= 2000)
    }

    /** bd med-4kmt.13: of the log cut's clean, unfinished and no-folder lines each keeps its latest, every other kind stays. */
    @Test
    fun onlyTheQuietLinesOfTheLogCutReplaceTheirPredecessor() {
        val others = listOf(
            "shell log cut cut bytes=60 size=224 ms=3", "shell log cut cut bytes=60 size=224 unsynced IOException ms=3",
            "shell log cut bad size=9 ms=3", "shell log cut changed size=9 ms=3", "shell log cut error IOException ms=3",
            "shell log cut no-log ms=3", "shell log cut no-lock ms=3", "shell log cut in-use ms=3",
            "shell manifest cut cut bytes=60 size=224 ms=3", "shell manifest cut bad size=9 ms=3", "shell manifest cut no-current ms=3",
            "shell manifest cut no-name ms=3", "shell manifest cut no-file ms=3", "shell manifest cut error IOException ms=3",
            "page hello: shell log cut clean size=9 ms=3",
            "page hello: shell engine sqlite webview=113", "shell engine sqlite", "shell engine sqlite webview=1 ms=3",
        )
        var log = ""
        for (round in 1..2) for (o in others) {
            log = Diag.append(log, "shell log cut clean size=$round ms=1", base, "T")
            log = Diag.append(log, "shell manifest cut clean size=$round ms=1", base, "T")
            log = Diag.append(log, "shell log cut unfinished size=$round ms=1", base, "T")
            log = Diag.append(log, "shell log cut no-folder ms=$round", base, "T")
            for (e in listOf("leveldb", "sqlite", "both", "none")) log = Diag.append(log, "shell engine $e webview=161.0.8215.0", base, "T")
            log = Diag.append(log, o, base, "T")
        }
        log = Diag.append(log, "shell log cut clean size=7 ms=2", base, "T8")
        log = Diag.append(log, "shell log cut unfinished size=6 ms=0", base, "T9")
        log = Diag.append(log, "shell manifest cut clean size=5 ms=1", base, "T10")
        log = Diag.append(log, "shell log cut no-folder ms=0", base, "T11")
        for (e in listOf("leveldb", "sqlite", "both", "none")) log = Diag.append(log, "shell engine $e webview=161.0.8215.0", base, "T12")
        val quiet = listOf("T8 shell log cut clean size=7 ms=2", "T9 shell log cut unfinished size=6 ms=0", "T10 shell manifest cut clean size=5 ms=1", "T11 shell log cut no-folder ms=0",
            "T12 shell engine leveldb webview=161.0.8215.0", "T12 shell engine sqlite webview=161.0.8215.0", "T12 shell engine both webview=161.0.8215.0", "T12 shell engine none webview=161.0.8215.0")
        assertEquals((others + others).map { "T $it" } + quiet, log.lines())
    }

    // Lines stored by older shells carried the SDK message (it can echo a record value).
    @Test
    fun scrubCutsLegacyHealthErrorMessages() {
        val log = "T health query steps error IllegalArgumentException: value 12345 out of range\n" +
            "T health query  error IOException: boom\nT health steps denied\nT page hello: world"
        assertEquals(
            "T health query steps error IllegalArgumentException\nT health query  error IOException\nT health steps denied\nT page hello: world",
            Diag.scrub(log),
        )
    }
}
