package com.example.medtracker

import java.security.MessageDigest

/**
 * The passkey ceremony log (bd med-nt9p.22): the page's `diag.append` entries
 * and the shell's own lines, one per line, redacted before they are stored and
 * capped, so "Copy diagnostics" can be pasted into a bead. Pure, unit-tested on
 * the CI runner; MainActivity keeps the text in its own SharedPreferences file.
 */
object Diag {
    const val CAP = 200
    private const val MAX_LINE = 2000

    /**
     * The log cut's kinds that say "nothing was wrong and nothing was done" (LogCut.kt; no-folder: a phone that
     * only ever had an account). They come with every process start, reminders included, so each keeps only its
     * latest line: they must not push out the line about a real cut. Every other kind stays. Each kind of each file has its own:
     * a clean MANIFEST says nothing about the log. unfinished: a new WebView leaves such an end until the app is opened.
     * engine (bd med-78aw): the latest line of each kind ever found, so a phone that changed from one to the other shows both.
     */
    private val QUIET = Regex("^\\S+ shell ((?:log|manifest) cut (?:clean|unfinished)(?= )|log cut no-folder(?= )|engine (?:leveldb|sqlite|both|none)(?= webview=))(?:(?: size=\\d+)? ms=\\d+| webview=\\S+)$")

    private fun quietKind(line: String) = QUIET.find(line)?.groupValues?.get(1)

    /** [log] plus one redacted line, keeping the last [CAP] lines. */
    fun append(log: String, line: String, base: String, time: String): String {
        val entry = "$time ${redact(line, base)}".replace(Regex("[\\r\\n]+"), " ").take(MAX_LINE)
        val old = log.lines().filter { it.isNotEmpty() }
        val kind = quietKind(entry)
        val kept = if (kind != null) old.filterNot { quietKind(it) == kind } else old
        return (kept + entry).takeLast(CAP).joinToString("\n")
    }

    /**
     * Older shells logged `health <op> <type> error <Class>: <message>` (SDK text can echo a record
     * value); the log outlives app updates, so cut the message from any such stored line.
     */
    fun scrub(log: String): String =
        Regex("(health [^\\n]*? error \\w+):[^\\n]*").replace(log, "$1")

    /**
     * The spike's rule (bd med-nt9p.4): the base domain becomes `<base>`, each
     * account label `<sub-xxxxxx>` (a short SHA-256, so two accounts stay
     * distinguishable with no raw label kept), the FOR_APP origin's cert hash `<cert>`.
     */
    fun redact(s: String, base: String): String {
        val noCert = s.replace(Regex("android:apk-key-hash:[A-Za-z0-9_\\-+/=]+"), "android:apk-key-hash:<cert>")
        if (base.isEmpty()) return noCert
        val re = Regex("([A-Za-z0-9-]+)\\." + Regex.escape(base), RegexOption.IGNORE_CASE)
        return re.replace(noCert) { m -> "<sub-${tag(m.groupValues[1].lowercase())}>.<base>" }
            .replace(base, "<base>", ignoreCase = true)
    }

    private fun tag(label: String): String =
        MessageDigest.getInstance("SHA-256").digest(label.toByteArray())
            .take(3).joinToString("") { "%02x".format(it) }
}
