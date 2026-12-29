import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installDevResourceMonitor } from './lib/devResourceMonitor';
import { installTauriBridge } from './lib/tauriBridge';
import { detectMobileMode } from './mobile/mode';
import './styles/globals.css';

interface ErrorBoundaryState {
  error: Error | null;
}

class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[SpotiMobai] Uncaught render error:', error, info.componentStack);
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleResetAndReload = () => {
    try {
      window.localStorage.removeItem('re-zero-desktop-prefs');
      window.localStorage.removeItem('spotibai-home-cache-v2:default');
    } catch {
      // ignore storage errors
    }
    window.location.reload();
  };

  render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }
    const err = this.state.error;
    const stackSnippet = (err.stack || '').split('\n').slice(0, 8).join('\n');
    return (
      <div
        style={{
          position: 'fixed',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: '12px',
          padding: '24px',
          backgroundColor: '#101012',
          color: '#F5F5F7',
          fontFamily: 'system-ui, -apple-system, sans-serif',
          overflowY: 'auto',
        }}
      >
        <h1 style={{ margin: 0, fontSize: '20px', fontWeight: 700 }}>
          SpotiMobai hit an unexpected error
        </h1>
        <p style={{ margin: 0, fontSize: '13px', color: '#FF8A8A', wordBreak: 'break-word' }}>
          {err.message || String(err)}
        </p>
        {stackSnippet && (
          <pre
            style={{
              margin: 0,
              padding: '12px',
              borderRadius: '12px',
              backgroundColor: 'rgba(255,255,255,0.06)',
              color: '#D1D1D6',
              fontSize: '11px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: '220px',
              overflowY: 'auto',
            }}
          >
            {stackSnippet}
          </pre>
        )}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '4px' }}>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              border: 'none',
              borderRadius: '999px',
              padding: '10px 18px',
              backgroundColor: '#F5F5F7',
              color: '#101012',
              fontSize: '13px',
              fontWeight: 600,
            }}
          >
            Reload App
          </button>
          <button
            type="button"
            onClick={this.handleResetAndReload}
            style={{
              border: '1px solid rgba(255,255,255,0.2)',
              borderRadius: '999px',
              padding: '10px 18px',
              backgroundColor: 'transparent',
              color: '#F5F5F7',
              fontSize: '13px',
              fontWeight: 600,
            }}
          >
            Reset UI Settings &amp; Reload
          </button>
        </div>
      </div>
    );
  }
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

window.addEventListener('error', (event) => {
  if (rootEl.childElementCount > 0) return;
  const msg = event.message || (event.error instanceof Error ? event.error.message : 'Startup error');
  rootEl.innerHTML = '';
  const box = document.createElement('div');
  box.style.cssText =
    'position:fixed;inset:0;display:flex;flex-direction:column;justify-content:center;gap:10px;padding:24px;background:#101012;color:#F5F5F7;font-family:system-ui,sans-serif;';
  const title = document.createElement('div');
  title.style.cssText = 'font-size:18px;font-weight:700;';
  title.textContent = 'SpotiMobai failed to start';
  const detail = document.createElement('div');
  detail.style.cssText = 'font-size:13px;color:#FF8A8A;word-break:break-word;';
  detail.textContent = msg;
  box.appendChild(title);
  box.appendChild(detail);
  rootEl.appendChild(box);
});

function renderApp(): void {
  ReactDOM.createRoot(rootEl!).render(
    <React.StrictMode>
      <RootErrorBoundary>
        <App />
      </RootErrorBoundary>
    </React.StrictMode>,
  );
}

async function boot(): Promise<void> {
  if (detectMobileMode()) {
    document.documentElement.classList.add('rz-mobile');
    try {
      const { installMobileRuntime } = await import('./mobile/runtime');
      installMobileRuntime();
    } catch (err) {
      console.error('[SpotiMobai] Failed to install mobile runtime:', err);
    }
    renderApp();
    return;
  }

  installTauriBridge();
  installDevResourceMonitor();
  renderApp();
}

void boot();
