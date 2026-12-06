package app.yourfile.here

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.UiModeManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import android.provider.Settings
import android.system.Os
import android.system.OsConstants
import androidx.core.content.FileProvider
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
 *   a yourfile.here link that was tapped, files or a text another app
 *   shared to it, or the Quick Settings tile's tap (NearbyTile), which opens
 *   Around you.
 * - busy: a transfer is under way, so the app must keep running in the
 *   background (TransferService).
 * - forget: lets go of the copies in the cache.
 * - wifiSettings: Android's Wi-Fi settings ("Don't see a device?").
 * - tv: whether this is a TV (it opens on Around you, and picks from what it
 *   received: a TV has no file picker of its own).
 * - openFile: a received file, opened in an app that shows it.
 * - hotspot / hotspotStop: a Wi-Fi network of this phone's own for another
 *   device to join, with no internet behind it: a local-only hotspot, or a
 *   Wi-Fi Direct group where the phone won't make one. Its name and password
 *   come back, or why there is none.
 * - push, pushAllow, pushToken, pushOff: the site's announcements as
 *   notifications (Push.kt): whether this build and device can have them and
 *   Android lets the app show them; asking for that (Android 13 and later ask
 *   once by themselves, the first time the app opens); the token they're sent
 *   to, with their channel named in the person's language; none any more. One
 *   tapped comes as what the app was opened with (news).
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

    // The network this phone made for another device to join: a local-only
    // hotspot, or the Wi-Fi Direct group that stands in for one.
    private var hotspot: WifiManager.LocalOnlyHotspotReservation? = null
    private var direct: Pair<WifiP2pManager, WifiP2pManager.Channel>? = null
    private var network: Map<String, Any?>? = null
    private var hotspotAsked: MethodChannel.Result? = null
    private var hotspotStarting = false

    // Asking Android to let the app show notifications, for announcements.
    private var notifyAsked: MethodChannel.Result? = null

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
                    "hotspot" -> startHotspot(result)
                    "tv" -> result.success(tv())
                    "openFile" -> result.success(openFile(call.argument<String>("path")))
                    "wifiSettings" -> {
                        try {
                            startActivity(Intent(Settings.ACTION_WIFI_SETTINGS))
                        } catch (_: ActivityNotFoundException) {
                            // A device without them (a TV, say): nothing opens.
                        }
                        result.success(null)
                    }
                    "hotspotStop" -> {
                        stopHotspot()
                        result.success(null)
                    }
                    "chime" -> {
                        chime(call.argument<String>("kind") == "offer")
                        result.success(null)
                    }
                    "push" -> result.success(mapOf("available" to Push.available(this), "allowed" to notificationsAllowed()))
                    "pushAllow" -> allowNotifications(result)
                    "pushToken" -> {
                        newsChannel(call.argument<String>("name"))
                        Push.token(this) { result.success(it) }
                    }
                    "pushOff" -> {
                        Push.stop(this)
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            }
        }
    }

    /**
     * Something is offered to this device (offer), or a transfer is done: the
     * phone's notification sound and a short vibration, longer for an offer.
     * As its own notifications are: nothing in silent mode or Do not disturb,
     * only the vibration when it's set to vibrate.
     */
    private fun chime(offer: Boolean) {
        try {
            val notifications = getSystemService(NotificationManager::class.java)
            if (notifications != null && notifications.currentInterruptionFilter > NotificationManager.INTERRUPTION_FILTER_ALL) return
            val audio = getSystemService(Context.AUDIO_SERVICE) as AudioManager
            val mode = audio.ringerMode
            if (mode == AudioManager.RINGER_MODE_SILENT) return
            val usage = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            if (mode == AudioManager.RINGER_MODE_NORMAL) {
                RingtoneManager.getRingtone(applicationContext, RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION))?.apply {
                    audioAttributes = usage
                    play()
                }
            }
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                getSystemService(VibratorManager::class.java)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            if (vibrator == null || !vibrator.hasVibrator()) return
            val pattern = if (offer) longArrayOf(0, 180, 90, 180) else longArrayOf(0, 90)
            when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> vibrator.vibrate(
                    VibrationEffect.createWaveform(pattern, -1),
                    VibrationAttributes.createForUsage(VibrationAttributes.USAGE_NOTIFICATION),
                )
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O -> {
                    @Suppress("DEPRECATION")
                    vibrator.vibrate(VibrationEffect.createWaveform(pattern, -1), usage)
                }
                else -> {
                    @Suppress("DEPRECATION")
                    vibrator.vibrate(pattern, -1, usage)
                }
            }
        } catch (_: Exception) {
            // Quietly, then.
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
        // The first time the app opens, Android 13 and later ask whether it
        // may show notifications (announcements, a transfer under way): once.
        // Not on a TV, which has nowhere to show them.
        if (savedInstanceState == null && Build.VERSION.SDK_INT >= 33 && !askedToNotifyBefore() && !tv() &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            askedToNotify = true
            noteAskedToNotify()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY)
        }
    }

    override fun onDestroy() {
        try {
            multicast?.release()
        } catch (_: Exception) {
        }
        stopHotspot()
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        read(intent)
    }

    private fun tv(): Boolean {
        val mode = (getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager)?.currentModeType
        return mode == Configuration.UI_MODE_TYPE_TELEVISION ||
            packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
    }

    /** Opens a received file in an app that shows it (a photo, a video, a document); false if none can. */
    private fun openFile(path: String?): Boolean {
        path ?: return false
        return try {
            val uri = FileProvider.getUriForFile(this, "$packageName.files", File(path))
            val view = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, contentResolver.getType(uri) ?: "*/*")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            startActivity(view)
            true
        } catch (_: IllegalArgumentException) {
            // Not in a folder the provider gives out.
            false
        } catch (_: ActivityNotFoundException) {
            false
        }
    }

    /**
     * What an intent hands the app, if anything: a link, a text, or files (read
     * on another thread); or an announcement's notification, tapped (Firebase
     * opens the app with its message's values), but not again when the app is
     * opened from the recent apps with the intent it was first opened with.
     */
    private fun read(intent: Intent?) {
        intent ?: return
        val news = intent.getStringExtra("nc_id")
        if (news != null) {
            if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
                deliver(
                    mapOf(
                        "news" to mapOf(
                            "id" to news,
                            "url" to intent.getStringExtra("nc_url"),
                            "delivery" to intent.getStringExtra("nc_delivery"),
                        ),
                    ),
                )
            }
            intent.removeExtra("nc_id")
            return
        }
        when (intent.action) {
            Intent.ACTION_VIEW -> intent.dataString?.let { deliver(mapOf("link" to it)) }
            NearbyTile.ACTION_NEARBY -> deliver(mapOf("tab" to "nearby"))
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
            noteAskedToNotify()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY)
        }
        service.putExtra(TransferService.TITLE, title).putExtra(TransferService.TEXT, text)
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(service) else startService(service)
        } catch (_: Exception) {
            // Android won't start it from the background: the transfer runs while the app is in front.
        }
    }

    // ---- Announcements as notifications

    /** Whether Android lets the app show them: its notifications, and their channel, aren't turned off. */
    private fun notificationsAllowed(): Boolean {
        val manager = getSystemService(NotificationManager::class.java)
        if (!manager.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= 26) {
            val news = manager.getNotificationChannel(NEWS_CHANNEL)
            if (news != null && news.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        return true
    }

    /**
     * Asks Android to let the app show notifications: from Android 13 on, the
     * person is asked, unless they've said no for good; then, as on older
     * versions where only they can turn them back on, the app's notification
     * settings open (its channel's, when only that is off). Answers whether it may.
     */
    private fun allowNotifications(result: MethodChannel.Result) {
        if (notificationsAllowed()) return result.success(true)
        if (notifyAsked != null) return result.success(false)
        val granted = Build.VERSION.SDK_INT < 33 ||
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (!granted && (!askedToNotifyBefore() || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))) {
            notifyAsked = result
            askedToNotify = true
            noteAskedToNotify()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY_NEWS)
            return
        }
        val manager = getSystemService(NotificationManager::class.java)
        val settings = if (Build.VERSION.SDK_INT >= 26 && manager.areNotificationsEnabled()) {
            Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                .putExtra(Settings.EXTRA_CHANNEL_ID, NEWS_CHANNEL)
        } else if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))
        }
        try {
            startActivity(settings)
        } catch (_: ActivityNotFoundException) {
            // A device without them: the app says where they are.
        }
        result.success(false)
    }

    // Whether the app has asked before: after a no, Android shows its question
    // once more (a rationale is due), and after a second one never again.
    private fun askedToNotifyBefore() = getPreferences(Context.MODE_PRIVATE).getBoolean(ASKED_TO_NOTIFY, false)

    private fun noteAskedToNotify() = getPreferences(Context.MODE_PRIVATE).edit().putBoolean(ASKED_TO_NOTIFY, true).apply()

    /** Their channel, named in the person's language (Android's settings show it); made the first time. */
    private fun newsChannel(name: String?) {
        if (Build.VERSION.SDK_INT < 26 || name.isNullOrBlank()) return
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(NEWS_CHANNEL, name, NotificationManager.IMPORTANCE_DEFAULT),
        )
    }

    // ---- A network of this phone's own

    /**
     * Makes the network, asking first for what Android wants before an app may:
     * Nearby devices from Android 13 on, Location before that (which the app
     * never reads). Answers with its name and password, or with a `problem`:
     * `permission` (not allowed), `location` (Location is off in the phone's
     * settings, which Android up to 12 wants on) or `unavailable`.
     */
    private fun startHotspot(result: MethodChannel.Result) {
        network?.let { return result.success(it) }
        if (Build.VERSION.SDK_INT < 26 || hotspotStarting || hotspotAsked != null) return result.success(problem("unavailable"))
        val wanted = if (Build.VERSION.SDK_INT >= 33) {
            arrayOf(Manifest.permission.NEARBY_WIFI_DEVICES)
        } else {
            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        if (checkSelfPermission(wanted[0]) == PackageManager.PERMISSION_GRANTED) return openHotspot(result)
        hotspotAsked = result
        requestPermissions(wanted, HOTSPOT)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == NOTIFY_NEWS) {
            notifyAsked?.success(notificationsAllowed())
            notifyAsked = null
            return
        }
        if (requestCode != HOTSPOT) return
        val result = hotspotAsked ?: return
        hotspotAsked = null
        // The first one asked for is the one that counts (precise location, not approximate).
        if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            openHotspot(result)
        } else {
            result.success(problem("permission"))
        }
    }

    @SuppressLint("MissingPermission")
    private fun openHotspot(result: MethodChannel.Result) {
        if (Build.VERSION.SDK_INT < 26) return result.success(problem("unavailable"))
        hotspotStarting = true
        var answered = false
        fun answer(value: Map<String, Any?>) {
            if (answered) return
            answered = true
            hotspotStarting = false
            if (!value.containsKey("problem")) network = value
            result.success(value)
        }
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            wifi.startLocalOnlyHotspot(
                object : WifiManager.LocalOnlyHotspotCallback() {
                    override fun onStarted(reservation: WifiManager.LocalOnlyHotspotReservation?) {
                        val made = reservation?.let(::describe)
                        if (reservation == null || made == null) {
                            try {
                                reservation?.close()
                            } catch (_: Exception) {
                            }
                            return openGroup(::answer)
                        }
                        hotspot = reservation
                        answer(made)
                    }

                    override fun onStopped() {
                        hotspot = null
                        ended()
                    }

                    // The phone won't make one (its own hotspot is on, say): a Wi-Fi Direct group does the same.
                    override fun onFailed(reason: Int) = openGroup(::answer)
                },
                Handler(Looper.getMainLooper()),
            )
        } catch (_: SecurityException) {
            // Allowed, and still refused: Location is off, which Android up to 12 wants on for this.
            answer(problem("location"))
        } catch (_: Exception) {
            openGroup(::answer)
        }
    }

    /** A local-only hotspot's name and password; null if Android doesn't say. */
    @Suppress("DEPRECATION")
    private fun describe(reservation: WifiManager.LocalOnlyHotspotReservation): Map<String, Any?>? {
        var name: String? = null
        var password: String? = null
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                val config = reservation.softApConfiguration
                name = config.ssid
                if (name.isNullOrEmpty() && Build.VERSION.SDK_INT >= 33) {
                    name = config.wifiSsid?.toString()?.removeSurrounding("\"")
                }
                password = config.passphrase
            } else if (Build.VERSION.SDK_INT >= 26) {
                val config = reservation.wifiConfiguration
                name = config?.SSID?.removeSurrounding("\"")
                password = config?.preSharedKey?.removeSurrounding("\"")
            }
        } catch (_: Exception) {
        }
        if (name.isNullOrEmpty() || password.isNullOrEmpty()) return null
        return mapOf("name" to name, "password" to password)
    }

    /**
     * A Wi-Fi Direct group this phone owns: to other devices a Wi-Fi network
     * like any other (DIRECT-…), which they join with its password.
     */
    @SuppressLint("MissingPermission")
    private fun openGroup(answer: (Map<String, Any?>) -> Unit) {
        try {
            val manager = getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager ?: return answer(problem("unavailable"))
            val link = manager.initialize(this, mainLooper, null) ?: return answer(problem("unavailable"))
            val soon = Handler(Looper.getMainLooper())
            manager.createGroup(
                link,
                object : WifiP2pManager.ActionListener {
                    override fun onSuccess() {
                        direct = manager to link
                        // Its name and password are there a moment after the group is.
                        fun ask(left: Int) {
                            try {
                                manager.requestGroupInfo(link) { group ->
                                    val name = group?.networkName
                                    val password = group?.passphrase
                                    when {
                                        !name.isNullOrEmpty() && !password.isNullOrEmpty() ->
                                            answer(mapOf("name" to name, "password" to password))
                                        left > 0 -> soon.postDelayed({ ask(left - 1) }, 500)
                                        else -> {
                                            stopHotspot()
                                            answer(problem("unavailable"))
                                        }
                                    }
                                }
                            } catch (_: Exception) {
                                stopHotspot()
                                answer(problem("unavailable"))
                            }
                        }
                        ask(10)
                    }

                    override fun onFailure(reason: Int) = answer(problem("unavailable"))
                },
            )
        } catch (_: SecurityException) {
            answer(problem("location"))
        } catch (_: Exception) {
            answer(problem("unavailable"))
        }
    }

    private fun stopHotspot() {
        val had = network != null
        try {
            hotspot?.close()
        } catch (_: Exception) {
        }
        hotspot = null
        direct?.let { (manager, link) ->
            try {
                manager.removeGroup(link, null)
            } catch (_: Exception) {
            }
        }
        direct = null
        network = null
        if (had) ended()
    }

    /** The network is gone, whoever ended it: the interface is told. */
    private fun ended() {
        network = null
        runOnUiThread { channel?.invokeMethod("hotspotEnded", null) }
    }

    private fun problem(kind: String): Map<String, Any?> = mapOf("problem" to kind)

    private companion object {
        const val PICK = 4701
        const val NOTIFY = 4702
        const val PICK_FOLDER = 4703
        const val HOTSPOT = 4704
        const val NOTIFY_NEWS = 4705

        // As the manifest names it for Firebase.
        const val NEWS_CHANNEL = "news"
        const val ASKED_TO_NOTIFY = "askedToNotify"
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
