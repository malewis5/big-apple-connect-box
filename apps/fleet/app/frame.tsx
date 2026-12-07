import {
  NavigationMenu,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
} from "@ui-sdk/react/navigation-menu";
import { Progress, ProgressLabel } from "@ui-sdk/react/progress";
import Link from "next/link";
import { Suspense } from "react";

const PAGES = { "/": "Fleet", "/status": "Status" };

// What every page shares: the app's name, the way between its pages, the
// page's title, and a bar that moves until the store has answered. A page
// says which one it is; nothing here reads the address.
export function Frame({ current, children }: { current: keyof typeof PAGES; children: React.ReactNode }) {
  return (
    <>
      <a className="vbg-skip-link" href="#main">
        Skip to content
      </a>
      <header className="vbg-header">
        <div className="vbg-cluster">
          <span className="vbg-label">Big Apple Connect Box</span>
          <NavigationMenu aria-label="Pages">
            <NavigationMenuList>
              {Object.entries(PAGES).map(([href, name]) => (
                <NavigationMenuItem key={href}>
                  <NavigationMenuLink current={href === current} render={<Link href={href} />}>
                    {name}
                  </NavigationMenuLink>
                </NavigationMenuItem>
              ))}
            </NavigationMenuList>
          </NavigationMenu>
        </div>
      </header>
      <main id="main">
        <h1 className="vbg-title">{PAGES[current]}</h1>
        <Suspense
          fallback={
            <Progress value={null}>
              <ProgressLabel>Reading the store…</ProgressLabel>
            </Progress>
          }
        >
          {children}
        </Suspense>
      </main>
    </>
  );
}
