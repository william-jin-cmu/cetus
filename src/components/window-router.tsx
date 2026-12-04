"use client";
import { useEffect, useState } from "react";
import { installMainWindowFocusGuard } from "@/components/chat/composer-autofocus";
import { QuickPanel } from "@/components/quick/quick-panel";
import { SnipOverlay } from "@/components/quick/snip-overlay";
import { Toaster } from "@/components/ui/sonner";
import { ArtifactSaveToasts } from "@/components/artifact-save-toasts";

/** cetus runs two webviews off one static bundle: the full app (`main`) and the
 *  frameless global launcher (`quick`). Render the launcher only in the quick
 *  window so the main app's effects — and its single `quick-launch` listener —
 *  never mount twice.
 *
 *  The label is resolved in an effect (not synchronously) so the static export
 *  and the first client render both return `null` — no hydration mismatch — and
 *  the heavy main tree mounts a microtask later in the main window only. */
export function WindowRouter({ children }: { children: React.ReactNode }) {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    import("@/lib/host/window")
      .then(({ getCurrentWindow }) => {
        if (alive) setLabel(getCurrentWindow().label);
      })
      .catch(() => {
        if (alive) setLabel("main");
      });
    return () => {
      alive = false;
    };
  }, []);

  const isMain = label !== null && label !== "quick" && label !== "snip";
  useEffect(() => {
    if (!isMain) return;
    return installMainWindowFocusGuard();
  }, [isMain]);

  if (label === null) return null;
  if (label === "quick") return <QuickPanel />;
  if (label === "snip") return <SnipOverlay />;
  // Main window only: toasts (e.g. a notification pointing at a deleted chat).
  return (
    <>
      {children}
      <Toaster />
      {/* Save-panel outcomes arrive as events (they can outlive page state). */}
      <ArtifactSaveToasts />
    </>
  );
}
