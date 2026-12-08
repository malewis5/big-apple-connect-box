import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import type { FleetBox } from "@/app/fleet";
import { boxStatus, Signal } from "@/components/signal";
import { CopyKeyButton } from "./copy-key-button";

// The page's one heading: a quiet inline back link above the box's short ID
// and primary state, with the full SHA-256 key on one clean truncated line
// beside the Copy key button.
export function BoxIdentity({ box }: { box: FleetBox }) {
  const { status, label } = boxStatus(box);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Link
        href="/"
        className="mb-1 inline-flex w-fit items-center gap-1.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" strokeWidth={1.75} />
        Fleet
      </Link>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="font-mono text-2xl font-semibold tracking-tight text-foreground">{box.key.slice(0, 8)}</h1>
        <Signal status={status} className="text-sm">
          {label}
        </Signal>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <p
          title={box.key}
          className="min-w-0 truncate font-mono text-xs text-muted-foreground select-all"
        >
          <span className="sr-only">Full key: </span>
          {box.key}
        </p>
        <CopyKeyButton value={box.key} />
      </div>
    </div>
  );
}
