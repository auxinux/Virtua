import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { connections, groupOf, loadConnections, useConnections, type ConnectionGroup, type SavedConnection } from "@/api/connections";
import { modeStore } from "@/api/localVirtua";
import { proxmoxClient } from "@/api/proxmoxClient";
import { getRuntimePlatform } from "@/api/runtime";
import { virtuaClient } from "@/api/virtuaClient";
import { DisposableStopDialog } from "@/components/DisposableStopDialog";
import { Layout } from "@/components/Layout";
import { SavedConnections } from "@/components/SavedConnections";
import { ServerWaiting } from "@/components/ServerIssue";
import { SignOutDialog } from "@/components/SignOutDialog";
import { useLanguage } from "@/i18n";
import { forgetInventory, useInventory } from "@/inventory";
import { cloudActions, cloudSource, localActions, localSource, proxmoxActions, proxmoxSource } from "@/sources";
import type { UsageMode } from "@/types";

// One chunk per page: the window opens without the consoles (xterm, noVNC,
// SPICE), by far the largest part of the code. Memoized: their props only
// change with what they show.
const loadConsole = () => import("@/pages/ConsolePage").then((m) => ({ default: memo(m.ConsolePage) }));
const loadResources = () => import("@/pages/ResourcePage").then((m) => ({ default: memo(m.ResourcePage) }));
const ConsolePage = lazy(loadConsole);
const ResourcePage = lazy(loadResources);
const Dashboard = lazy(() => import("@/pages/Dashboard").then((m) => ({ default: memo(m.Dashboard) })));
const ResourceDetailPage = lazy(() => import("@/pages/ResourceDetailPage").then((m) => ({ default: memo(m.ResourceDetailPage) })));
const SettingsPage = lazy(() => import("@/pages/SettingsPage").then((m) => ({ default: memo(m.SettingsPage) })));
const LocalSettingsPage = lazy(() => import("@/pages/LocalSettingsPage").then((m) => ({ default: memo(m.LocalSettingsPage) })));
const StoragePage = lazy(() => import("@/pages/StoragePage").then((m) => ({ default: memo(m.StoragePage) })));
const TasksPage = lazy(() => import("@/pages/TasksPage").then((m) => ({ default: memo(m.TasksPage) })));
const UnifiedPage = lazy(() => import("@/pages/UnifiedPage").then((m) => ({ default: memo(m.UnifiedPage) })));
const DisposablePage = lazy(() => import("@/pages/DisposablePage").then((m) => ({ default: memo(m.DisposablePage) })));
const ProxmoxResourcesPage = lazy(() => import("@/pages/ProxmoxResourcesPage").then((m) => ({ default: memo(m.ProxmoxResourcesPage) })));
const ProxmoxDetailPage = lazy(() => import("@/pages/ProxmoxDetailPage").then((m) => ({ default: memo(m.ProxmoxDetailPage) })));
const UsageModePage = lazy(() => import("@/pages/UsageModePage").then((m) => ({ default: memo(m.UsageModePage) })));
const AuthPage = lazy(() => import("@/pages/AuthPage").then((m) => ({ default: memo(m.AuthPage) })));
const ProxmoxAuthPage = lazy(() => import("@/pages/ProxmoxAuthPage").then((m) => ({ default: memo(m.ProxmoxAuthPage) })));
const EngineSetup = lazy(() => import("@/components/EngineSetup").then((m) => ({ default: memo(m.EngineSetup) })));

/** The pages most used next, fetched while the window is idle. */
function preloadPages() {
  void loadResources();
  void loadConsole();
}

function PageSpinner({ full = false }: { full?: boolean }) {
  return (
    <div className={`grid place-items-center ${full ? "h-screen bg-virtua-bg" : "h-full min-h-[8rem]"}`}>
      <div className="h-7 w-7 animate-spin rounded-full border-2 border-virtua-accent border-t-transparent" />
    </div>
  );
}

/** Pages of one machine: meaningless on another server. */
const isDetailPath = (path: string) => /^\/(console|resources)\/./.test(path);

