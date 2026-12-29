import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { useSessionExpiry, useVdmAuth } from "@/hooks/useVdmAuth";
import { Sidebar } from "@/components/Layout/Sidebar";
import { TopBar } from "@/components/Layout/TopBar";
import { ErrorBoundary } from "@/components/ErrorBoundary";

const Login = lazy(() => import("@/pages/Login"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const InventoryPage = lazy(() => import("@/pages/InventoryPage"));
const NodesPage = lazy(() => import("@/pages/NodesPage"));
const VmsPage = lazy(() => import("@/pages/VmsPage"));
const LxcPage = lazy(() => import("@/pages/LxcPage"));
const DockerPage = lazy(() => import("@/pages/DockerPage"));
const DockerComposePage = lazy(() => import("@/pages/DockerComposePage"));
const DockerVolumesPage = lazy(() => import("@/pages/DockerVolumesPage"));
const StoragePage = lazy(() => import("@/pages/StoragePage"));
const IsosPage = lazy(() => import("@/pages/IsosPage"));
const TasksPage = lazy(() => import("@/pages/TasksPage"));
const BackupsPage = lazy(() => import("@/pages/BackupsPage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage"));
const LogsPage = lazy(() => import("@/pages/LogsPage"));
const ConsoleWindowPage = lazy(() => import("@/pages/ConsoleWindowPage"));

function Spinner() {
  return (
    <div className="flex items-center justify-center h-full min-h-[200px]">
      <div className="w-8 h-8 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

function AppShell({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);
  const hideTimer = useRef<number>();
  useEffect(() => {
    const listener = (event: Event) => {
      setApiError((event as CustomEvent<string>).detail || "The operation failed");
      // One timer: the one of an earlier message must not hide this one early.
      window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setApiError(null), 12_000);
    };
    window.addEventListener("vdm-api-error", listener);
    return () => { window.removeEventListener("vdm-api-error", listener); window.clearTimeout(hideTimer.current); };
  }, []);
  // Following a link in the drawer leads to the page, not to the drawer again.
  useEffect(() => setNavOpen(false), [pathname]);
  return (
    <div className="vdm-screen flex overflow-hidden bg-vdm-bg">
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
        <TopBar onOpenNav={() => setNavOpen(true)} />
        {apiError && (
          <div role="alert" className="mx-3 sm:mx-4 mt-3 flex items-start gap-3 rounded-lg border border-vdm-danger/40 bg-vdm-danger/10 px-3 py-2 text-sm text-vdm-danger">
            <span className="flex-1 min-w-0 break-words max-h-32 overflow-y-auto">{apiError}</span>
            <button type="button" className="flex-shrink-0 underline" onClick={() => setApiError(null)}>Dismiss</button>
          </div>
        )}
        <main className="flex-1 overflow-auto p-3 sm:p-4">
          <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  const { isAuthenticated, isLoading, unreachable, retry, user } = useVdmAuth();
  useSessionExpiry();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center vdm-screen bg-vdm-bg">
        <div className="w-8 h-8 border-2 border-vdm-accent border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (unreachable) {
    return (
      <div className="vdm-screen flex items-center justify-center bg-vdm-bg p-4">
        <div className="vdm-card max-w-md p-6 space-y-3 text-center">
          <h1 className="text-base font-semibold text-vdm-text">The VDM does not answer</h1>
          <p className="text-sm text-vdm-textMuted break-words">{unreachable}</p>
          <button className="vdm-btn-primary" onClick={retry}>Try again</button>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <Routes>
        <Route path="*" element={<Suspense fallback={<Spinner />}><Login /></Suspense>} />
      </Routes>
    );
  }

  if (window.location.pathname === "/console" && !user?.mustChangePassword) {
    return <ErrorBoundary><Suspense fallback={<Spinner />}><ConsoleWindowPage /></Suspense></ErrorBoundary>;
  }

  return (
    <AppShell>
      <Suspense fallback={<Spinner />}>
        {user?.mustChangePassword ? <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to="/settings" replace />} />
        </Routes> : <Routes>
          <Route path="/" element={<Navigate to={user?.mustChangePassword ? "/settings" : "/dashboard"} replace />} />
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/inventory" element={<InventoryPage />} />
          <Route path="/inventory/:type/:node/:name/*" element={<InventoryPage />} />
          <Route path="/nodes" element={<NodesPage />} />
          <Route path="/vms" element={<VmsPage />} />
          <Route path="/lxc" element={<LxcPage />} />
          <Route path="/docker" element={<DockerPage />} />
          <Route path="/docker/compose" element={<DockerComposePage />} />
          <Route path="/docker/volumes" element={<DockerVolumesPage />} />
          <Route path="/storage" element={<StoragePage />} />
          <Route path="/storage/:name" element={<StoragePage />} />
          <Route path="/isos" element={<IsosPage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/backups" element={<BackupsPage />} />
          <Route path="/logs" element={<LogsPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<Navigate to={user?.mustChangePassword ? "/settings" : "/dashboard"} replace />} />
        </Routes>}
      </Suspense>
    </AppShell>
  );
}
