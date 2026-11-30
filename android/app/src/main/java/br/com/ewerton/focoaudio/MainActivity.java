package br.com.ewerton.focoaudio;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

/**
 * MainActivity.java
 * Registra o plugin nativo StudyAudioPlugin na inicialização do Capacitor Bridge.
 */
public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(StudyAudioPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
