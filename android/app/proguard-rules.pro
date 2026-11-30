# Keep Capacitor Plugin and Media3 classes from obfuscation in release builds
-keep class br.com.ewerton.focoaudio.** { *; }
-keep class com.getcapacitor.** { *; }
-keep class androidx.media3.** { *; }
-dontwarn androidx.media3.**
