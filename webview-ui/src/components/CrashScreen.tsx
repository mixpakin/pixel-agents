import type { ErrorInfo, ReactNode } from 'react';
import { Component } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  where: string;
}

/**
 * AI Office: without this, any error while drawing the UI unmounts the whole
 * office and leaves a blank page. Instead it shows what broke, so it can be
 * reported, and a way back.
 */
export class CrashScreen extends Component<Props, State> {
  state: State = { error: null, where: '' };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[Webview] Office crashed:', error, info.componentStack);
    this.setState({ where: (info.componentStack ?? '').trim().split('\n').slice(0, 6).join('\n') });
  }

  render(): ReactNode {
    const { error, where } = this.state;
    if (!error) return this.props.children;
    return (
      <div
        style={{
          padding: 24,
          fontFamily: 'Segoe UI, system-ui, sans-serif',
          fontSize: 16,
          lineHeight: 1.5,
          maxWidth: 760,
          margin: '40px auto',
        }}
      >
        <h2 style={{ margin: '0 0 8px' }}>Kontoret kraschade</h2>
        <p style={{ margin: '0 0 12px' }}>
          Ta en skärmdump av den här rutan och skicka den till Claude, och tryck sedan på Ladda om.
          Dina anställda och uppgifter finns kvar.
        </p>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13, padding: 12, border: '2px solid currentColor', opacity: 0.85 }}>
          {`${error.name}: ${error.message}\n\n${where}`}
        </pre>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{ marginTop: 12, padding: '8px 16px', fontSize: 16, cursor: 'pointer' }}
        >
          Ladda om
        </button>
      </div>
    );
  }
}
