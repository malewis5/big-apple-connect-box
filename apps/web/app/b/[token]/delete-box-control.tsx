"use client";

import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui-sdk/react/alert-dialog";
import { useState } from "react";
import type { Content } from "../../content";
import {
  BUTTON_DANGER_OUTLINE,
  BUTTON_DANGER_SOLID,
  BUTTON_SECONDARY,
} from "../../ui";
import { useBoxDeleted } from "./box-deleted-gate";

export default function DeleteBoxControl({
  token,
  labels,
}: {
  token: string;
  labels: Content["boxPage"]["privacy"];
}) {
  const { markDeleted } = useBoxDeleted();
  const [error, setError] = useState<string | null>(null);

  const handleDelete = async () => {
    setError(null);
    try {
      const res = await fetch(`/api/v1/boxes/${encodeURIComponent(token)}`, {
        method: "DELETE",
        cache: "no-store",
      });
      if (res.status === 204 || res.status === 404) {
        markDeleted();
        return;
      }
    } catch {
      // Fall through to the shared failure path below.
    }
    setError(labels.deleteError);
    throw new Error("delete failed");
  };

  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (open) setError(null);
      }}
      pendingAnnouncement={labels.deleting}
    >
      <AlertDialogTrigger className={BUTTON_DANGER_OUTLINE}>
        {labels.deleteButton}
      </AlertDialogTrigger>
      <AlertDialogBackdrop className="fixed inset-0 z-50 bg-ink/40" />
      <AlertDialogContent className="fixed top-1/2 left-1/2 z-50 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-3xl bg-white p-6 wrap-anywhere text-ink shadow-card ring-1 ring-ink/10 sm:p-7">
        <AlertDialogTitle className="text-lg font-semibold tracking-tight">
          {labels.confirmTitle}
        </AlertDialogTitle>
        <AlertDialogDescription className="mt-2 text-sm leading-relaxed text-copy">
          {labels.confirmPrompt}
        </AlertDialogDescription>
        {error ? (
          <p role="alert" className="mt-3 text-sm font-medium text-red-800">
            {error}
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
          <AlertDialogClose className={BUTTON_SECONDARY}>
            {labels.cancelButton}
          </AlertDialogClose>
          <AlertDialogClose
            value="confirm"
            data-agent-confirm={labels.confirmPrompt}
            action={handleDelete}
            className={BUTTON_DANGER_SOLID}
          >
            {labels.confirmButton}
          </AlertDialogClose>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
