import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";

export function Spinner({ className = "h-6 w-6" }: { className?: string }) {
  return <div className={`${className} animate-spin rounded-full border-2 border-accent-blue border-t-transparent`} />;
}

export function Loading() {
  return <div className="flex justify-center p-10"><Spinner /></div>;
}

/** Title of a page, what leads to it, and its main actions. */
export function PageHeader({ title, detail, parent, badge, children }: {
  title: ReactNode;
  detail?: ReactNode;
  parent?: { to: string; label: string };
  badge?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        {parent && (
          <Link to={parent.to} className="mb-1 inline-flex items-center gap-1 text-xs text-text-500 hover:text-text-200">
            {parent.label}<ChevronRight className="h-3 w-3" />
          </Link>
        )}
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-xl font-semibold text-text-100 [overflow-wrap:anywhere]">{title}</h1>
          {badge}
        </div>
        {detail && <p className="mt-0.5 text-sm text-text-400">{detail}</p>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-3">
      <h2 className="text-sm font-semibold text-text-200">{children}</h2>
      {action}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      {icon && <span className="text-text-500">{icon}</span>}
      <p className="text-sm text-text-400">{title}</p>
      {children}
    </div>
  );
}
