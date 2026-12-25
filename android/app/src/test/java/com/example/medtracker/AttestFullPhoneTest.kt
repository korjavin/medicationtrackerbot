package com.example.medtracker

import android.content.Context
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyPairGeneratorSpi
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration

/** The phone's key store, which outlives the process: only names, each with the number of the key made for it. */
private val keys = mutableMapOf<String, Int>()
private var made = 0

class FakeKeyStore : KeyStoreSpi() {
    override fun engineContainsAlias(alias: String) = alias in keys
    override fun engineDeleteEntry(alias: String) { keys.remove(alias) }
    override fun engineAliases(): Enumeration<String> = Collections.enumeration(keys.keys)
    override fun engineSize() = keys.size
    override fun engineLoad(stream: InputStream?, password: CharArray?) = Unit
    override fun engineStore(stream: OutputStream?, password: CharArray?) = Unit
    override fun engineIsKeyEntry(alias: String) = alias in keys
    override fun engineIsCertificateEntry(alias: String) = false
    override fun engineGetKey(alias: String, password: CharArray?): Key? = null
    override fun engineGetCertificate(alias: String): Certificate? = null
    override fun engineGetCertificateChain(alias: String): Array<Certificate>? = null
    override fun engineGetCertificateAlias(cert: Certificate?): String? = null
    override fun engineGetCreationDate(alias: String): Date? = null
    override fun engineSetKeyEntry(alias: String, key: Key?, password: CharArray?, chain: Array<out Certificate>?) = Unit
    override fun engineSetKeyEntry(alias: String, key: ByteArray?, chain: Array<out Certificate>?) = Unit
    override fun engineSetCertificateEntry(alias: String, cert: Certificate?) = Unit
}

class FakeKeyMaker : KeyPairGeneratorSpi() {
    private var alias = ""
    override fun initialize(keysize: Int, random: SecureRandom?) = Unit
    override fun initialize(params: AlgorithmParameterSpec, random: SecureRandom?) { alias = (params as KeyGenParameterSpec).keystoreAlias }
    override fun generateKeyPair(): KeyPair {
        keys[alias] = ++made
        return KeyPair(null, null)
    }
}

@Suppress("DEPRECATION")
class FakeKeys : Provider("AndroidKeyStore", 1.0, "") {
    init {
        put("KeyStore.AndroidKeyStore", FakeKeyStore::class.java.name)
        put("KeyPairGenerator.EC", FakeKeyMaker::class.java.name)
    }
}

/** bd med-vy29: the trial's pass and key names on a full phone. Play and our server are asked only after [Attest.key]. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class AttestFullPhoneTest {
    private val c: Context = RuntimeEnvironment.getApplication()
    private val trial get() = c.getSharedPreferences(Attest.PREFS, Context.MODE_PRIVATE)
    private fun disk() = trial.all.toMap()

    @Before
    fun start() {
        keys.clear()
        made = 0
        Security.addProvider(FakeKeys())
        assertTrue(KeyPairGenerator.getInstance("EC", "AndroidKeyStore").provider is FakeKeys)
    }

    @After
    fun tidy() {
        Security.removeProvider("AndroidKeyStore")
        FullDisk.spare(c).delete()
    }

    private fun full(spare: Boolean, body: () -> Unit) {
        assertTrue(FullDisk.save(c, trial, trial.edit())) // makes the spare
        val phone = FullPhone(File(c.dataDir, "shared_prefs/${Attest.PREFS}.xml"), spare)
        try { body() } finally { phone.end() }
    }

    private fun error(body: () -> Unit) = runCatching(body).exceptionOrNull()?.let { (it as Attest.Failure).message }

    /** The page's attest.setPass: its error, or null. */
    private fun setPass(pass: String): String? {
        var got: Pair<Any?, String?>? = null
        Attest(c).handle("attest.setPass", JSONObject().put("pass", pass)) { r, e -> got = r to e }
        val end = System.nanoTime() + 10_000_000_000
        while (got == null && System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(5)
        }
        return got!!.second
    }

    @Test
    fun withRoomEverythingIsStoredAsBefore() {
        assertEquals(null, setPass("p1"))
        val a = Attest(c)
        assertEquals("wg-attest-1", a.key())
        assertEquals("the same key again", "wg-attest-1", a.key())
        a.attested("wg-attest-1")
        full(false) {} // a new process
        assertEquals(mapOf("pass" to "p1", "keyN" to 1, "alias" to "wg-attest-1", "attested" to "wg-attest-1"), disk())
        assertEquals("wg-attest-1", Attest(c).key())
        assertEquals(1, made)
        assertEquals(null, setPass(""))
        assertFalse("pass" in disk())
    }

    @Test
    fun aPassOnAFullPhone() {
        for (spare in listOf(true, false)) {
            assertEquals(null, setPass("old"))
            full(spare) { assertEquals("spare=$spare", if (spare) null else "prefs", setPass("new")) }
            assertEquals("spare=$spare", if (spare) "new" else "old", disk()["pass"])
        }
    }

    /** A key whose name only this process knew would be made anew after it, and a new key costs the person's trial. */
    @Test
    fun aKeyIsUsedOnlyOnceItsNameIsOnTheDisk() {
        assertEquals(null, setPass("p1")) // the file is there
        full(true) { assertEquals("wg-attest-1", Attest(c).key()) }
        assertEquals("wg-attest-1", Attest(c).key())
        assertEquals("the key the server was told of", 1, made)

        keys.clear() // after a restore
        full(false) {
            val a = Attest(c)
            for (i in 1..2) assertEquals("prefs", error { a.key() })
            assertEquals("a second try takes the same key", 2, made)
        }
        assertEquals("wg-attest-2", Attest(c).key())
        assertEquals("p1", disk()["pass"])
    }

    @Test
    fun aKeyIsCalledAttestedOnlyWhenThatIsOnTheDisk() {
        for (spare in listOf(true, false)) {
            trial.edit().clear().putString("alias", "k").putString("attested", "before").commit()
            full(spare) {
                assertEquals("spare=$spare", if (spare) null else "prefs", error { Attest(c).attested("k") })
                assertEquals("this process says the same", if (spare) "k" else "before", trial.getString("attested", null))
            }
            assertEquals("spare=$spare", if (spare) "k" else "before", disk()["attested"])
        }
    }

    /** Each signed request has its own number, stored before it is used: the server refuses one it has seen. */
    @Test
    fun aFullPhoneStillCountsTheRequestsAndNeverReusesANumber() {
        assertEquals("with room, as before", 1L, Attest(c).counter())
        for (n in 2L..3L) { // each refused once, each in a process of its own
            full(true) { assertEquals(n, Attest(c).counter()) }
            assertEquals("on the disk", n, disk()["counter"])
        }
        full(false) { assertEquals("no number is given out", "prefs", error { Attest(c).counter() }) }
        assertEquals(3L, disk()["counter"])
        assertEquals("with room again", 4L, Attest(c).counter())
    }

    @Test
    fun aDroppedKeyStaysGone() {
        trial.edit().putString("alias", "k").putString("attested", "k").putLong("counter", 7).putInt("keyN", 1).putString("pass", "p").commit()
        keys["k"] = 1
        full(true) { Attest(c).drop() }
        assertEquals(mapOf("keyN" to 1, "pass" to "p"), disk())
        assertTrue(keys.isEmpty())
    }
}
