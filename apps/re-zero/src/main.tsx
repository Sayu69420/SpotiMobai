import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installDevResourceMonitor } from './lib/devResourceMonitor';
import { detectMobileMode, isTauriDesktop } from './mobile/mode';
import './styles/globals.css';

installDevResourceMonitor();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

async function boot(): Promise<void> {
  const mobile = detectMobileMode();
  const tauri = isTauriDesktop();

  if (mobile) {
    document.documentElement.classList.add('rz-mobile');
  }

  if (mobile || tauri) {
    try {
      // Lazily loaded so the Electron renderer never pulls in the embedded Rust engine bridge.
      const { installMobileRuntime } = await import('./mobile/runtime');
      installMobileRuntime({ mobileUi: mobile });
    } catch (err) {
      console.error('[SpotiMobai] Failed to install embedded Rust runtime:', err);
    }
  }

  ReactDOM.createRoot(rootEl!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void boot();
