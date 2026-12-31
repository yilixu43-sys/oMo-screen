import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

// 与主工程共用同一份 MQTT 参数（android/local.properties，已被 .gitignore 排除）
val localProps = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

fun localProp(key: String, fallback: String = ""): String =
    (localProps.getProperty(key) ?: fallback).trim()

fun quoted(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "com.omo.passenger.gecko"
    compileSdk {
        version = release(37)
    }

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        // 独立包名：可以和主 APK 同时装在这块屏上，不会覆盖已经能跑的那个
        applicationId = "com.omo.passenger.gecko"
        minSdk = 26
        targetSdk = 37
        versionCode = 6
        versionName = "0.6-gecko"

        buildConfigField("String", "MQTT_HOST", quoted(localProp("omo.mqtt.host")))
        buildConfigField("int", "MQTT_PORT", localProp("omo.mqtt.port", "1883").toIntOrNull()?.toString() ?: "1883")
        buildConfigField("String", "MQTT_USER", quoted(localProp("omo.mqtt.user")))
        buildConfigField("String", "MQTT_PASS", quoted(localProp("omo.mqtt.pass")))
        buildConfigField("String", "MQTT_DEVICE_ID", quoted(localProp("omo.mqtt.deviceId", "OMO_0008")))

        // 订单/计费后端（与主包共用 local.properties 的 omo.api.*）
        buildConfigField("String", "API_BASE", quoted(localProp("omo.api.base")))
        buildConfigField("String", "API_TOKEN", quoted(localProp("omo.api.token")))

        // GeckoView 每个 ABI 约 40 MB，只打最可能用的 64 位；车机若是 32 位系统改这里
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    packaging {
        // GeckoView 的 .so 体积大，安装时解压出来最稳（避免个别 ROM 直接从 APK 加载失败）
        jniLibs {
            useLegacyPackaging = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

dependencies {
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.core.ktx)
    // 自带渲染引擎：不依赖车机的系统 WebView
    implementation("org.mozilla.geckoview:geckoview:145.0.20251124145406")
    implementation("org.eclipse.paho:org.eclipse.paho.client.mqttv3:1.2.5")
}

/* 与主工程同一套资源处理：页面 + assets 拷进 APK */
val prepareGeckoAssets by tasks.registering {
    val source = rootProject.file("../车机屏原型.html")
    val images = rootProject.file("../assets")
    val output = layout.buildDirectory.dir("generated/probeAssets")
    inputs.file(source)
    inputs.dir(images)
    outputs.dir(output)
    doLast {
        val dest = output.get().asFile
        dest.mkdirs()
        var html = source.readText(Charsets.UTF_8)
        html = html.replace("https://aka.doubaocdn.com/s/VRuaArpTM8", "assets/logo.png")
            .replace("https://aka.doubaocdn.com/s/7q93oYcqNa", "assets/car.png")
        html = html.replace(Regex("@font-face\\s*\\{[^}]*}", RegexOption.DOT_MATCHES_ALL), "")
        dest.resolve("index.html").writeText(html, Charsets.UTF_8)
        val assetsDest = dest.resolve("assets")
        assetsDest.deleteRecursively()
        images.copyRecursively(assetsDest, overwrite = true)
    }
}
android.sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/probeAssets").get().asFile)
tasks.named("preBuild") { dependsOn(prepareGeckoAssets) }
