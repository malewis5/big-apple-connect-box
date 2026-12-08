"use client";

import { Activity, Boxes, Menu, X } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { SignOut } from "@/app/sign-out";
import { buttonVariants } from "@/components/ui/button";
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import {
  NavigationMenu,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
} from "@/components/ui/navigation-menu";
import { cn } from "@/lib/utils";

// The pages the sidebar links to. Nothing else exists, so nothing else is listed.
export const NAV_ITEMS = [
  { key: "fleet", href: "/", label: "Fleet", icon: Boxes },
  { key: "status", href: "/status", label: "Status", icon: Activity },
] as const;

export type NavKey = (typeof NAV_ITEMS)[number]["key"];

// One step of the trail in the top bar. The last step is the current page.
// `mono` sets it in Geist Mono, for a box's hash.
export type Breadcrumb = { label: React.ReactNode; href?: string; mono?: boolean };

export type ControlPlaneShellProps = {
  // The page's name. With no activeNav or breadcrumbs, it picks both.
  title?: string;
  // Which sidebar link is the current page; null for none. By default the
  // one named like the title, else Fleet (a box belongs to the fleet).
  activeNav?: NavKey | null;
  // The trail after "Control Plane", such as [{ label: "Fleet", href: "/" }, { label: "1a2b3c4d", mono: true }].
  // By default the current page's sidebar entry, then the title when it differs.
  breadcrumbs?: Breadcrumb[];
  // The target release, already wrapped in <Suspense> by the server (app/frame.tsx).
  release?: React.ReactNode;
  // The operating facts under the release, like "Check-in: hourly · 26h stale · 90d retention".
  policy?: React.ReactNode;
  children: React.ReactNode;
};

// A monochrome geometric mark: a square with a triangle cut into it.
function WorkspaceMark() {
  return (
    <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary">
      <svg viewBox="0 0 12 12" className="size-3 text-primary-foreground">
        <path d="M6 1.5 11 10.5H1Z" fill="currentColor" />
      </svg>
    </span>
  );
}

function WorkspaceIdentity({ title }: { title?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <WorkspaceMark />
      <div className="min-w-0 leading-tight">
        {title ?? <p className="truncate text-sm font-semibold text-foreground">Big Apple Connect</p>}
        <p className="truncate text-xs text-muted-foreground">Control Plane</p>
      </div>
    </div>
  );
}

function SidebarNav({ activeNav, onNavigate }: { activeNav?: NavKey | null; onNavigate?: () => void }) {
  return (
    <NavigationMenu aria-label="Pages" orientation="vertical">
      <NavigationMenuList>
        {NAV_ITEMS.map(({ key, href, label, icon: Icon }) => (
          <NavigationMenuItem key={key}>
            <NavigationMenuLink current={key === activeNav} render={<Link href={href} />} onClick={onNavigate}>
              <Icon aria-hidden="true" strokeWidth={1.75} />
              <span className="truncate">{label}</span>
            </NavigationMenuLink>
          </NavigationMenuItem>
        ))}
      </NavigationMenuList>
    </NavigationMenu>
  );
}

function SidebarFooter({ release, policy }: Pick<ControlPlaneShellProps, "release" | "policy">) {
  return (
    <div className="flex flex-col gap-3 border-t border-sidebar-border p-3">
      <dl className="flex flex-col gap-1.5 px-2 text-xs">
        <div className="flex items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">Target release</dt>
          <dd className="min-w-0 truncate font-mono text-foreground">{release}</dd>
        </div>
        {policy && <dd className="text-muted-foreground tabular-nums">{policy}</dd>}
      </dl>
      <SignOut className="w-full justify-start" />
    </div>
  );
}

