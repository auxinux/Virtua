import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { ApiError } from "@/api/client";
import { AppContextMenu } from "@/components/ui/AppContextMenu";
import { lang } from "@/lib/i18n";
import { applyTheme, getStoredTheme } from "@/lib/theme";
import "./index.css";

applyTheme(getStoredTheme());
document.documentElement.lang = lang;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A refusal (4xx) or a node that did not answer (502/504, already retried
      // by the VDM) gives the same result a second later.
      retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status >= 400),
      staleTime: 15_000,
      // Polling stops in a hidden tab, so the data is refreshed when it comes back.
      refetchOnWindowFocus: true,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
        {/* VDM never falls back to the browser's native context menu. */}
        <AppContextMenu />
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
);
