plugins {
    kotlin("jvm") version "2.2.10" apply false
    kotlin("plugin.serialization") version "2.2.10" apply false
    kotlin("android") version "2.2.10" apply false
    id("com.android.library") version "8.13.1" apply false
}

// JitPack (jitpack.yml) serves the modules as com.github.devicorn.byotalk-sdk:<module>:<git tag>.
val jitpack = System.getenv("JITPACK") == "true"
allprojects {
    group = if (jitpack) "com.github.devicorn.byotalk-sdk" else "com.byotalk"
    version = System.getenv("VERSION")?.takeIf { jitpack } ?: "0.2.0"
}
