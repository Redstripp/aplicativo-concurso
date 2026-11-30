# Foco Áudio Concursos — Documentação Técnica e Guia de Compilação (v1.0.2)

**Autor / Criador:** E.C.S.

## 1. Requisitos e Versões Alinhadas

* **Android Nativo (`android/variables.gradle` e `android/app/build.gradle`)**:
  * `compileSdkVersion = 36` / `targetSdkVersion = 36` / `minSdkVersion = 24`
  * Android Gradle Plugin (AGP): `8.9.1`
  * AndroidX Media3 alinhado: `media3-exoplayer:1.11.1`, `media3-session:1.11.1`, `media3-common:1.11.1`
* **Capacitor (`package.json`)**:
  * `@capacitor/core`, `@capacitor/cli`, `@capacitor/android` (`^6.1.0`)
  * `@capacitor/filesystem`, `@capacitor/app`, `@capacitor/preferences`, `@capacitor/local-notifications` (`^6.0.0`)

## 2. Como Compilar o APK no Windows (PowerShell ou CMD)

Pré-requisitos no seu computador Windows: **Node.js 18+**, **JDK 17** e **Android Studio** com **Android SDK Platform 36** instalado.

1. Extraia o arquivo `foco_audio_concursos_codigo_fonte.zip` em uma pasta local.
2. Abra o **Prompt de Comando (CMD)** ou **PowerShell** dentro da pasta extraída e execute:
   ```cmd
   npm install
   npm run cap:sync
   ```
3. Para compilar o APK diretamente pelo terminal no Windows:
   ```cmd
   npm run android:build:win
   # ou diretamente: cd android && gradlew.bat assembleDebug
   ```
   *(Ou abra no Android Studio com `npm run android:open` e clique em **Build > Generate App Bundles or APKs > Generate APKs**.)*
4. O instalador gerado ficará em:
   `android\app\build\outputs\apk\debug\app-debug.apk`

*(Em Linux ou macOS, use `npm run android:build:unix`.)*

## 3. Como Executar Todos os Testes Automatizados
```cmd
npm test
```
