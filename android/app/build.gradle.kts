import java.util.Properties

plugins {
    id("com.android.application")
}

// The web UI + bundled desktop backend are generated from the repo root (see android-host/build.mjs).
val buildWeb by tasks.registering(Exec::class) {
    workingDir = rootProject.projectDir.parentFile
    val isWindows = System.getProperty("os.name").lowercase().contains("windows")
    commandLine(if (isWindows) listOf("cmd", "/c", "node", "android-host/build.mjs") else listOf("node", "android-host/build.mjs"))
}
tasks.named("preBuild") { dependsOn(buildWeb) }

// Release signing: keystore + passwords live OUTSIDE the repository (../../signing/keystore.properties by default).
val keystoreProps = Properties().apply {
    val path = (findProperty("gf2.keystoreProps") as String?) ?: rootProject.file("../../signing/keystore.properties").path
    val f = file(path)
    if (f.exists()) f.inputStream().use { load(it) }
}
// Never produce an unsigned / wrongly signed release by accident.
if (keystoreProps.isEmpty && gradle.startParameter.taskNames.any { it.contains("Release", ignoreCase = true) }) {
    throw GradleException("Release build needs ../../signing/keystore.properties (or -Pgf2.keystoreProps=...)")
}

android {
    namespace = "church06.gf2oneclick"
    compileSdk = 36

    defaultConfig {
        applicationId = "church06.gf2oneclick"
        minSdk = 26
        targetSdk = 36
        versionCode = 3
        versionName = "1.0.3"
    }
    signingConfigs {
        if (!keystoreProps.isEmpty) create("release") {
            storeFile = file(keystoreProps.getProperty("storeFile"))
            storePassword = keystoreProps.getProperty("storePassword")
            keyAlias = keystoreProps.getProperty("keyAlias")
            keyPassword = keystoreProps.getProperty("keyPassword")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            if (!keystoreProps.isEmpty) signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    androidResources {
        // Keep JSON / images uncompressed-agnostic; nothing special, but never strip dotfiles we do not ship anyway.
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:!CVS:!thumbs.db:!picasa.ini:!*~"
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.18.0")
}
