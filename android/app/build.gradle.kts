import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

// MQTT 参数放在 local.properties（已被 .gitignore 排除，不进仓库）
val localProps = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

fun localProp(key: String, fallback: String = ""): String =
    (localProps.getProperty(key) ?: fallback).trim()

fun quoted(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "com.omo.passenger"
    compileSdk {
        version = release(37)
    }

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "com.omo.passenger"
        minSdk = 26
        targetSdk = 37
        versionCode = 8
        versionName = "1.0.7-board1"

        // 空值表示未配置，原生不会去连 MQTT，页面照常显示"未连接"
        buildConfigField("String", "MQTT_HOST", quoted(localProp("omo.mqtt.host")))
        buildConfigField("int", "MQTT_PORT", localProp("omo.mqtt.port", "1883").toIntOrNull()?.toString() ?: "1883")
        buildConfigField("String", "MQTT_USER", quoted(localProp("omo.mqtt.user")))
        buildConfigField("String", "MQTT_PASS", quoted(localProp("omo.mqtt.pass")))
        buildConfigField("String", "MQTT_DEVICE_ID", quoted(localProp("omo.mqtt.deviceId", "OMO_0008")))

        // 订单/计费后端（接口契约见 docs/接口契约-订单与计费-2026-12-09.md）
        // 留空表示未接后端，页面保持本地流程；填 http://IP:8080 与设备令牌即启用
        buildConfigField("String", "API_BASE", quoted(localProp("omo.api.base")))
        buildConfigField("String", "API_TOKEN", quoted(localProp("omo.api.token")))

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            optimization {
                enable = true
                packageScope = setOf("androidx.**", "kotlin.**", "kotlinx.**")
            }
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }
}

dependencies {
    implementation(libs.androidx.activity.ktx)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.constraintlayout)
    implementation(libs.androidx.core.ktx)
    implementation(libs.material)
    // 只订阅车辆状态：纯 Java 客户端，不需要 Paho 的 Android Service
    implementation("org.eclipse.paho:org.eclipse.paho.client.mqttv3:1.2.5")
    testImplementation(libs.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.junit)
}
val preparePassengerAssets by tasks.registering {
    val source = rootProject.file("../车机屏原型.html")
    val images = rootProject.file("../assets")
    val output = layout.buildDirectory.dir("generated/passengerAssets")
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
        assetsDest.deleteRecursively()   // 同步源目录，避免删除的资源残留在 APK 里
        images.copyRecursively(assetsDest, overwrite = true)
    }
}
android.sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/passengerAssets").get().asFile)
tasks.named("preBuild") { dependsOn(preparePassengerAssets) }

dependencies { implementation("androidx.webkit:webkit:1.10.0") }


