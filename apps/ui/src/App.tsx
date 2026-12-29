import React, { Suspense, lazy, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate, useParams } from "react-router-dom";
import { ProtectedLayout } from "./components/Layout/AppShell";
import { LoadingSpinner } from "./components/ui/LoadingSpinner";
import { useAuth } from "./utils/useAuth";
import { initializeTheme } from "./utils/theme";
import { AccessDenied } from "./components/auth/AccessDenied";
import { tr } from "./i18nText";

// Lazy-loaded pages
const Login = lazy(() => import("./pages/Login"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const NodeOverviewPage = lazy(() => import("./pages/NodeOverviewPage"));
const CreateWizardPage = lazy(() => import("./pages/CreateWizardPage"));
const HostOverview = lazy(() => import("./pages/HostOverview"));
const HealthPage = lazy(() => import("./pages/HealthPage"));
const HostShell = lazy(() => import("./pages/HostShell"));
const ConsolePage = lazy(() => import("./pages/ConsolePage"));
const DesktopDevicesPage = lazy(() => import("./pages/DesktopDevicesPage"));
const VmList = lazy(() => import("./pages/vm/VmList"));
const VmDetail = lazy(() => import("./pages/vm/VmDetail"));
const VmCreate = lazy(() => import("./pages/vm/VmCreate"));
const DisposablePage = lazy(() => import("./pages/vm/DisposablePage"));
const QuickCreatePage = lazy(() => import("./pages/vm/QuickCreatePage"));
const LxcList = lazy(() => import("./pages/lxc/LxcList"));
const LxcDetail = lazy(() => import("./pages/lxc/LxcDetail"));
const LxcCreate = lazy(() => import("./pages/lxc/LxcCreate"));
const DockerList = lazy(() => import("./pages/docker/DockerList"));
const DockerDetail = lazy(() => import("./pages/docker/DockerDetail"));
const DockerCreate = lazy(() => import("./pages/docker/DockerCreate"));
const DockerCompose = lazy(() => import("./pages/docker/DockerCompose"));
const DockerVolumes = lazy(() => import("./pages/docker/DockerVolumes"));
const StorageDashboard = lazy(() => import("./pages/storage/StorageDashboard"));
const PoolDetail = lazy(() => import("./pages/storage/PoolDetail"));
const IsoManager = lazy(() => import("./pages/storage/IsoManager"));
const TemplatesPage = lazy(() => import("./pages/storage/TemplatesPage"));
const BackupsPage = lazy(() => import("./pages/storage/BackupsPage"));
const NetworkPage = lazy(() => import("./pages/network/NetworkPage"));
const FirewallPage = lazy(() => import("./pages/network/FirewallPage"));
const UserList = lazy(() => import("./pages/users/UserList"));
const UserDetail = lazy(() => import("./pages/users/UserDetail"));
const AuditPage = lazy(() => import("./pages/AuditPage"));
const CrashesPage = lazy(() => import("./pages/CrashesPage"));
const SettingsPage = lazy(() => import("./pages/SettingsPage"));
const AboutPage = lazy(() => import("./pages/AboutPage"));
const ChangePassword = lazy(() => import("./pages/ChangePassword"));

function HomeRedirect() {
  const { capabilities, isLoading } = useAuth();
  if (isLoading) return <LoadingSpinner />;
  return <Navigate to={capabilities?.defaultRoute ?? "/access-denied"} replace />;
}

function SectionRoute({
  section,
  children,
}: {
  section: keyof NonNullable<ReturnType<typeof useAuth>["capabilities"]>["sections"];
  children: React.ReactNode;
}) {
  const { capabilities, isLoading } = useAuth();
  if (isLoading) return <LoadingSpinner />;
  if (!capabilities?.sections[section]) {
    return <AccessDenied />;
  }
  return <>{children}</>;
}

/**
 * The rights are read once a minute: a machine just created or renamed is not
 * in them yet. Ask again before refusing, and go on asking while refused.
 */
function AskAgain({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    let gone = false;
    const ask = () => qc.refetchQueries({ queryKey: ["auth", "capabilities"] }).finally(() => { if (!gone) setAsked(true); });
    void ask();
    const timer = window.setInterval(ask, 5_000);
    return () => { gone = true; window.clearInterval(timer); };
  }, [qc]);
  return asked ? <>{children}</> : <LoadingSpinner />;
}

function ResourceRoute({
  resourceType,
  paramName,
  children,
}: {
  resourceType: "vm" | "lxc" | "docker";
  paramName: "name" | "id";
  children: React.ReactNode;
}) {
  const params = useParams();
  const resourceName = params[paramName];
  const { capabilities, isLoading } = useAuth();
  if (isLoading) return <LoadingSpinner />;
  if (!capabilities || !resourceName) return <AccessDenied />;
  if (capabilities.role === "ADMIN") return <>{children}</>;

  const allowed =
    resourceType === "vm"
      ? capabilities.resources.vms.some((entry) => entry.name === resourceName)
      : resourceType === "lxc"
        ? capabilities.resources.lxc.some((entry) => entry.name === resourceName)
        : capabilities.resources.docker.some((entry) => entry.id === resourceName || entry.id.startsWith(resourceName) || resourceName.startsWith(entry.id));

  if (!allowed) {
    return <AskAgain><AccessDenied message={tr("You do not have the required rights to access this resource.")} /></AskAgain>;
  }
  return <>{children}</>;
}

export default function App() {
  React.useEffect(() => {
    initializeTheme();
  }, []);

  return (
    <BrowserRouter>
      <Suspense fallback={<LoadingSpinner />}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/change-password" element={<ChangePassword />} />
          <Route element={<ProtectedLayout />}>
          <Route path="/access-denied" element={<AccessDenied />} />

          <Route path="/" element={<HomeRedirect />} />
          <Route path="/nodes/:name" element={<SectionRoute section="host"><NodeOverviewPage /></SectionRoute>} />
          <Route path="/nodes/:name/settings" element={<SectionRoute section="settings"><SettingsPage /></SectionRoute>} />
          <Route path="/host" element={<SectionRoute section="host"><HostOverview /></SectionRoute>} />
          <Route path="/dashboard" element={<SectionRoute section="dashboard"><Dashboard /></SectionRoute>} />
          <Route path="/console" element={<ConsolePage />} />
          <Route path="/account" element={<DesktopDevicesPage />} />
          <Route path="/about" element={<AboutPage />} />
          {/* Legacy path kept so old links/bookmarks still resolve. */}
          <Route path="/desktop" element={<Navigate to="/account" replace />} />
          <Route path="/health" element={<SectionRoute section="health"><HealthPage /></SectionRoute>} />
          <Route path="/host/shell" element={<SectionRoute section="hostShell"><HostShell /></SectionRoute>} />
          <Route path="/create" element={<SectionRoute section="createWizard"><CreateWizardPage /></SectionRoute>} />

          <Route path="/vms" element={<SectionRoute section="vms"><VmList /></SectionRoute>} />
          <Route path="/vms/create" element={<SectionRoute section="vmCreate"><VmCreate /></SectionRoute>} />
          <Route path="/vms/quick-create" element={<SectionRoute section="vmCreate"><QuickCreatePage /></SectionRoute>} />
          <Route path="/vms/disposable" element={<SectionRoute section="vms"><DisposablePage /></SectionRoute>} />
          <Route path="/vms/:name" element={<ResourceRoute resourceType="vm" paramName="name"><VmDetail /></ResourceRoute>} />

          <Route path="/lxc" element={<SectionRoute section="lxc"><LxcList /></SectionRoute>} />
          <Route path="/lxc/create" element={<SectionRoute section="lxcCreate"><LxcCreate /></SectionRoute>} />
          <Route path="/lxc/:name" element={<ResourceRoute resourceType="lxc" paramName="name"><LxcDetail /></ResourceRoute>} />

          <Route path="/docker" element={<SectionRoute section="docker"><DockerList /></SectionRoute>} />
          <Route path="/docker/create" element={<SectionRoute section="dockerCreate"><DockerCreate /></SectionRoute>} />
          <Route path="/docker/compose" element={<SectionRoute section="docker"><DockerCompose /></SectionRoute>} />
          <Route path="/docker/volumes" element={<SectionRoute section="docker"><DockerVolumes /></SectionRoute>} />
          <Route path="/docker/:id" element={<ResourceRoute resourceType="docker" paramName="id"><DockerDetail /></ResourceRoute>} />

          <Route path="/storage" element={<SectionRoute section="storageOverview"><StorageDashboard /></SectionRoute>} />
          <Route path="/storage/pools/:name" element={<SectionRoute section="storageOverview"><PoolDetail /></SectionRoute>} />
          <Route path="/nodes/:nodeName/storage/pools/:name" element={<SectionRoute section="storageOverview"><PoolDetail /></SectionRoute>} />
          <Route path="/storage/isos" element={<SectionRoute section="isoLibrary"><IsoManager /></SectionRoute>} />
          <Route path="/templates" element={<TemplatesPage />} />
          <Route path="/storage/backups" element={<SectionRoute section="backups"><BackupsPage /></SectionRoute>} />

          <Route path="/network" element={<SectionRoute section="network"><NetworkPage /></SectionRoute>} />
          <Route path="/network/firewall" element={<SectionRoute section="firewall"><FirewallPage /></SectionRoute>} />

          <Route path="/users" element={<SectionRoute section="users"><UserList /></SectionRoute>} />
          <Route path="/users/:id" element={<SectionRoute section="users"><UserDetail /></SectionRoute>} />

          <Route path="/audit" element={<SectionRoute section="audit"><AuditPage /></SectionRoute>} />
          <Route path="/crashes" element={<SectionRoute section="crashes"><CrashesPage /></SectionRoute>} />
          <Route path="/settings" element={<SectionRoute section="settings"><SettingsPage /></SectionRoute>} />

          <Route path="*" element={<HomeRedirect />} />
          </Route>
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
