import { Suspense } from "react";
import { type Breadcrumb, ControlPlaneShell, type NavKey } from "@/components/control-plane-shell";
import { Progress, ProgressLabel } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMenu } from "@/components/user-menu";
import { requireOperator } from "../lib/session.ts";

export type { Breadcrumb, NavKey };

export type FrameProps = {
  // The page's name: the h1, and the last step of the trail by default.
  title: string;
  // A line under the title.
  description?: React.ReactNode;
  // The trail after "Control Plane". By default the page's sidebar entry,
  // then the title when it differs (Fleet, Status, Diagnostics, Fleet / Box).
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
  // What shows while the page's content streams in, in the one <Suspense>
  // the frame puts around it. By default "Reading the store…".
  fallback?: React.ReactNode;
  // The page draws its own <Suspense> boundaries, each with a shape-matched
  // skeleton, so the frame puts none around its content: static chrome the
  // page renders (card titles, labels, column headers) ships in the
  // prerendered shell, and each dynamic island streams on its own. Passing
  // fallback={null} means the same. The page must then wrap every store,
  // session or request read in its own <Suspense>, or the build fails.
  manageSuspense?: boolean;
  children: React.ReactNode;
};

// Matches UserMenu's exact h-12 trigger geometry so nothing shifts in the
// sidebar when the signed-in operator streams in (0.000 CLS).
function UserMenuSkeleton() {
  return (
    <div className="flex h-12 w-full items-center gap-2.5 rounded-md px-2" aria-hidden="true">
      <Skeleton className="size-8 shrink-0 rounded-md" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-2.5 w-32" />
      </div>
    </div>
  );
}

// Reads the signed-in operator through React's per-render cache so it shares
// the session lookup with the page while keeping the outer shell static.
async function OperatorMenu() {
  const operator = await requireOperator();
  return <UserMenu name={operator.name} email={operator.email} />;
}

const user = (
  <Suspense fallback={<UserMenuSkeleton />}>
    <OperatorMenu />
  </Suspense>
);

const reading = (
  <Progress value={null}>
    <ProgressLabel>Reading the store…</ProgressLabel>
  </Progress>
);

// What every signed-in page shares: the control plane shell and the page's
// title. Nothing here blocks the static shell: the operator menu streams
// inside its own Suspense boundary, and page content streams in its own.
export function Frame({
  title,
  description,
  breadcrumbs,
  headerMeta,
  activeNav,
  hideHeader = false,
  fallback,
  manageSuspense = false,
  children,
}: FrameProps) {
  const pageOwnsSuspense = manageSuspense || fallback === null;
  return (
    <ControlPlaneShell
      title={title}
      activeNav={activeNav}
      breadcrumbs={breadcrumbs}
      user={user}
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
        {pageOwnsSuspense ? children : <Suspense fallback={fallback ?? reading}>{children}</Suspense>}
      </div>
    </ControlPlaneShell>
  );
}
