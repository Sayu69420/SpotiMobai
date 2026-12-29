import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installDevResourceMonitor } from './lib/devResourceMonitor';
import { installTauriBridge } from './lib/tauriBridge';
import { detectMobileMode } from './mobile/mode';
import './styles/globals.css';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

function renderApp(): void {
  ReactDOM.createRoot(rootEl!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

if (detectMobileMode()) {
  document.documentElement.classList.add('rz-mobile');
  void import('./mobile/runtime')
    .then(({ installMobileRuntime }) => {
      installMobileRuntime();
    })
    .finally(() => {
      renderApp();
    });
} else {
  installTauriBridge();
  installDevResourceMonitor();
  renderApp();
}
