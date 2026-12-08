"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

type State = "idle" | "copied" | "failed";

const LABELS: Record<State, string> = { idle: "Copy key", copied: "Copied", failed: "Copy failed" };

// Copies the box's full key. The button says Copied for two seconds, and a
// polite live region tells a screen reader the same.
export function CopyKeyButton({ value }: { value: string }) {
  const [state, setState] = useState<State>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const reset = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(reset);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" onClick={copy} className="h-7 gap-1.5 px-2 text-[13px] text-muted-foreground">
        {state === "copied" ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
        {LABELS[state]}
      </Button>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "Box key copied" : state === "failed" ? "Could not copy the box key" : ""}
      </span>
    </>
  );
}
