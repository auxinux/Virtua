import { useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError, SESSION_EXPIRED_EVENT } from "@/api/client";
import type { VdmUser } from "@/types/vdm";

export function useVdmAuth() {
  const queryClient = useQueryClient();

  const meQuery = useQuery<VdmUser | null>({
    queryKey: ["vdm-me"],
    queryFn: async () => {
      try {
        return await api.get<VdmUser>("/api/vdm/auth/me");
      } catch (error) {
        // Only a 401 means "not signed in". A VDM that restarts or a rate limit
        // used to throw a signed-in user back to the login page.
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    retry: false,
    staleTime: 60_000,
  });

  const loginMutation = useMutation({
    mutationFn: (creds: { username: string; password: string }) =>
      api.post<{ ok: boolean; user: VdmUser }>("/api/vdm/auth/login", creds),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vdm-me"] }),
  });

  const logoutMutation = useMutation({
    mutationFn: () => api.post("/api/vdm/auth/logout"),
    onSuccess: () => signedOut(queryClient),
  });

  return {
    user: meQuery.data ?? null,
    isLoading: meQuery.isLoading,
    /** The VDM did not say who is signed in: neither the login page nor the app can be shown. */
    unreachable: meQuery.isError && meQuery.data === undefined ? (meQuery.error as Error).message : null,
    retry: () => { void meQuery.refetch(); },
    isAuthenticated: !!meQuery.data,
    isAdmin: meQuery.data?.role === "admin",
    login: loginMutation.mutateAsync,
    logout: logoutMutation.mutateAsync,
    loginError: loginMutation.error?.message ?? null,
    isLoggingIn: loginMutation.isPending,
  };
}

/** Forget everything the previous account could see, then show the login page. */
function signedOut(queryClient: ReturnType<typeof useQueryClient>) {
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "vdm-me" });
  queryClient.setQueryData(["vdm-me"], null);
}

/** Mounted once: a session that ends while the app is open leads back to the login page. */
export function useSessionExpiry() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const onExpired = () => signedOut(queryClient);
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, [queryClient]);
}
