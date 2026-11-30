# Especificação de Compatibilidade Futura com iOS (`AVAudioSession` & `AVQueuePlayer`)

## 1. Status Transparente de Implementação (Diferenciação Android vs. iOS)

Conforme o princípio de transparência arquitetural do projeto, diferenciamos rigorosamente o que já está implementado em código nativo para **Android** e o que está preparado arquiteturalmente mas pendente de desenvolvimento Swift e homologação em hardware Apple para **iOS**:

| Recurso | Status no Android (`android/`) | Status no iOS (`ios/`) |
| :--- | :--- | :--- |
| **Armazenamento Privado de Áudios** | **Implementado** via `Directory.Data` (`getFilesDir()/audios/`). | **Mapeado no Adaptador** via `Directory.LibraryNoCloud` (`Library/NoCloud/audios/`). |
| **Serviço de Áudio em Segundo Plano** | **Implementado em Java** (`StudyAudioMediaService.java` + `StudyAudioPlugin.java` com AndroidX Media3 `ExoPlayer` e `MediaSessionService`). | **Contrato de Interface pronto no JS (`StudyAudioNative`)**, porém a classe Swift nativa (`StudyAudioPlugin.swift` com `AVQueuePlayer`) **ainda depende de implementação e compilação em macOS/Xcode**. |
| **Controles na Tela de Bloqueio** | **Implementado** via `MediaSessionService` nativo. | Depende de integração nativa futura com `MPRemoteCommandCenter` e `MPNowPlayingInfoCenter`. |
| **Tratamento de Chamadas Telefônicas** | **Implementado** via `AudioAttributes` (`handleAudioFocus = true` e `PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS`). | Depende de observador nativo para `AVAudioSession.interruptionNotification`. |

## 2. Requisitos para a Futura Implementação Nativa iOS (No Xcode)

Quando o projeto for levado para um Mac com Xcode (`npx cap add ios`), os seguintes componentes deverão ser adicionados para igualar o nível de segundo plano do Android:

1. **`Info.plist`**:
   ```xml
   <key>UIBackgroundModes</key>
   <array>
       <string>audio</string>
   </array>
   ```
2. **Configuração da Sessão de Áudio (`AVAudioSession`)**:
   * Categoria: `.playback`
   * Modo: `.spokenAudio` (otimizado para aulas faladas e podcasts de estudo)
3. **Fila e Eventos Nativos (`AVQueuePlayer` + `MPRemoteCommandCenter`)**:
   * Implementar os mesmos métodos do contrato `StudyAudioNative` (`loadQueueAndPlay`, `setPlaybackSpeed`, `seekRelative`, `syncBackgroundTelemetry`) emitindo os eventos `tick`, `naturalEnded`, `manualSkipped` e `audioFocusInterruption`.
