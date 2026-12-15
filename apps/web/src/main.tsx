import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { restoreAfterReload } from "./views/drafts";
import { ErrorBoundary } from "./views/ErrorBoundary";
import "./styles.css";
import "./desk.css";

// Errors outside React's render (event handlers, timers, promises) go on record too; they never blank the page.
addEventListener("error", (e) => console.error(`[apollo:error] ${e.error?.stack ?? e.message}`));
addEventListener("unhandledrejection", (e) => console.error(`[apollo:rejection] ${e.reason?.stack ?? e.reason}`));

// An update that reloaded this page in place saved the drafts and open chats first.
restoreAfterReload();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary area="App">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
