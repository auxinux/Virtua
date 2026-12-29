import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "./fonts/fonts.css";
import "./index.css";
import App from "./App";
import { initializeI18n } from "./i18n";
import { UNAUTHORIZED_EVENT } from "./api/client";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: true,
    },
  },
});

// A 401 on a page behind the login: ask the API whether the session is really
// over, and only then drop what is on screen and go back to the login page.
// Without this, an expired session left every panel empty until a reload.
let checkingSession = false;
window.addEventListener(UNAUTHORIZED_EVENT, () => {
  if (checkingSession || window.location.pathname === "/login") return;
  checkingSession = true;
  fetch("/api/auth/capabilities", { credentials: "include" })
    .then((res) => { if (res.status === 401 && window.location.pathname !== "/login") window.location.assign("/login"); })
    .catch(() => undefined)
    .finally(() => { checkingSession = false; });
});

await initializeI18n();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>
);
