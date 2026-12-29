import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiPost } from "../api/client";
import type { ResourceType } from "./useAuth";

export type PowerVerb = "start" | "stop" | "restart" | "resume" | "reset" | "forceStop";

/** The API names the graceful verbs differently per machine kind. */
const VERBS: Record<ResourceType, Partial<Record<PowerVerb, string>>> = {
  vm: { stop: "shutdown", restart: "reboot" },
  lxc: {},
  docker: {},
};

const BASE: Record<ResourceType, string> = { vm: "/api/vms", lxc: "/api/lxc", docker: "/api/docker/containers" };
const LIST_KEY: Record<ResourceType, string> = { vm: "vms", lxc: "lxc", docker: "docker" };

export const machineApiPath = (type: ResourceType, key: string) => `${BASE[type]}/${encodeURIComponent(key)}`;

export function powerPath(type: ResourceType, key: string, verb: PowerVerb) {
  return `${machineApiPath(type, key)}/${VERBS[type][verb] ?? verb}`;
}

/** Start/stop/restart from any list; failures show up as a toast through the task feed. */
export function usePowerAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ type, key, verb }: { type: ResourceType; key: string; verb: PowerVerb }) => apiPost(powerPath(type, key, verb), {}),
    onSettled: (_data, _error, { type, key }) => {
      void qc.invalidateQueries({ queryKey: [LIST_KEY[type]] });
      void qc.invalidateQueries({ queryKey: [type, key] }); // its detail page
      void qc.invalidateQueries({ queryKey: ["system", "guests-overview"] });
      void qc.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
}
