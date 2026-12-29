import React from "react";
import i18n from "../i18n";
import { AccessDenied } from "./auth/AccessDenied";

interface State { hasError: boolean; message?: string }

export class RouteErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(error: unknown): State {
    return { hasError: true, message: error instanceof Error ? error.message : "Unexpected interface error" };
  }

  componentDidCatch(error: unknown) {
    console.error("Route render failed", error);
    // After an update, a tab opened before it asks for page files that no
    // longer exist: reload once to pick up the new version.
    const stalePage = error instanceof Error && /dynamically imported module|module script|preload CSS/i.test(error.message);
    if (stalePage && Date.now() - Number(sessionStorage.getItem("virtua-reload-at") ?? 0) > 60_000) {
      sessionStorage.setItem("virtua-reload-at", String(Date.now()));
      window.location.reload();
    }
  }

  render() {
    if (this.state.hasError) {
      return <AccessDenied title={i18n.t("error.page")} message={this.state.message ?? i18n.t("error.unexpected")} />;
    }
    return this.props.children;
  }
}
