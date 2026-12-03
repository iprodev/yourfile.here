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
}
