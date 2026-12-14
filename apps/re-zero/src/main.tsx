import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installDevResourceMonitor } from './lib/devResourceMonitor';
import './styles/globals.css';

installDevResourceMonitor();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
