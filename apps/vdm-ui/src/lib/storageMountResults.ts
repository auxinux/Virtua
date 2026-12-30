import { tr } from "@/lib/i18n";
export interface StorageMountResult {
  node: string;
  ok: boolean;
  error?: string;
}

export function mountFailureMessage(results: StorageMountResult[]): string | null {
  const failures = results.filter((result) => !result.ok);
  if (failures.length === 0) return null;
  return failures.map((result) => `${result.node}: ${result.error || tr("The mount failed")}`).join("; ");
}
