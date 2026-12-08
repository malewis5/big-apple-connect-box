"use client";

import { createAlertDialogController } from "@ui-sdk/react/alert-dialog";
import { createContext, useActionState, useContext, useState } from "react";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Action = (form: FormData) => Promise<void>;
type DismissController = ReturnType<typeof createAlertDialogController<string>>;

// A one-button form for one box: the box's hash goes in a hidden field for
// the server action. While the action runs the button says so and can't be
// pressed again (React 19's useActionState gives the pending state).
function ActionForm({
  action,
  boxKey,
  idle,
  busy,
  variant,
  className,
  onDone,
}: {
  action: Action;
  boxKey: string;
  idle: string;
  busy: string;
  variant: "default" | "destructive";
  className?: string;
  // Runs once the action has finished, like closing the dialog it is in.
  onDone?: () => void;
}) {
  const [, run, pending] = useActionState(async (_: null, form: FormData) => {
    await action(form);
    onDone?.();
    return null;
  }, null);
  return (
    <form action={run} className={className}>
      <input type="hidden" name="key" value={boxKey} />
      <Button type="submit" variant={variant} size="sm" disabled={pending} aria-busy={pending || undefined} className="w-full sm:w-auto">
        {pending ? busy : idle}
      </Button>
    </form>
  );
}

const DismissContext = createContext<DismissController | null>(null);

// One "Dismiss?" question for the whole pending list, drawn beside the list
// rather than inside a table cell: UI SDK renders a dialog where it stands,
// so one in a cell would take the cell's alignment and its scroll area's
// clipping. Each row's Dismiss button opens it with that row's box key.
// The server action comes in as a prop: it is defined in
// app/pending-actions.ts, which a client module can't import.
export function PendingDismissDialog({ dismiss, children }: { dismiss: Action; children: React.ReactNode }) {
  const [controller] = useState(() => createAlertDialogController<string>());
  return (
    <DismissContext value={controller}>
      {children}
      <AlertDialog controller={controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          {(state) => {
            const boxKey = typeof state.payload === "string" ? state.payload : "";
            return (
              <>
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    Dismiss pending box <span className="font-mono">{boxKey.slice(0, 8)}</span>?
                  </AlertDialogTitle>
                  <AlertDialogDescription>
                    It leaves Pending admissions and stays out of the fleet. If it checks in again, it comes back here
                    for approval.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogClose className={buttonVariants({ variant: "outline", size: "sm" })}>Cancel</AlertDialogClose>
                  <ActionForm
                    action={dismiss}
                    boxKey={boxKey}
                    idle="Dismiss"
                    busy="Dismissing…"
                    variant="destructive"
                    onDone={() => controller.close()}
                  />
                </AlertDialogFooter>
              </>
            );
          }}
        </AlertDialogContent>
      </AlertDialog>
    </DismissContext>
  );
}

// The two things an operator can do with a pending box. Approve goes at
// once. Dismiss asks first (PendingDismissDialog, which must be around it),
// since the box then has to check in again to be seen.
export function PendingActionsCell({ boxKey, approve, className }: { boxKey: string; approve: Action; className?: string }) {
  const controller = useContext(DismissContext);
  if (!controller) throw new Error("PendingActionsCell needs a PendingDismissDialog around it");
  return (
    <div className={cn("flex gap-2", className)}>
      <ActionForm action={approve} boxKey={boxKey} idle="Approve" busy="Approving…" variant="default" className="flex-1 sm:flex-none" />
      <AlertDialogTrigger
        controller={controller}
        payload={boxKey}
        className={buttonVariants({ variant: "outline", size: "sm", className: "flex-1 sm:flex-none" })}
      >
        Dismiss
      </AlertDialogTrigger>
    </div>
  );
}
