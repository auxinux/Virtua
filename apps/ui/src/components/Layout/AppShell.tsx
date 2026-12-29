import React, { Suspense, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../../utils/useAuth";
import { useWideLayout } from "../../utils/useMediaQuery";
import { AppContextMenu } from "../ui/AppContextMenu";
import { LoadingSpinner } from "../ui/LoadingSpinner";
import { ConfirmHost } from "../ui/confirmAction";
import { Toaster } from "../ui/Toaster";
import { RouteErrorBoundary } from "../RouteErrorBoundary";
import { CommandPalette } from "./CommandPalette";
import { MobileNav } from "./MobileNav";
import { Sidebar, SidebarDrawer } from "./Sidebar";
import { TaskPanel, useTaskFeed } from "./TaskPanel";
import { TopBar } from "./TopBar";

const COLLAPSED_KEY = "auxinux-sidebar-collapsed";
/** Pages that manage the whole area themselves (a console filling the screen). */
const FULL_BLEED = new Set(["/console", "/host/shell"]);

function Page() {
  const { pathname } = useLocation();
  const { i18n } = useTranslation();
  return (
    <Suspense fallback={<LoadingSpinner />}>
      {/* Keyed by path: a page that crashed does not poison the next one, and
          moving from one machine to another never keeps the previous one's
          half-filled forms. And by language: every text is read again. */}
      <RouteErrorBoundary key={`${i18n.language} ${pathname}`}><Outlet /></RouteErrorBoundary>
    </Suspense>
  );
}

function Shell() {
  const { pathname } = useLocation();
  const wide = useWideLayout();
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [mineOnly, setMineOnly] = useState(true);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  const { tasks, activeCount } = useTaskFeed(tasksOpen, mineOnly);

  const openMenu = useCallback(() => setMenuOpen(true), []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openTasks = useCallback(() => setTasksOpen(true), []);
  const closeTasks = useCallback(() => setTasksOpen(false), []);
  useEffect(() => { if (wide) setMenuOpen(false); }, [wide]);

  const toggleCollapsed = () => setCollapsed((previous) => {
    localStorage.setItem(COLLAPSED_KEY, previous ? "0" : "1");
    return !previous;
  });

  return (
    <div className="flex h-full flex-col">
      <TopBar onOpenMenu={openMenu} onOpenSearch={openSearch} onOpenTasks={openTasks} activeTasks={activeCount} />
      <div className="flex min-h-0 flex-1">
        {wide && <Sidebar mode="column" collapsed={collapsed} onToggleCollapsed={toggleCollapsed} />}
        <main className={`min-w-0 flex-1 bg-surface-800 ${FULL_BLEED.has(pathname) ? "overflow-hidden" : "overflow-y-auto overflow-x-hidden p-3 sm:p-4 xl:p-6"}`}>
          <Page />
        </main>
      </div>
      <MobileNav onOpenMenu={openMenu} onOpenTasks={openTasks} activeTasks={activeCount} />
      {!wide && <SidebarDrawer open={menuOpen} onClose={closeMenu} />}
      {tasksOpen && <TaskPanel tasks={tasks} activeCount={activeCount} mineOnly={mineOnly} onMineOnlyChange={setMineOnly} onClose={closeTasks} />}
      <CommandPalette open={searchOpen} onOpen={openSearch} onClose={closeSearch} />
      <Toaster />
      <ConfirmHost />
      <AppContextMenu />
    </div>
  );
}

/** Everything behind the login: session checks, then the page in its frame. */
export function ProtectedLayout() {
  const { user, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) return <LoadingSpinner />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.mustChangePassword) return <Navigate to="/change-password" replace />;

  const detached = new URLSearchParams(location.search).get("detached");
  if (location.pathname.startsWith("/vms/") && detached && ["serial", "vnc", "spice"].includes(detached)) {
    return <div className="h-full bg-surface-800"><Page /></div>;
  }
  return <Shell />;
}
