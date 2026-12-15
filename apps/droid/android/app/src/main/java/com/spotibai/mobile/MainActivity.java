package com.spotibai.mobile;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ReZeroNativePlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // The WebView owns back navigation: close sheets/popovers, go back in history,
        // or move the app to the background when there is nothing left to close.
        getOnBackPressedDispatcher()
                .addCallback(
                        this,
                        new OnBackPressedCallback(true) {
                            @Override
                            public void handleOnBackPressed() {
                                if (getBridge() != null && getBridge().getWebView() != null) {
                                    getBridge()
                                            .getWebView()
                                            .evaluateJavascript(
                                                    "window.__reZeroAndroidBack && window.__reZeroAndroidBack()",
                                                    null);
                                }
                            }
                        });
    }
}
