import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Provider as JotaiProvider } from "jotai";
import App from "./App";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./index.css";
import { SidebarProvider } from "./components/ui/sidebar";
import { readPalette } from "@/state";
import { isWebKit } from "@/lib/platform";
import { connectAmarbot } from "@/lib/amarbot-host";

connectAmarbot();

document.documentElement.dataset.style = readPalette();
if (isWebKit) document.documentElement.dataset.engine = "webkit";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <JotaiProvider>
      <TooltipProvider>
        <SidebarProvider className="h-full min-h-0">
          <App />
        </SidebarProvider>
      </TooltipProvider>
    </JotaiProvider>
  </StrictMode>,
);
