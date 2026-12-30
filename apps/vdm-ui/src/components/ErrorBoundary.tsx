import { Component, type ReactNode } from "react";
import { tr } from "@/lib/i18n";

interface Props {
  children: ReactNode;
  /** A new value clears the error: leaving a broken page through the menu must show the next one. */
  resetKey?: string;
}
interface State { error: Error | null; }

// Catches any render-time crash so a bug shows a readable error + a way back,
// instead of a blank page that traps the user.
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(previous: Props) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    // After a VDM update the files this tab was built from are gone.
    if (this.state.error && isStaleBuild(this.state.error)) {
      return (
        <div className="p-6 max-w-xl mx-auto mt-10">
          <div className="vdm-card p-5 space-y-3">
            <h2 className="text-base font-semibold text-vdm-text">{tr("Reload needed")}</h2>
            <p className="text-sm text-vdm-textMuted">{tr("This part of the page could not be loaded. The VDM was probably updated since this tab was opened.")}</p>
            <button className="vdm-btn-primary" onClick={() => window.location.reload()}>{tr("Reload the page")}</button>
          </div>
        </div>
      );
    }
    if (this.state.error) {
      return (
        <div className="p-6 max-w-xl mx-auto mt-10">
          <div className="vdm-card p-5 space-y-3 border-vdm-danger/40">
            <h2 className="text-base font-semibold text-vdm-danger">{tr("Something went wrong")}</h2>
            <p className="text-sm text-vdm-textMuted">{tr("An unexpected error occurred while rendering this page.")}</p>
            <pre className="text-xs font-mono text-vdm-text bg-vdm-bg rounded p-3 overflow-auto max-h-40 whitespace-pre-wrap">{this.state.error.message}</pre>
            <div className="flex gap-2">
              <button className="vdm-btn-primary" onClick={() => { this.setState({ error: null }); }}>{tr("Try again")}</button>
              <button className="vdm-btn-ghost" onClick={() => { window.location.href = "/dashboard"; }}>{tr("Go to Dashboard")}</button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
/** The browser's wording for an import() whose file cannot be fetched. */
export function isStaleBuild(error: Error): boolean {
  return /dynamically imported module|importing a module script failed|unable to preload css|failed to load module script/i.test(error.message);
}