export default function App() {
  const { t } = useLanguage();
  const navigate = useNavigate();
  const location = useLocation();
  const [usageMode, setUsageMode] = useState<"unset" | UsageMode>(() => modeStore.get());
  const [allowLocal, setAllowLocal] = useState(true);
  const [signingOut, setSigningOut] = useState<SavedConnection | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const saved = useConnections();

  // ── The view on screen: this computer, or one saved server ────────────────
  const group: ConnectionGroup | null = usageMode === "cloud" || usageMode === "proxmox" ? usageMode : null;
  const activeId = group ? saved.active[group] : null;
  const current = saved.list.find((c) => c.id === activeId) ?? null;

  const source = useMemo(() => {
    if (usageMode === "local") return localSource;
    if (!group || !saved.ready || !activeId) return null;
    if (group === "proxmox") {
      proxmoxClient.use(activeId);
      return proxmoxSource(activeId);
    }
    virtuaClient.use(activeId);
    return cloudSource(activeId);
  }, [usageMode, group, activeId, saved.ready]);

  const { view, refresh, restart } = useInventory(source);
  const refreshNow = useCallback(() => void refresh(), [refresh]);

  useEffect(() => {
    void loadConnections();
    const timer = window.setTimeout(preloadPages, 1500);
    return () => window.clearTimeout(timer);
  }, []);

  // Route asked on the command line (AuxiNux Shell: « Installer Windows 11 »
  // -> --quick-create-windows): local mode, then that page.
  const [launchRoute, setLaunchRoute] = useState<string | null>(null);
  useEffect(() => {
    invoke<string | null>("take_launch_request")
      .then((route) => {
        if (!route) return;
        modeStore.set("local");
        setUsageMode("local");
        setLaunchRoute(route);
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (launchRoute && usageMode === "local") {
      navigate(launchRoute);
      setLaunchRoute(null);
    }
  }, [launchRoute, usageMode, navigate]);

  useEffect(() => {
    let disposed = false;
    void getRuntimePlatform().then((platform) => {
      if (disposed || !platform.mobile) return;
      setAllowLocal(false);
      if (modeStore.get() === "local") {
        modeStore.set("cloud");
        setUsageMode("cloud");
      }
    });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    const blockDefaultContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
    };
    document.addEventListener("contextmenu", blockDefaultContextMenu);
    return () => document.removeEventListener("contextmenu", blockDefaultContextMenu);
  }, []);

  // The server refused the stored credentials: its card asks for them again.
  const lostSession = view?.phase === "login" && group === "proxmox" ? activeId : null;
  useEffect(() => {
    if (lostSession) void proxmoxClient.close(lostSession);
  }, [lostSession]);

  // ── Moving between views: every session stays open ────────────────────────
  /** Page last shown in each view, to come back to it. */
  const lastPaths = useRef(new Map<string, string>());
  const viewKey = source?.key ?? null;
  const pathname = useRef(location.pathname);
  pathname.current = location.pathname;

  const show = useCallback((mode: "unset" | UsageMode, connection?: SavedConnection | null) => {
    if (viewKey) lastPaths.current.set(viewKey, pathname.current);
    setNotice(null);
    if (mode === "unset") modeStore.clear();
    else modeStore.set(mode);
    if (connection !== undefined && (mode === "cloud" || mode === "proxmox")) connections.setActive(mode, connection?.id ?? null);
    const nextKey = mode === "local" ? "local" : mode === "unset" ? null : connection === undefined ? connections.active(mode)?.id : connection?.id;
    if (nextKey && nextKey !== viewKey) {
      const last = lastPaths.current.get(nextKey);
      if (last) navigate(last);
      else if (isDetailPath(pathname.current)) navigate("/");
    }
    setUsageMode(mode);
  }, [navigate, viewKey]);

  const openConnection = useCallback((connection: SavedConnection) => {
    // The card of the server being waited for: try it now.
    if (connection.id === viewKey) refreshNow();
    else show(groupOf(connection.kind), connection);
  }, [show, viewKey, refreshNow]);
  const showLocal = useCallback(() => show("local"), [show]);
  const showModes = useCallback(() => {
    setSigningOut(null);
    show("unset");
  }, [show]);
  const addServer = useCallback(() => show(group ?? "cloud", null), [show, group]);
  /** Where the header button leads from this computer: the last server, Virtua or Proxmox. */
  const lastServer = saved.list.find((c) => c.signedIn) ?? null;
  const switchMode = useCallback(() => {
    if (usageMode !== "local") return show("local");
    if (lastServer) show(groupOf(lastServer.kind), lastServer);
    else show("cloud");
  }, [show, usageMode, lastServer]);

  const signOut = useCallback(async (connection: SavedConnection, forget: boolean) => {
    const told = connection.kind === "proxmox"
      ? await proxmoxClient.signOut(connection.id).then(() => true, () => true)
      : connection.signedIn ? await virtuaClient.signOut(connection.id).catch(() => false) : true;
    forgetInventory(connection.id);
    lastPaths.current.delete(connection.id);
    if (forget) await connections.remove(connection.id);
    if (!told) setNotice(t("conn.sign_out_offline"));
  }, [t]);
  const forgetConnection = useCallback((connection: SavedConnection) => void signOut(connection, true).then(() => {
    // The one on screen: back to the sign-in page of its kind.
    if (connection.id === activeId) restart();
  }), [signOut, activeId, restart]);

  const authenticated = useCallback((connectionId: string) => {
    if (!group) return;
    setNotice(null);
    connections.setActive(group, connectionId);
    // The same server again: its view had stopped at the sign-in.
    restart();
  }, [group, restart]);

  // ── Screens without the main window ───────────────────────────────────────
  if (usageMode === "unset") {
    return <Suspense fallback={<PageSpinner full />}><UsageModePage allowLocal={allowLocal} onSelect={show} onOpen={openConnection} onForget={forgetConnection} /></Suspense>;
  }

  if (group && !saved.ready) return <PageSpinner full />;

  if (group && (!view || view.phase === "login" || (current && !current.signedIn && view.phase !== "ready"))) {
    const Page = group === "proxmox" ? ProxmoxAuthPage : AuthPage;
    return (
      <Suspense fallback={<PageSpinner full />}>
        <Page target={current} initialError={notice ?? view?.reason} onBack={showModes} onOpen={openConnection} onForget={forgetConnection} onAuthenticated={authenticated} />
      </Suspense>
    );
  }

  if (!view) return <PageSpinner full />;

  if (view.phase === "setup") {
    return (
      <div className="min-h-screen bg-virtua-bg p-8 text-virtua-text"><div className="mx-auto max-w-3xl space-y-4">
        <h1 className="text-2xl font-semibold">Virtua Desktop {__APP_VERSION__}</h1>
        <Suspense fallback={<PageSpinner />}><EngineSetup requiredOnly onReady={restart} /></Suspense>
        <button className="virtua-button" onClick={() => show("cloud")}>Se connecter plutôt à un serveur Virtua (Cloud)</button>
      </div></div>
    );
  }

  if (view.phase === "loading" || view.phase === "offline") {
    return (
      <ServerWaiting key={view.key} name={current?.label} issue={view.issue} onRetry={refreshNow} onBack={showModes}>
        {group ? <SavedConnections currentId={activeId} onOpen={openConnection} onForget={forgetConnection} /> : null}
      </ServerWaiting>
    );
  }

  // ── Main window ───────────────────────────────────────────────────────────
  const { user, nodes, resources, tasks, hostArch } = view.data;
  const connection = view.data.connection && view.issue ? { ...view.data.connection, status: "offline" as const } : view.data.connection;
  const local = usageMode === "local";
  const page = (kind: "all" | "vm" | "lxc" | "docker") => (
    <ResourcePage
      kind={kind}
      resources={resources}
      user={user}
      usageMode={usageMode}
      hostArch={local ? hostArch : null}
      listCreateOptions={local ? localActions.createOptions : undefined}
      createResource={local ? localActions.create : undefined}
      quickCreate={local ? localActions.quickCreate : cloudActions.quickCreate}
      runResourceAction={local ? localActions.run : cloudActions.run}
      onChanged={refresh}
    />
  );
  const dashboard = <Dashboard connection={connection} nodes={nodes} resources={resources} tasks={tasks} usageMode={usageMode} />;

  return (
    <>
      <Layout
        connection={connection}
        nodes={nodes}
        resources={resources}
        tasks={tasks}
        user={user}
        saved={current}
        issue={view.issue}
        usageMode={usageMode}
        allowLocal={allowLocal}
        onRetry={refreshNow}
        onSignOut={() => setSigningOut(current)}
        switchTo={!local ? "Local" : lastServer?.kind === "proxmox" ? "Proxmox" : "Cloud"}
        onSwitchMode={switchMode}
        onLocal={showLocal}
        onOpen={openConnection}
        onAdd={addServer}
        onModes={showModes}
      >
        {/* Keyed by view: a form or a selection never survives a change of server. */}
        <Suspense key={view.key} fallback={<PageSpinner />}>
          {usageMode === "proxmox" ? (
            <Routes>
              <Route path="/" element={<ConsolePage resources={resources} user={user} runResourceAction={proxmoxActions.run} onChanged={refresh} />} />
              <Route path="/console/:resourceId" element={<ConsolePage resources={resources} user={user} runResourceAction={proxmoxActions.run} onChanged={refresh} />} />
              <Route path="/dashboard" element={dashboard} />
              <Route path="/vms" element={<ProxmoxResourcesPage kind="vm" resources={resources} onChanged={refresh} />} />
              <Route path="/lxc" element={<ProxmoxResourcesPage kind="lxc" resources={resources} onChanged={refresh} />} />
              <Route path="/resources/:resourceId" element={<ProxmoxDetailPage resources={resources} onChanged={refresh} />} />
              <Route path="/tasks" element={<TasksPage tasks={tasks} onChanged={refreshNow} />} />
              <Route path="*" element={<ProxmoxResourcesPage kind="all" resources={resources} onChanged={refresh} />} />
            </Routes>
          ) : (
            <Routes>
              <Route path="/" element={local ? dashboard : <ConsolePage resources={resources} user={user} runResourceAction={cloudActions.run} onChanged={refresh} />} />
              <Route path="/console/:resourceId" element={<ConsolePage resources={resources} user={user} runResourceAction={local ? localActions.run : cloudActions.run} onChanged={refresh} />} />
              <Route path="/dashboard" element={dashboard} />
              <Route path="/inventory" element={page("all")} />
              <Route path="/vms" element={page("vm")} />
              <Route path="/lxc" element={page("lxc")} />
              <Route path="/docker" element={page("docker")} />
              <Route
                path="/resources/:resourceId"
                element={
                  <ResourceDetailPage
                    resources={resources}
                    user={user}
                    updateResource={local ? localActions.update : undefined}
                    deleteResource={local ? localActions.remove : undefined}
                    listSnapshots={local ? localActions.snapshots : undefined}
                    createSnapshot={local ? localActions.createSnapshot : cloudActions.createSnapshot}
                    deleteSnapshot={local ? localActions.deleteSnapshot : undefined}
                    rollbackSnapshot={local ? localActions.rollbackSnapshot : undefined}
                    onChanged={refresh}
                  />
                }
              />
              <Route path="/storage" element={local ? <StoragePage resources={resources} hostArch={hostArch} onChanged={refresh} /> : page("all")} />
              <Route path="/tasks" element={<TasksPage tasks={tasks} onClear={local ? localActions.clearTasks : cloudActions.clearTasks} onChanged={refreshNow} />} />
              <Route path="/settings" element={local ? <LocalSettingsPage /> : <SettingsPage connection={connection} currentId={activeId} onOpen={openConnection} onForget={forgetConnection} />} />
              {local ? <Route path="/unified" element={<UnifiedPage onChanged={refresh} />} /> : null}
              <Route path="/disposable" element={<DisposablePage resources={resources} api={local ? localActions.disposable : cloudActions.disposable} onChanged={refreshNow} />} />
              <Route path="*" element={page("all")} />
            </Routes>
          )}
        </Suspense>
        {usageMode === "proxmox" ? null : (
          <DisposableStopDialog key={`stop-${view.key}`} resources={resources} act={local ? localActions.disposable.act : cloudActions.disposable.act} onChanged={refreshNow} />
        )}
      </Layout>
      {signingOut ? (
        <SignOutDialog
          name={signingOut.label}
          onCancel={() => setSigningOut(null)}
          onChangeMode={showModes}
          onConfirm={async () => {
            await signOut(signingOut, false);
            setSigningOut(null);
            restart();
          }}
        />
      ) : null}
    </>
  );
}
