import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

// Joins class names, and lets a later Tailwind class win over an earlier one
// of the same kind, so a caller's className overrides a component's own.
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// A UI SDK part's props with `className` narrowed to a string, so a wrapper
// can merge its own classes with the caller's through cn().
export type WithClassName<P> = Omit<P, "className"> & { className?: string };
