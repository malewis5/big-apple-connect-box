"use client";

import { ChevronsUpDown, LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "@/components/ui/menu";
import { authClient } from "@/lib/auth-client";

function displayName(name: string | null | undefined, email: string) {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  return email.split("@")[0] || email;
}

function initialsOf(name: string, email: string) {
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  const source = parts[0] || email;
  return source.slice(0, 2).toUpperCase();
}

// Sidebar footer user menu (NavUser pattern): monochrome initial avatar,
// operator name + muted email, opening a clean UI SDK popover with Sign out.
// Fixed h-12 trigger matches UserMenuSkeleton to the pixel (0.000 CLS).
export function UserMenu({ name, email }: { name?: string | null; email: string }) {
  const router = useRouter();
  const label = displayName(name, email);
  const initials = initialsOf(label, email);

  async function handleAction(value: string) {
    if (value !== "sign-out") return;
    await authClient.signOut({
      fetchOptions: {
        onSuccess: () => {
          router.push("/sign-in");
          router.refresh();
        },
      },
    });
  }

  return (
    <Menu presentation="popover" onAction={handleAction}>
      <MenuTrigger
        aria-label={`Account menu for ${label}`}
        className="flex h-12 w-full cursor-pointer items-center gap-2.5 rounded-md px-2 text-left transition-colors hover:bg-accent data-open:bg-accent"
      >
        <span
          aria-hidden="true"
          className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-xs font-medium text-foreground"
        >
          {initials}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13px] font-medium text-foreground">{label}</span>
          <span className="block truncate text-xs text-muted-foreground">{email}</span>
        </span>
        <ChevronsUpDown aria-hidden="true" strokeWidth={1.75} className="size-3.5 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuContent side="top" align="start" sideOffset={6} className="w-(--anchor-width)">
        <MenuGroup>
          <MenuGroupLabel className="flex flex-col gap-0.5 py-2">
            <span className="truncate text-[13px] font-medium text-foreground">{label}</span>
            <span className="truncate text-xs font-normal text-muted-foreground">{email}</span>
          </MenuGroupLabel>
        </MenuGroup>
        <MenuSeparator />
        <MenuItem value="sign-out">
          <MenuItemIcon>
            <LogOut aria-hidden="true" strokeWidth={1.75} />
          </MenuItemIcon>
          Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
