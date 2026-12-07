import {
  NavigationMenu,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
} from "@ui-sdk/react/navigation-menu";
import Link from "next/link";

const PAGES = { "/": "Fleet" };

// What every page shares: the app's name, the way between its pages, and the
// page's title. A page says which one it is; nothing here reads the address.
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
        {children}
      </main>
    </>
  );
}
