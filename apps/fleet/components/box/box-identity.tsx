import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import type { FleetBox } from "@/app/fleet";
import { boxStatus } from "@/components/status/format";
import { Signal } from "@/components/status/signal";
import { buttonVariants } from "@/components/ui/button";
import { CopyKeyButton } from "./copy-key-button";

// The page's one heading: the box's short ID beside its state at a glance.
// Under it the full SHA-256 key, selectable in one click or copied with the
// button, and the way back to the fleet.
export function BoxIdentity({ box }: { box: FleetBox }) {
  const { status, label } = boxStatus(box);
  return (
    <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="font-mono text-2xl font-semibold tracking-tight text-foreground">{box.key.slice(0, 8)}</h1>
          <Signal status={status} className="text-sm">
            {label}
          </Signal>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 font-mono text-xs break-all text-muted-foreground select-all">
            <span className="sr-only">Full key: </span>
            {box.key}
          </p>
          <CopyKeyButton value={box.key} />
        </div>
      </div>
      <Link href="/" className={buttonVariants({ variant: "outline", size: "sm", className: "shrink-0 self-start" })}>
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        Back to Fleet
      </Link>
    </div>
  );
}
