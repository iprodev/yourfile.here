package app.yourfile.here

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import android.system.Os
import android.system.OsConstants
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import kotlin.concurrent.thread

/**
 * The app's one screen, and what the interface asks of Android through the
 * "app.yourfile.here/device" channel (lib/src/device.dart):
 *
 * - pick: the system's file picker. Each file comes back as a file descriptor
 *   open on it, which the core reads where the file is; one that can't be
 *   read that way (not a plain file) comes as a copy in the app's cache.
 * - pickFolder: the system's folder picker. Every file under the folder comes
 *   back the same way, named by its path from the folder up ("Trip/Day 1/a.jpg").
 * - opening / incoming: what the app was opened with, or handed while open:
 *   a yourfile.here link that was tapped, or files or a text another app
 *   shared to it.
 * - busy: a transfer is under way, so the app must keep running in the
 *   background (TransferService).
 * - forget: lets go of the copies in the cache.
 */
class MainActivity : FlutterActivity() {
    private var channel: MethodChannel? = null
    private var picking: MethodChannel.Result? = null

    // What the app was handed before the interface asked: kept for when it does.
    private var opening: Map<String, Any?>? = null
    private var preparing = false
    private var asked: MethodChannel.Result? = null
    private var listening = false
    private var askedToNotify = false
    private var multicast: WifiManager.MulticastLock? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "app.yourfile.here/device").also {
            it.setMethodCallHandler { call, result ->
                when (call.method) {
                    "pick" -> pick(result)
                    "pickFolder" -> pickFolder(result)
                    "opening" -> {
                        listening = true
                        when {
                            opening != null -> {
                                result.success(opening)
                                opening = null
                            }
                            preparing -> asked = result
                            else -> result.success(null)
                        }
                    }
                    "busy" -> {
                        busy(call.argument<Boolean>("on") == true, call.argument<String>("title"), call.argument<String>("text"))
                        result.success(null)
                    }
                    "forget" -> {
                        thread { File(cacheDir, COPIES).deleteRecursively() }
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Other devices on the network answer by name (mDNS): without this lock
        // Wi-Fi drops those answers before the app sees them.
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            multicast = wifi.createMulticastLock("yourfile.here").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            // Devices that tell their address plainly still connect.
        }
        // Not when Android brings the screen back with an intent it already delivered.
        if (savedInstanceState == null) read(intent)
    }

    override fun onDestroy() {
        try {
            multicast?.release()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        read(intent)
    }

    /** What an intent hands the app, if anything: a link, a text, or files (read on another thread). */
    private fun read(intent: Intent?) {
        intent ?: return
        when (intent.action) {
            Intent.ACTION_VIEW -> intent.dataString?.let { deliver(mapOf("link" to it)) }
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE -> {
                val uris = streams(intent)
                val text = intent.getStringExtra(Intent.EXTRA_TEXT)
                if (uris.isNotEmpty()) {
                    preparing = true
                    thread {
                        val items = uris.mapNotNull(::item)
                        runOnUiThread {
                            preparing = false
                            deliver(mapOf("items" to items))
                        }
                    }
                } else if (!text.isNullOrBlank()) {
                    deliver(mapOf("text" to text))
                }
            }
        }
    }

    private fun deliver(incoming: Map<String, Any?>) {
        val waiting = asked
        when {
            waiting != null -> {
                asked = null
                waiting.success(incoming)
            }
            listening -> channel?.invokeMethod("incoming", incoming)
            else -> opening = incoming
        }
    }

    @Suppress("DEPRECATION")
    private fun streams(intent: Intent): List<Uri> =
        if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty().filterNotNull()
        } else {
            listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
        }

    private fun pick(result: MethodChannel.Result) {
        if (picking != null) return result.success(emptyList<Any>())
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        picking = result
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, PICK)
        } catch (_: ActivityNotFoundException) {
            picking = null
            result.success(emptyList<Any>())
        }
    }

    private fun pickFolder(result: MethodChannel.Result) {
        if (picking != null) return result.success(NO_FOLDER)
        picking = result
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER)
        } catch (_: ActivityNotFoundException) {
            picking = null
            result.success(NO_FOLDER)
        }
    }

    /**
     * What's in a picked folder: its files as items to send, or `tooMany` when
     * there are more than can go at once (each is an open file descriptor, and
     * before Android 9 an app may hold about a thousand of everything).
     */
    private fun folder(tree: Uri): Map<String, Any?> {
        val most = if (Build.VERSION.SDK_INT >= 28) MOST_FILES else MOST_FILES_BEFORE_9
        val found = mutableListOf<Pair<Uri, String>>()
        val all = try {
            val root = DocumentsContract.getTreeDocumentId(tree)
            walk(tree, root, nameOf(DocumentsContract.buildDocumentUriUsingTree(tree, root)), 1, found, most)
        } catch (_: Exception) {
            // A folder that can't be listed is an empty one.
            found.clear()
            true
        }
        if (!all) return mapOf("items" to emptyList<Any>(), "tooMany" to true)
        return mapOf("items" to found.mapNotNull { (uri, path) -> item(uri, path) }, "tooMany" to false)
    }

    /**
     * Lists the files under a folder into `found`, each with its path from
     * the picked folder up, in the order of their names. False once there are
     * more than `most`.
     */
    private fun walk(tree: Uri, id: String, prefix: String, depth: Int, found: MutableList<Pair<Uri, String>>, most: Int): Boolean {
        // Each child's id and name, and whether it's a folder.
        val children = mutableListOf<Triple<String, String, Boolean>>()
        contentResolver.query(
            DocumentsContract.buildChildDocumentsUriUsingTree(tree, id),
            arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE),
            null,
            null,
            null,
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                if (cursor.isNull(0) || cursor.isNull(1)) continue
                val name = cursor.getString(1).replace('/', '_').ifBlank { "file" }
                children.add(Triple(cursor.getString(0), name, !cursor.isNull(2) && cursor.getString(2) == Document.MIME_TYPE_DIR))
            }
        }
        children.sortBy { it.second }
        for ((child, name, isFolder) in children) {
            if (isFolder) {
                if (depth < MOST_DEPTH && !walk(tree, child, "$prefix/$name", depth + 1, found, most)) return false
            } else if (name.lowercase() !in SYSTEM_FILES) {
                if (found.size >= most) return false
                found.add(DocumentsContract.buildDocumentUriUsingTree(tree, child) to "$prefix/$name")
            }
        }
        return true
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == PICK_FOLDER) {
            val result = picking ?: return
            picking = null
            val tree = if (resultCode == RESULT_OK) data?.data else null
            thread {
                val picked = if (tree == null) NO_FOLDER else folder(tree)
                runOnUiThread { result.success(picked) }
            }
            return
        }
        if (requestCode != PICK) {
            @Suppress("DEPRECATION")
            return super.onActivityResult(requestCode, resultCode, data)
        }
        val result = picking ?: return
        picking = null
        val uris = mutableListOf<Uri>()
        if (resultCode == RESULT_OK) {
            val clip = data?.clipData
            if (clip != null) {
                for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add)
            } else {
                data?.data?.let(uris::add)
            }
        }
        thread {
            val items = uris.mapNotNull(::item)
            runOnUiThread { result.success(items) }
        }
    }

    /**
     * Something to send, as the interface passes it to the core: a file
     * descriptor open on it (the core's from here on, to close) and its name,
     * or the path of a copy when it isn't a file that can be read in parts.
     * `named`: the name it goes by instead of its own, for a file in a picked
     * folder (its path from the folder up; a copy keeps only its own name).
     */
    private fun item(uri: Uri, named: String? = null): Map<String, Any?>? {
        val name = named ?: nameOf(uri)
        try {
            contentResolver.openFileDescriptor(uri, "r")?.let { opened ->
                if (OsConstants.S_ISREG(Os.fstat(opened.fileDescriptor).st_mode)) {
                    return mapOf("fd" to opened.detachFd(), "name" to name, "path" to "")
                }
                opened.close()
            }
        } catch (_: Exception) {
            // Some apps only hand out a stream: copied below.
        }
        return try {
            val folder = File(File(cacheDir, COPIES), System.nanoTime().toString()).apply { mkdirs() }
            val copy = File(folder, name.substringAfterLast('/'))
            contentResolver.openInputStream(uri)?.use { input -> copy.outputStream().use { input.copyTo(it) } } ?: return null
            mapOf("fd" to -1, "name" to name, "path" to copy.path)
        } catch (_: Exception) {
            null
        }
    }

    private fun nameOf(uri: Uri): String {
        var name: String? = null
        try {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst() && !cursor.isNull(0)) name = cursor.getString(0)
            }
        } catch (_: Exception) {
        }
        // No folders in a name, whatever the other app says it is.
        return (name ?: uri.lastPathSegment ?: "file").substringAfterLast('/').ifBlank { "file" }
    }

    private fun busy(on: Boolean, title: String?, text: String?) {
        val service = Intent(this, TransferService::class.java)
        if (!on) {
            stopService(service)
            return
        }
        // The notification that says a transfer is running needs the person's leave
        // from Android 13 on; asked once, the first time there's one to show.
        if (Build.VERSION.SDK_INT >= 33 && !askedToNotify &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askedToNotify = true
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY)
        }
        service.putExtra(TransferService.TITLE, title).putExtra(TransferService.TEXT, text)
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(service) else startService(service)
        } catch (_: Exception) {
            // Android won't start it from the background: the transfer runs while the app is in front.
        }
    }

    private companion object {
        const val PICK = 4701
        const val NOTIFY = 4702
        const val PICK_FOLDER = 4703
        const val COPIES = "picked"

        // As many files as the core sends at once (MAX_FILES in app/core/src/offer.rs),
        // as deep as it keeps folders, and the files it leaves out (files.rs).
        const val MOST_FILES = 1000
        const val MOST_FILES_BEFORE_9 = 400
        const val MOST_DEPTH = 16
        val SYSTEM_FILES = setOf(".ds_store", "thumbs.db", "desktop.ini")
        val NO_FOLDER: Map<String, Any?> = mapOf("items" to emptyList<Any>(), "tooMany" to false)
    }
}
