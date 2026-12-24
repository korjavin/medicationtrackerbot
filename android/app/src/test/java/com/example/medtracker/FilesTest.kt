package com.example.medtracker

import android.content.Intent
import android.app.Activity
import android.content.ClipData
import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Bundle
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowToast
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class FilesTest {
    @Test
    fun captureGalleryAndNonMediaSelectTheirOwnIntents() {
        val pick = Intent(Intent.ACTION_GET_CONTENT)
        val single = WebChromeClient.FileChooserParams.MODE_OPEN
        val output = Uri.parse("content://example/photos/test.jpg")
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, output)

        val direct = Files.chooserIntent(pick, camera, true, listOf("image/*"), single)
        assertSame(camera, direct)
        assertEquals(MediaStore.ACTION_IMAGE_CAPTURE, direct.action)
        assertEquals(output, direct.getParcelableExtra<Uri>(MediaStore.EXTRA_OUTPUT))

        val denied = Files.chooserIntent(pick, null, true, listOf("image/*"), single)
        assertEquals(MediaStore.ACTION_PICK_IMAGES, denied.action)
        val gallery = Files.chooserIntent(pick, null, false, listOf("image/*"), single)
        assertEquals(MediaStore.ACTION_PICK_IMAGES, gallery.action)
        assertEquals("image/*", gallery.type)
        assertNull(gallery.getParcelableArrayExtra(Intent.EXTRA_INITIAL_INTENTS))
        val restore = Files.chooserIntent(pick, null, false, null, single)
        assertEquals(Intent.ACTION_CHOOSER, restore.action)
        assertSame(pick, restore.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
        assertNull(restore.getParcelableArrayExtra(Intent.EXTRA_INITIAL_INTENTS))
        val video = Files.chooserIntent(pick, null, false, listOf("video/*"), single)
        assertEquals("video/*", video.type)
        val mixed = Files.chooserIntent(pick, null, false, listOf("image/*", "video/*"), single)
        assertEquals(MediaStore.ACTION_PICK_IMAGES, mixed.action)
        assertNull(mixed.type)
        val multi = Files.chooserIntent(pick, null, false, listOf("image/*"), WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
        assertEquals(MediaStore.getPickImagesMaxLimit(), multi.getIntExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, 0))
    }

    @Test
    @Config(sdk = [31])
    fun android12GalleryUsesTheDocumentChooser() {
        val pick = Intent(Intent.ACTION_GET_CONTENT)
        val gallery = Files.chooserIntent(pick, null, false, listOf("image/*"), WebChromeClient.FileChooserParams.MODE_OPEN)
        assertEquals(Intent.ACTION_CHOOSER, gallery.action)
        assertSame(pick, gallery.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
    }

    @Test
    fun pickerResultPassesUrisAndCancellationToWebView() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val files = Files(activity, pickerFileUri = { Uri.fromFile(it) }, copyAsync = { job ->
            Thread(job).apply { start(); join() }
        }) { null }
        val field = Files::class.java.getDeclaredField("chooser").apply { isAccessible = true }
        val pickerField = Files::class.java.getDeclaredField("pickerResult").apply { isAccessible = true }
        var received: Array<Uri>? = null
        var callbackOnMain = false
        val callback = ValueCallback<Array<Uri>> { received = it; callbackOnMain = Looper.myLooper() == Looper.getMainLooper() }
        val first = Uri.parse("content://media/picker/one")
        val second = Uri.parse("content://media/picker/two")
        val firstBytes = byteArrayOf(1, 2, 3)
        val secondBytes = byteArrayOf(4, 5)
        shadowOf(activity.contentResolver).registerInputStream(first, ByteArrayInputStream(firstBytes))
        shadowOf(activity.contentResolver).registerInputStream(second, ByteArrayInputStream(secondBytes))
        field.set(files, callback)
        pickerField.setBoolean(files, true)
        val clip = ClipData.newRawUri("", first).apply { addItem(ClipData.Item(second)) }
        files.onActivityResult(Files.REQ_CHOOSER, Activity.RESULT_OK, Intent().apply { clipData = clip })
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(callbackOnMain)
        assertEquals(2, received!!.size)
        assertArrayEquals(firstBytes, java.io.File(received!![0].path!!).readBytes())
        assertArrayEquals(secondBytes, java.io.File(received!![1].path!!).readBytes())
        assertTrue(received!![0].path!!.endsWith(".jpg"))
        field.set(files, callback)
        files.onActivityResult(Files.REQ_CHOOSER, Activity.RESULT_OK, Intent().setData(first))
        assertArrayEquals(arrayOf(first), received)
        field.set(files, callback)
        pickerField.setBoolean(files, true)
        val missing = Uri.parse("content://media/picker/missing")
        shadowOf(activity.contentResolver).registerInputStream(missing, object : InputStream() {
            override fun read(): Int = throw IOException("fixture read failure")
        })
        files.onActivityResult(Files.REQ_CHOOSER, Activity.RESULT_OK, Intent().setData(missing))
        shadowOf(Looper.getMainLooper()).idle()
        assertArrayEquals(arrayOf(missing), received)
        field.set(files, callback)
        pickerField.setBoolean(files, true)
        files.onActivityResult(Files.REQ_CHOOSER, Activity.RESULT_CANCELED, null)
        assertNull(received)
    }

    /** The system's own documents: one row, and what was deleted. */
    class Documents : ContentProvider() {
        override fun onCreate() = true
        override fun query(u: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?): Cursor =
            MatrixCursor(p!!).apply { addRow(p.map { if (it == DocumentsContract.Document.COLUMN_SIZE) size else modified }) }
        override fun call(method: String, arg: String?, extras: Bundle?): Bundle { called += method; return Bundle() }
        override fun getType(u: Uri): String? = null
        override fun insert(u: Uri, v: ContentValues?): Uri? = null
        override fun delete(u: Uri, s: String?, a: Array<String>?) = 0
        override fun update(u: Uri, v: ContentValues?, s: String?, a: Array<String>?) = 0
        companion object {
            var size: Long? = 0
            var modified: Long? = 0
            val called = mutableListOf<String>()
        }
    }

    /** bd med-4kmt.19: the process ended behind the save picker. Its empty document must not pass for a backup. */
    @Test
    fun aSaveWhoseProcessEndedLeavesNoEmptyFileAndTouchesNoOther() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        Robolectric.buildContentProvider(Documents::class.java).create("qa.documents")
        val uri = DocumentsContract.buildDocumentUri("qa.documents", "backup")
        val now = System.currentTimeMillis()
        data class Case(val name: String, val size: Long?, val modified: Long?, val bytes: ByteArray, val gone: Boolean)
        for (case in listOf(
            Case("made just now", 0, now, ByteArray(0), true),
            Case("a file with content, to overwrite", 3, now, byteArrayOf(1, 2, 3), false),
            Case("says 0 but holds something", 0, now, byteArrayOf(1), false),
            Case("an old empty file, to overwrite", 0, now - 3_600_000, ByteArray(0), false),
            Case("does not say its size", null, now, ByteArray(0), false),
            Case("does not say its age", 0, null, ByteArray(0), false),
        )) {
            Documents.size = case.size
            Documents.modified = case.modified
            Documents.called.clear()
            ShadowToast.reset()
            shadowOf(activity.contentResolver).registerInputStream(uri, ByteArrayInputStream(case.bytes))
            assertTrue(Files(activity) { null }.onActivityResult(Files.REQ_SAVE, Activity.RESULT_OK, Intent().setData(uri)))
            assertEquals(case.name, if (case.gone) listOf("android:deleteDocument") else emptyList<String>(), Documents.called)
            assertEquals(case.name, "The file could not be saved.", ShadowToast.getTextOfLatestToast())
        }
        ShadowToast.reset()
        assertTrue(Files(activity) { null }.onActivityResult(Files.REQ_SAVE, Activity.RESULT_CANCELED, null))
        assertNull("cancelled: nothing to say", ShadowToast.getTextOfLatestToast())
    }

    @Test
    fun stalePickerCopyDoesNotAnswerANewerChooser() {
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        var pendingCopy: (() -> Unit)? = null
        val files = Files(activity, pickerFileUri = { Uri.fromFile(it) }, copyAsync = { pendingCopy = it }) { null }
        val chooser = Files::class.java.getDeclaredField("chooser").apply { isAccessible = true }
        val picker = Files::class.java.getDeclaredField("pickerResult").apply { isAccessible = true }
        val first = Uri.parse("content://media/picker/one")
        shadowOf(activity.contentResolver).registerInputStream(first, ByteArrayInputStream(byteArrayOf(1)))
        var oldCalls = 0
        var newCalls = 0
        chooser.set(files, ValueCallback<Array<Uri>> { oldCalls++ })
        picker.setBoolean(files, true)
        files.onActivityResult(Files.REQ_CHOOSER, Activity.RESULT_OK, Intent().setData(first))
        chooser.set(files, ValueCallback<Array<Uri>> { newCalls++ })
        Thread { pendingCopy!!() }.apply { start(); join() }
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals(0, oldCalls)
        assertEquals(0, newCalls)
    }
}
