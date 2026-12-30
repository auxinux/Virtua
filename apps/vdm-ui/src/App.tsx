import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { useSessionExpiry, useVdmAuth } from "@/hooks/useVdmAuth";
import { AlertCircle, X } from "lucide-react";
import { CommandPalette } from "@/components/Layout/CommandPalette";
import { MobileNav } from "@/components/Layout/MobileNav";
import { Sidebar } from "@/components/Layout/Sidebar";
import { TaskPanel } from "@/components/Layout/TaskPanel";
import { TopBar } from "@/components/Layout/TopBar";
import { CreateResourceModal } from "@/components/CreateResourceModal";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Spinner as Wheel } from "@/components/ui/page";
import { CreateContext } from "@/hooks/useCreate";
import { useTaskActivity } from "@/hooks/useTaskActivity";
import type { GuestKind } from "@/lib/guestActions";
import { tr } from "@/lib/i18n";

const Login = lazy(() => import("@/pages/Login"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const InventoryPage = lazy(() => import("@/pages/InventoryPage"));
const NodesPage = lazy(() => import("@/pages/NodesPage"));
const NodePage = lazy(() => import("@/pages/NodePage"));
const MachinesPage = lazy(() => import("@/pages/MachinesPage"));
const DockerComposePage = lazy(() => import("@/pages/DockerComposePage"));
const DockerVolumesPage = lazy(() => import("@/pages/DockerVolumesPage"));
const StoragePage = lazy(() => import("@/pages/StoragePage"));
const SharedStoragePage = lazy(() => import("@/pages/SharedStoragePage"));
const LocalStoragePage = lazy(() => import("@/pages/LocalStoragePage"));
const IsosPage = lazy(() => import("@/pages/IsosPage"));
const TasksPage = lazy(() => import("@/pages/TasksPage"));
const BackupsPage = lazy(() => import("@/pages/BackupsPage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage"));
const LogsPage = lazy(() => import("@/pages/LogsPage"));
const ConsoleWindowPage = lazy(() => import("@/pages/ConsoleWindowPage"));

function Spinner() {
  return (
    <div className="flex items-center justify-center h-full min-h-[200px]">
      <Wheel className="h-8 w-8" />
    </div>
  );
}

function AppShell({ children }: { children: React.ReactNode }) {
  const { pathname } = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [createKind, setCreateKind] = useState<GuestKind | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);
  const hideTimer = useRef<number>();
  // Here because the shell is always mounted: this poll also refreshes the
  // machine lists when a task ends (a creation is asynchronous).
  const { count } = useTaskActivity();

  useEffect(() => {
    const listener = (event: Event) => {
      setApiError((event as CustomEvent<string>).detail || tr("The operation failed"));
      // One timer: the one of an earlier message must not hide this one early.
      window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setApiError(null), 12_000);
    };
    window.addEventListener("vdm-api-error", listener);
    return () => { window.removeEventListener("vdm-api-error", listener); window.clearTimeout(hideTimer.current); };
  }, []);
  // Following a link in the drawer leads to the page, not to the drawer again.
  useEffect(() => setNavOpen(false), [pathname]);

  const openNav = useCallback(() => setNavOpen(true), []);
  const closeNav = useCallback(() => setNavOpen(false), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openTasks = useCallback(() => setTasksOpen(true), []);
  const closeTasks = useCallback(() => setTasksOpen(false), []);

  return (
    <CreateContext.Provider value={setCreateKind}>
      <div className="flex h-full flex-col overflow-hidden">
        <TopBar onOpenNav={openNav} onOpenSearch={openSearch} onOpenTasks={openTasks} activeTasks={count} />
        <div className="flex min-h-0 flex-1">
          <Sidebar open={navOpen} onClose={closeNav} />
          <main className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden bg-surface-800 p-3 sm:p-4 xl:p-6">
            <div className="mx-auto max-w-[100rem]"><ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary></div>
          </main>
        </div>
        <MobileNav onOpenNav={openNav} onOpenTasks={openTasks} activeTasks={count} />
      </div>
      {tasksOpen && <TaskPanel activeCount={count} onClose={closeTasks} />}
      <CommandPalette open={searchOpen} onOpen={openSearch} onClose={closeSearch} />
      {createKind && <CreateResourceModal key={createKind} open onClose={() => setCreateKind(null)} type={createKind} />}
      {/* Over the dialogs: the refusal of what was asked in one must be readable. */}
      {apiError && createPortal(
        <div role="alert" className="floating-panel fixed inset-x-3 bottom-20 z-[1300] flex items-start gap-3 !border-vdm-danger/50 px-3.5 py-3 text-sm sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-96">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-vdm-danger" />
          <span className="max-h-40 min-w-0 flex-1 overflow-y-auto text-text-200 [overflow-wrap:anywhere]">{apiError}</span>
          <button type="button" className="shrink-0 text-text-500 hover:text-text-100" aria-label={tr("Dismiss")} onClick={() => setApiError(null)}><X className="h-4 w-4" /></button>
        </div>,
        document.body,
      )}
    </CreateContext.Provider>
  );
}

export default function App() {
  const { isAuthenticated, isLoading, unreachable, retry, user } = useVdmAuth();
  useSessionExpiry();

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full bg-vdm-bg">
        <Wheel className="h-8 w-8" />
      </div>
    );
  }

  if (unreachable) {
    return (
      <div className="h-full flex items-center justify-center bg-vdm-bg p-4">
        <div className="vdm-card max-w-md p-6 space-y-3 text-center">
          <h1 className="text-base font-semibold text-vdm-text">{tr("The VDM does not answer")}</h1>
          <p className="text-sm text-vdm-textMuted break-words">{unreachable}</p>
          <button className="vdm-btn-primary" onClick={retry}>{tr("Try again")}</button>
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
          <Route path="/inventory" element={<MachinesPage />} />
          <Route path="/inventory/:type/:node/:name/*" element={<InventoryPage />} />
          <Route path="/nodes" element={<NodesPage />} />
          <Route path="/nodes/:name" element={<NodePage />} />
          <Route path="/vms" element={<MachinesPage kind="vm" />} />
          <Route path="/lxc" element={<MachinesPage kind="lxc" />} />
          <Route path="/docker" element={<MachinesPage kind="docker" />} />
          <Route path="/docker/compose" element={<DockerComposePage />} />
          <Route path="/docker/volumes" element={<DockerVolumesPage />} />
          <Route path="/storage" element={<StoragePage />} />
          <Route path="/storage/:name" element={<SharedStoragePage />} />
          <Route path="/local-storage" element={<LocalStoragePage />} />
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
