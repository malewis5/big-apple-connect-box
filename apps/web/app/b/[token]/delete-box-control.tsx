"use client";

import { useRef, useState } from "react";
import type { Content } from "../../content";
import { useBoxDeleted } from "./box-deleted-gate";

export default function DeleteBoxControl({
  token,
  labels,
}: {
  token: string;
  labels: Content["boxPage"]["privacy"];
}) {
  const { markDeleted } = useBoxDeleted();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openDialog = () => {
    setError(null);
    dialogRef.current?.showModal();
  };

  const closeDialog = () => {
    if (deleting) return;
    dialogRef.current?.close();
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/v1/boxes/${encodeURIComponent(token)}`, {
        method: "DELETE",
        cache: "no-store",
      });
      if (res.status === 204 || res.status === 404) {
        dialogRef.current?.close();
        markDeleted();
        return;
      }
      setError(labels.deleteError);
    } catch {
      setError(labels.deleteError);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className="inline-flex min-h-11 items-center rounded-full border border-red-200 bg-white px-4 py-1.5 text-sm font-medium text-red-700 transition hover:bg-red-50"
      >
        {labels.deleteButton}
      </button>

      <dialog
        ref={dialogRef}
        aria-labelledby="delete-box-title"
        aria-describedby="delete-box-prompt"
        onCancel={(e) => {
          if (deleting) e.preventDefault();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) closeDialog();
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-zinc-200 bg-white p-4 wrap-anywhere text-zinc-900 shadow-xl backdrop:bg-zinc-900/40 sm:p-6"
      >
        <h2
          id="delete-box-title"
          className="text-lg font-semibold tracking-tight"
        >
          {labels.confirmTitle}
        </h2>
        <p id="delete-box-prompt" className="mt-2 text-sm leading-relaxed text-zinc-600">
          {labels.confirmPrompt}
        </p>
        {error ? (
          <p role="alert" className="mt-3 text-sm font-medium text-red-700">
            {error}
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={deleting}
            onClick={closeDialog}
            className="inline-flex min-h-11 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50 disabled:opacity-50"
          >
            {labels.cancelButton}
          </button>
          <button
            type="button"
            disabled={deleting}
            onClick={() => void handleDelete()}
            className="inline-flex min-h-11 items-center rounded-full bg-red-600 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
          >
            {deleting ? labels.deleting : labels.confirmButton}
          </button>
        </div>
      </dialog>
    </>
  );
}
