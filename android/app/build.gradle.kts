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

android {
    namespace = "church06.gf2oneclick"
    compileSdk = 36

    defaultConfig {
        applicationId = "church06.gf2oneclick"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.1"
    }
    buildTypes {
        release { isMinifyEnabled = false }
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
    implementation("androidx.webkit:webkit:1.12.1")
}
