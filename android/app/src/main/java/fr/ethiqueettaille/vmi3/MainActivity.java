package fr.ethiqueettaille.vmi3;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Plugin local : à enregistrer avant super.onCreate(), qui construit
        // le bridge Capacitor.
        registerPlugin(Vmi3NativePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
