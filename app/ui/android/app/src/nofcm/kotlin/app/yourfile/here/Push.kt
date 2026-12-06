package app.yourfile.here

import android.content.Context

/**
 * This build has nothing of Firebase in it (it was made without a
 * google-services.json: android/app/build.gradle.kts), so announcements show
 * only while the app is open. The same calls as the build with it
 * (src/fcm/kotlin), answering that there's nothing to be had.
 */
@Suppress("UNUSED_PARAMETER")
object Push {
    fun available(context: Context): Boolean = false

    fun token(context: Context, answer: (String?) -> Unit) = answer(null)

    fun stop(context: Context) {}
}
