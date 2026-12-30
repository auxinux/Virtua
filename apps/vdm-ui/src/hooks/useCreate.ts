import { createContext, useContext } from "react";
import type { GuestKind } from "@/lib/guestActions";

/** Opens the creation form from anywhere: the bar, the search, a node's page. */
export const CreateContext = createContext<(kind: GuestKind) => void>(() => {});
export const useCreate = () => useContext(CreateContext);
