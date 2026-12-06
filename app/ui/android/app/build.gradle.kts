import java.util.Properties

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// The release key, when there is one: android/key.properties (never committed;
// the release workflow writes it from the repository's secrets) names the
// keystore and its passwords. Without it a release build is signed with the
// debug key, which is fine for trying it and no good for giving out: an
// update signed with another key won't install over it.
val keyProperties = Properties().apply {
    val file = rootProject.file("key.properties")
    if (file.exists()) file.inputStream().use { load(it) }
}
val releaseKey = keyProperties.getProperty("storeFile") != null

// Announcements as notifications (Firebase Cloud Messaging), in a build made
// with the Firebase project's google-services.json beside this file: never
// committed (the App workflow writes it from the repository's secrets). A
// build without it has nothing of Firebase in it, and shows announcements only
// while it's open. What Google's plugin would take from the file is read here
// instead: the values Firebase starts with, as the resources it looks for.
fun firebaseValues(file: File, app: String): Map<String, String> {
    val json = groovy.json.JsonSlurper().parse(file) as Map<*, *>
    val project = json["project_info"] as Map<*, *>
    val client = (json["client"] as List<*>).map { it as Map<*, *> }.firstOrNull {
        val info = it["client_info"] as Map<*, *>
        (info["android_client_info"] as Map<*, *>)["package_name"] == app
    } ?: throw GradleException("google-services.json has no app named $app.")
    val info = client["client_info"] as Map<*, *>
    val key = ((client["api_key"] as List<*>).first() as Map<*, *>)["current_key"] as String
    return buildMap {
        put("google_app_id", info["mobilesdk_app_id"] as String)
        put("google_api_key", key)
        put("gcm_defaultSenderId", project["project_number"].toString())
        put("project_id", project["project_id"] as String)
        (project["storage_bucket"] as? String)?.let { put("google_storage_bucket", it) }
    }
}
val firebase = file("google-services.json").takeIf { it.exists() }?.let { firebaseValues(it, "app.yourfile.here") }

android {
    namespace = "app.yourfile.here"
    compileSdk = flutter.compileSdkVersion
    // The NDK the core is built with (rust_builder). Named here rather than
    // left to Flutter's default, so the workflows can install the same one.
    ndkVersion = "28.2.13676358"

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // The app's name on a device and in a store: it can't change once people have it.
        applicationId = "app.yourfile.here"
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // From the build's --build-name and --build-number (app/ui/tool/build-apks.sh
        // takes them from the repository's VERSION), the same in every APK of a
        // release (-P force-version-code-ignoring-abi=true).
        versionCode = flutter.versionCode
        versionName = flutter.versionName
        firebase?.forEach { (name, value) -> resValue("string", name, value) }
    }

    buildFeatures {
        resValues = true
    }

    sourceSets {
        getByName("main") {
            // Push.kt: with Firebase, or a stand-in that says there's none.
            kotlin.srcDir(if (firebase != null) "src/fcm/kotlin" else "src/nofcm/kotlin")
        }
    }

    signingConfigs {
        if (releaseKey) {
            create("release") {
                storeFile = rootProject.file(keyProperties.getProperty("storeFile"))
                storePassword = keyProperties.getProperty("storePassword")
                keyAlias = keyProperties.getProperty("keyAlias")
                keyPassword = keyProperties.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName(if (releaseKey) "release" else "debug")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    // FileProvider: a received file opened in another app (MainActivity's openFile).
    implementation("androidx.core:core:1.16.0")
    if (firebase != null) {
        implementation(platform("com.google.firebase:firebase-bom:35.2.0"))
        implementation("com.google.firebase:firebase-messaging")
    }
}
