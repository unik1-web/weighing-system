import { Component, type ErrorInfo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { logger } from '@/lib/logger';

function reportClientError(payload: {
  level?: string;
  message: string;
  source?: string;
  stack?: string;
}): void {
  try {
    const body = JSON.stringify({ level: 'error', ...payload });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon('/api/client-log', blob)) return;
    }
    void fetch('/api/client-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => undefined);
  } catch {
    // ignore reporting errors
  }
}

window.addEventListener('error', (event) => {
  reportClientError({
    message: String(event.message || event.error || 'window error'),
    source: event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : '',
    stack: event.error instanceof Error ? event.error.stack ?? '' : String(event.error ?? ''),
  });
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  reportClientError({
    message: `unhandledrejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    stack: reason instanceof Error ? reason.stack ?? '' : '',
  });
});

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportClientError({
      message: `React error: ${error.message}`,
      stack: `${error.stack ?? ''}\n${info.componentStack ?? ''}`,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            fontFamily: 'Arial, sans-serif',
            background: '#f1f5f9',
          }}
        >
          <div
            style={{
              maxWidth: 720,
              background: '#fff',
              border: '1px solid #e2e8f0',
              borderRadius: 12,
              padding: 24,
            }}
          >
            <h1 style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>
              Ошибка интерфейса
            </h1>
            <p style={{ fontSize: 13, color: '#334155', marginBottom: 8 }}>
              Приложение столкнулось с ошибкой. Подробности записаны в лог приложения.
            </p>
            <pre
              style={{
                fontSize: 12,
                whiteSpace: 'pre-wrap',
                color: '#b91c1c',
                marginBottom: 16,
              }}
            >
              {this.state.error.message}
            </pre>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '8px 16px',
                borderRadius: 8,
                border: '1px solid #cbd5e1',
                background: '#fff',
                cursor: 'pointer',
              }}
            >
              Перезагрузить
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

logger.info('app', 'Запуск приложения');

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
