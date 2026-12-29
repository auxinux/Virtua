import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useVdmAuth } from "@/hooks/useVdmAuth";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/client";
import { useTaskActivity } from "@/hooks/useTaskActivity";
import { CreateResourceModal } from "@/components/CreateResourceModal";
import type { VdmTask } from "@/types/vdm";

function Icon({ path, className = "w-4 h-4" }: { path: string; className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d={path} />
    </svg>
  );
}

const MENU_ITEM = "vdm-menu-item w-full text-left px-3 py-2 text-sm transition-colors";

export function TopBar({ onOpenNav }: { onOpenNav?: () => void }) {
  const { user, isAdmin, logout } = useVdmAuth();
  const navigate = useNavigate();
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [createType, setCreateType] = useState<"vm" | "lxc" | "docker" | null>(null);

  // Here because the bar is always mounted: this poll also refreshes the resource
  // lists when a task completes (creation is asynchronous, so they cannot be
  // refreshed at submit time).
  const { count } = useTaskActivity();
  const tasksQuery = useQuery<VdmTask[]>({
    queryKey: ["vdm-tasks-running"],
    queryFn: () => api.get("/api/vdm/tasks?status=running&limit=10"),
    // The details are only worth a second poll while something runs.
    enabled: count > 0,
    refetchInterval: 4000,
  });

  const runningTasks = count > 0 ? tasksQuery.data ?? [] : [];

  return (
    <header className="flex items-center h-12 px-2 sm:px-4 border-b border-vdm-border bg-vdm-surface/50 gap-1 sm:gap-3 flex-shrink-0">
      <button type="button" aria-label="Open navigation" className="vdm-btn-ghost px-2 lg:hidden" onClick={onOpenNav}>
        <Icon path="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" className="w-5 h-5" />
      </button>
      {/* Active tasks indicator */}
      <button
        onClick={() => navigate("/tasks")}
        className="flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-vdm-surfaceHover transition-colors"
      >
        <Icon
          path="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 0 0 2.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 0 0-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75 2.25 2.25 0 0 0-.1-.664m-5.8 0A2.251 2.251 0 0 1 13.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25ZM6.75 12h.008v.008H6.75V12Zm0 3h.008v.008H6.75V15Zm0 3h.008v.008H6.75V18Z"
          className="w-4 h-4 text-vdm-textMuted"
        />
        <span className="text-sm text-vdm-textMuted">Tasks</span>
        {runningTasks.length > 0 && (
          <span className="flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-vdm-accent animate-pulse" />
            <span className="text-xs text-vdm-accentHover font-medium">{runningTasks.length}<span className="hidden sm:inline"> running</span></span>
          </span>
        )}
      </button>

      {/* Running task progress strip */}
      {runningTasks.length > 0 && (
        <div className="hidden lg:flex items-center gap-2 flex-1 min-w-0">
          {runningTasks.slice(0, 2).map((task) => (
            <div key={task.id} className="flex items-center gap-2 px-2 py-1 bg-vdm-surface rounded border border-vdm-border text-xs min-w-0">
              <div className="w-1.5 h-1.5 rounded-full bg-vdm-accent animate-pulse flex-shrink-0" />
              <span className="truncate text-vdm-textMuted max-w-32">{task.label}</span>
              <span className="text-vdm-accent font-medium flex-shrink-0">{task.progress}%</span>
            </div>
          ))}
          {runningTasks.length > 2 && (
            <span className="text-xs text-vdm-textMuted whitespace-nowrap">+{runningTasks.length - 2} more</span>
          )}
        </div>
      )}

      <div className={`flex-1 ${runningTasks.length > 0 ? "lg:hidden" : ""}`} />

      {/* Add resource */}
      {isAdmin && <div className="relative">
        <button
          aria-expanded={showAddMenu}
          onClick={() => setShowAddMenu((v) => !v)}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-vdm-accent text-white text-sm font-medium hover:bg-vdm-accentHover transition-colors"
        >
          <Icon path="M12 4.5v15m7.5-7.5h-15" className="w-4 h-4" />
          Add
        </button>
        {showAddMenu && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setShowAddMenu(false)} />
            <div className="absolute right-0 top-full mt-1 w-52 bg-vdm-surface border border-vdm-border rounded-lg shadow-xl z-30 overflow-hidden">
              <button
                onClick={() => { setShowAddMenu(false); setCreateType("vm"); }}
                className={`${MENU_ITEM} text-vdm-text hover:bg-vdm-surfaceHover`}
              >
                Virtual Machine
              </button>
              <button
                onClick={() => { setShowAddMenu(false); setCreateType("lxc"); }}
                className={`${MENU_ITEM} text-vdm-text hover:bg-vdm-surfaceHover`}
              >
                LXC Container
              </button>
              <button
                onClick={() => { setShowAddMenu(false); setCreateType("docker"); }}
                className={`${MENU_ITEM} text-vdm-text hover:bg-vdm-surfaceHover`}
              >
                Docker Container
              </button>
            </div>
          </>
        )}
      </div>}

      {/* User menu */}
      <div className="relative">
        <button
          aria-label="Account menu"
          aria-expanded={showUserMenu}
          onClick={() => setShowUserMenu((v) => !v)}
          className="flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-vdm-surfaceHover transition-colors"
        >
          <div className="w-6 h-6 rounded-full bg-vdm-accent/20 flex items-center justify-center flex-shrink-0">
            <span className="text-xs font-semibold text-vdm-accent">{(user?.displayName || user?.username || "?")[0].toUpperCase()}</span>
          </div>
          <span className="hidden sm:block text-sm text-vdm-text truncate max-w-40">{user?.displayName || user?.username}</span>
          <span className="hidden md:block text-xs text-vdm-textMuted capitalize">{user?.role}</span>
          <Icon path="m19.5 8.25-7.5 7.5-7.5-7.5" className="w-3 h-3 text-vdm-textMuted" />
        </button>

        {showUserMenu && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => setShowUserMenu(false)} />
            <div className="absolute right-0 top-full mt-1 w-48 bg-vdm-surface border border-vdm-border rounded-lg shadow-xl z-30 overflow-hidden">
              <div className="px-3 py-2 border-b border-vdm-border">
                <p className="text-sm font-medium text-vdm-text">{user?.displayName || user?.username}</p>
                <p className="text-xs text-vdm-textMuted capitalize">{user?.role}</p>
              </div>
              <button
                onClick={() => { navigate("/settings"); setShowUserMenu(false); }}
                className={`${MENU_ITEM} text-vdm-textMuted hover:text-vdm-text hover:bg-vdm-surfaceHover`}
              >
                Account Settings
              </button>
              <button
                onClick={() => { setShowUserMenu(false); logout().catch(() => { /* reported in the banner */ }); }}
                className={`${MENU_ITEM} text-vdm-danger hover:bg-vdm-danger/10`}
              >
                Sign Out
              </button>
            </div>
          </>
        )}
      </div>
      {createType && <CreateResourceModal open onClose={() => setCreateType(null)} type={createType} />}
    </header>
  );
}