function Breadcrumbs({ items }: { items: Breadcrumb[] }) {
  const trail: Breadcrumb[] = [{ label: "Control Plane" }, ...items];
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex min-w-0 items-center gap-1.5 text-sm">
        {trail.map((item, place) => {
          const last = place === trail.length - 1;
          return (
            <li
              key={place}
              className={cn(
                "flex min-w-0 items-center gap-1.5",
                // On a phone only the last two steps show.
                place < trail.length - 2 && "hidden sm:flex",
              )}
            >
              {place > 0 && (
                <span aria-hidden="true" className={cn("text-border-strong", place === trail.length - 2 && "hidden sm:inline")}>
                  /
                </span>
              )}
              {item.href && !last ? (
                <Link
                  href={item.href}
                  className={cn("truncate text-muted-foreground transition-colors hover:text-foreground", item.mono && "font-mono")}
                >
                  {item.label}
                </Link>
              ) : (
                <span
                  aria-current={last ? "page" : undefined}
                  className={cn(
                    "truncate",
                    last ? "font-medium text-foreground" : "text-muted-foreground",
                    item.mono && "font-mono",
                  )}
                >
                  {item.label}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// The frame of every signed-in page: a 240px sidebar on a desktop (a drawer
// on a phone) with the workspace, its pages, the target release and sign
// out; a calm 56px top bar with only the drawer trigger and the trail; and
// the workspace, at most 1400px wide. The target release is shown once, in
// the sidebar's footer. It reads nothing itself: the server passes the
// release in, so the shell stays static for cacheComponents.
export function ControlPlaneShell({ title, activeNav, breadcrumbs, release, policy, children }: ControlPlaneShellProps) {
  const [open, setOpen] = useState(false);
  const nav = activeNav === undefined ? (NAV_ITEMS.find((item) => item.label === title)?.key ?? "fleet") : activeNav;
  const page = NAV_ITEMS.find((item) => item.key === nav);
  const trail: Breadcrumb[] =
    breadcrumbs ??
    (page && title && page.label !== title
      ? [{ label: page.label, href: page.href }, { label: title }]
      : [{ label: title ?? page?.label ?? "" }]);
  return (
    <div className="min-h-dvh bg-background">
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>

      <aside
        aria-label="Sidebar"
        className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-sidebar-border bg-sidebar lg:flex"
      >
        <div className="flex h-14 shrink-0 items-center border-b border-sidebar-border px-4">
          <WorkspaceIdentity />
        </div>
        <div className="flex-1 overflow-y-auto p-3">
          <SidebarNav activeNav={nav} />
        </div>
        <SidebarFooter release={release} policy={policy} />
      </aside>

      <div className="flex min-h-dvh min-w-0 flex-col lg:pl-60">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-3 border-b border-border bg-background px-4 sm:px-6 lg:px-8">
          <Drawer side="left" open={open} onOpenChange={setOpen}>
            <DrawerTrigger
              aria-label="Open navigation"
              className={buttonVariants({ variant: "ghost", size: "icon", className: "-ml-2 size-8 lg:hidden" })}
            >
              <Menu aria-hidden="true" strokeWidth={1.75} />
            </DrawerTrigger>
            <DrawerBackdrop />
            <DrawerContent className="bg-sidebar">
              <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-sidebar-border px-4">
                <WorkspaceIdentity
                  title={<DrawerTitle className="truncate text-sm font-semibold">Big Apple Connect</DrawerTitle>}
                />
                <DrawerClose
                  aria-label="Close navigation"
                  className={buttonVariants({ variant: "ghost", size: "icon", className: "-mr-2 size-8" })}
                >
                  <X aria-hidden="true" strokeWidth={1.75} />
                </DrawerClose>
              </div>
              <div className="flex-1 overflow-y-auto p-3">
                <SidebarNav activeNav={nav} onNavigate={() => setOpen(false)} />
              </div>
              <SidebarFooter release={release} policy={policy} />
            </DrawerContent>
          </Drawer>

          <Breadcrumbs items={trail} />

        </header>

        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[1400px] min-w-0 flex-1 px-4 py-6 outline-none sm:px-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
