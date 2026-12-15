import { createContext, use } from "react";
import type { ThreadId } from "@apollo/protocol";
import type { Call } from "./client/rpc";
import type { Store } from "./client/store";
import type { SettingsSection } from "./views/Settings";

export interface AppApi {
  call: Call;
  store: Store;
  /** Opens Settings over the current chat or draft, which stay as they are. */
  openSettings: (section?: SettingsSection) => void;
  /** App navigation for slash commands and run panels; absent where there is no shell (tests). */
  newChat?: () => void;
  openPalette?: () => void;
  openThread?: (id: ThreadId) => void;
}

export const AppContext = createContext<AppApi | null>(null);

export function useApp(): AppApi {
  const v = use(AppContext);
  if (!v) throw new Error("AppContext missing");
  return v;
}
