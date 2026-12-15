import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installDevResourceMonitor } from './lib/devResourceMonitor';
import { detectMobileMode } from './mobile/mode';
import './styles/globals.css';

installDevResourceMonitor();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

async function boot(): Promise<void> {
  if (detectMobileMode()) {
    document.documentElement.classList.add('rz-mobile');
    try {
      // Lazily loaded so the desktop/Electron renderer never pulls in the mobile engine.
      const { installMobileRuntime } = await import('./mobile/runtime');
      installMobileRuntime();
    } catch (err) {
      console.error('[SpotiMobai] Failed to install mobile runtime:', err);
    }
  }

  ReactDOM.createRoot(rootEl!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void boot();
