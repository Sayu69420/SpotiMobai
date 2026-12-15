import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.spotibai.mobile',
  appName: 'SpotiMobai',
  webDir: '../re-zero/dist',
  android: {
    allowMixedContent: true,
    backgroundColor: '#101012',
  },
  server: {
    // Plain http keeps the WebView origin non-secure-compatible with the
    // loopback audio proxy (http://127.0.0.1:<port>) without mixed-content
    // blocking; the app only talks to localhost and the public music APIs.
    androidScheme: 'http',
    cleartext: true,
  },
  plugins: {
    SplashScreen: {
      launchAutoHide: true,
      backgroundColor: '#101012',
      showSpinner: false,
    },
  },
};

export default config;
