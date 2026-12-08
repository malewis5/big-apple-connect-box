import { Suspense } from "react";
import { type Breadcrumb, ControlPlaneShell, type NavKey } from "@/components/control-plane-shell";
import { Progress, ProgressLabel } from "@/components/ui/progress";
import { latestTag, STALE_HOURS } from "./fleet";
import { BOX_KEPT_DAYS } from "./model";

export type { Breadcrumb, NavKey };

export type FrameProps = {
  // The page's name: the h1, and the last step of the trail by default.
  title: string;
  // A line under the title.
  description?: React.ReactNode;
  // The trail after "Control Plane". By default the page's sidebar entry,
  // then the title when it differs (Fleet, Status, Fleet / Box).
  breadcrumbs?: Breadcrumb[];
  // Beside the title, on the right: a count, a time, an action.
  headerMeta?: React.ReactNode;
  // The sidebar link marked current. By default the one named like the
  // title, else Fleet (a box belongs to the fleet).
  activeNav?: NavKey | null;
  // Leaves out the title row (h1, description, headerMeta), for a page that
  // draws its own h1, like a box's short ID and state. The title still names
  // the page in the trail.
  hideHeader?: boolean;
  children: React.ReactNode;
};

// The newest release's tag, cached for ten minutes, or "unknown".
async function Release() {
  const latest = await latestTag();
  return <>{latest ?? "unknown"}</>;
}

const release = (
  <Suspense fallback={<span className="text-muted-foreground">…</span>}>
    <Release />
  </Suspense>
);

const policy = `Check-in: hourly · ${STALE_HOURS}h stale · ${BOX_KEPT_DAYS}d retention`;

// What every signed-in page shares: the control plane shell, the page's
// title, and "Reading the store…" until the store has answered. A page says
// its title; nothing here reads the address or the store, so the frame is
// built once and the page's content streams in its <Suspense>.
export function Frame({ title, description, breadcrumbs, headerMeta, activeNav, hideHeader = false, children }: FrameProps) {
  return (
    <ControlPlaneShell
      title={title}
      activeNav={activeNav}
      breadcrumbs={breadcrumbs}
      release={release}
      policy={policy}
    >
      <div className="flex min-w-0 flex-col gap-6">
        {!hideHeader && (
          <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="flex min-w-0 flex-col gap-1">
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
              {description && <p className="text-sm text-muted-foreground">{description}</p>}
            </div>
            {headerMeta && <div className="flex min-w-0 shrink-0 items-center gap-2 text-sm">{headerMeta}</div>}
          </div>
        )}
        <Suspense
          fallback={
            <Progress value={null}>
              <ProgressLabel>Reading the store…</ProgressLabel>
            </Progress>
          }
        >
          {children}
        </Suspense>
      </div>
    </ControlPlaneShell>
  );
}
