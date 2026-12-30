import { taskStatusLabel } from "@/lib/labels";

const TONES: Record<string, string> = {
  pending: "pill-gray", running: "pill-blue", completed: "pill-green", failed: "pill-red",
  cancelled: "pill-gray", "recovery-required": "pill-yellow", "completed-with-warning": "pill-yellow",
};

export function TaskStatusPill({ status }: { status: string }) {
  return <span className={`${TONES[status] ?? "pill-gray"} shrink-0 whitespace-nowrap`}>{taskStatusLabel(status)}</span>;
}
