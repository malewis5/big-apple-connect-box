import {
  NavigationMenu,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
} from "@ui-sdk/react/navigation-menu";
import { Progress, ProgressLabel } from "@ui-sdk/react/progress";
import Link from "next/link";
import { Suspense } from "react";
import { SignOut } from "./sign-out";

const PAGES = { "/": "Fleet", "/status": "Status" };

// What every page shares: the app's name, the way between its pages, the
// page's title, and the words "Reading the store…" until the store has
// answered. Those words are a progress label with no bar under it. A page
// says its title, and the page of that name is marked as the current one;
// nothing here reads the address.
export function Frame({ title, children }: { title: string; children: React.ReactNode }) {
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
                  <NavigationMenuLink current={name === title} render={<Link href={href} />}>
                    {name}
                  </NavigationMenuLink>
                </NavigationMenuItem>
              ))}
            </NavigationMenuList>
          </NavigationMenu>
          {/* Ends the session. Every page here is for an operator who is signed in. */}
          <SignOut />
        </div>
      </header>
      <main id="main">
        <h1 className="vbg-title">{title}</h1>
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
