import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Catches a render error in its subtree. Without one, React unmounts the whole app and the window is left blank (the
 * owner saw just the background colour). It draws itself again once on its own, since most of these come from a
 * passing state; a second failure within a few seconds shows what broke, with Try again and Reload. The error and
 * component stack go to console.error, which the desktop app records in renderer.log.
 */
export class ErrorBoundary extends Component<{ area: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  private lastRetry = 0;

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[apollo:crash] ${this.props.area}: ${error?.stack ?? error}\ncomponent stack:${info.componentStack ?? " (none)"}`);
    const now = Date.now();
    if (now - this.lastRetry > 5_000) {
      this.lastRetry = now;
      setTimeout(() => this.setState({ error: null }), 0);
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash-card" role="alert">
        <p className="crash-title">This part of Apollo hit an error and stopped drawing.</p>
        <p className="crash-detail">{this.props.area}: {String(error.message || error).slice(0, 300)}</p>
        <div className="crash-actions">
          <button type="button" onClick={() => this.setState({ error: null })}>Try again</button>
          <button type="button" className="primary" onClick={() => location.reload()}>Reload</button>
        </div>
      </div>
    );
  }
}
