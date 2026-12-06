package app.yourfile.here

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging

/**
 * Announcements as notifications, through Firebase Cloud Messaging: this build
 * has the Firebase project's values in it (android/app/build.gradle.kts). Those
 * that come while the app is closed, Firebase shows itself, as the manifest
 * says (their channel and icon); while it's open the app shows them its own
 * way, so nothing here handles a message. Tapped, one opens the app with its
 * values (MainActivity reads them).
 *
 * Firebase makes no token until the app asks for one (the manifest turns its
 * own start off), and forgets it when they're turned off.
 */
object Push {
    /** Whether this device can have them: Firebase started, and Google Play services are there to deliver them. */
    fun available(context: Context): Boolean =
        FirebaseApp.getApps(context).isNotEmpty() &&
            GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS

    /** This copy's token, which the notification service sends them to; null when none can be had (offline, say). */
    fun token(context: Context, answer: (String?) -> Unit) {
        if (!available(context)) return answer(null)
        try {
            val messaging = FirebaseMessaging.getInstance()
            messaging.isAutoInitEnabled = true
            messaging.token.addOnCompleteListener { task ->
                answer(if (task.isSuccessful) task.result else null)
            }
        } catch (_: Exception) {
            answer(null)
        }
    }

    /** None any more: the token is deleted, and no new one is made until [token] is asked again. */
    fun stop(context: Context) {
        if (FirebaseApp.getApps(context).isEmpty()) return
        try {
            val messaging = FirebaseMessaging.getInstance()
            messaging.isAutoInitEnabled = false
            messaging.deleteToken()
        } catch (_: Exception) {
            // Google Play services isn't there: there's no token to delete.
        }
    }
}
