"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { SUBPAGE_TITLE } from "../../ui";

interface DeletedContextValue {
  markDeleted: () => void;
}

const DeletedContext = createContext<DeletedContextValue | null>(null);

export function useBoxDeleted() {
  const ctx = useContext(DeletedContext);
  if (!ctx) {
    throw new Error("useBoxDeleted must be used inside BoxDeletedGate");
  }
  return ctx;
}

export default function BoxDeletedGate({
  deletedHeading,
  deletedBody,
  children,
}: {
  deletedHeading: string;
  deletedBody: string;
  children: ReactNode;
}) {
  const [deleted, setDeleted] = useState(false);
  const headingRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (deleted) {
      headingRef.current?.focus();
    }
  }, [deleted]);

  if (deleted) {
    return (
      <section
        ref={headingRef}
        role="status"
        tabIndex={-1}
        className="space-y-3 outline-none"
      >
        <h1 className={SUBPAGE_TITLE}>{deletedHeading}</h1>
        <p className="text-base text-copy">{deletedBody}</p>
      </section>
    );
  }

  return (
    <DeletedContext.Provider value={{ markDeleted: () => setDeleted(true) }}>
      {children}
    </DeletedContext.Provider>
  );
}
