"use client";

import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@ui-sdk/react/accordion";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import { useSyncExternalStore } from "react";
import { Link } from "../link";
import { TEXT_LINK } from "../ui";

type FaqItem = {
  key: string;
  question: string;
  answer: string;
  link?: { href: string; label: string };
};

// Native details render in the server HTML, then give way to the SDK after
// hydration, like signup's role select. Only one renders, so no text doubles.
const subscribe = () => () => {};
const hydrated = () => true;
const prerender = () => false;

function useHydrated() {
  return useSyncExternalStore(subscribe, hydrated, prerender);
}

const TRIGGER =
  "cursor-pointer list-none text-emerald-800 underline decoration-emerald-700/50 underline-offset-4 hover:text-ink hover:decoration-current";

function PlusIcon({ open }: { open?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M3 10h14" />
      <path d="M10 3v14" className={open} />
    </svg>
  );
}

function FaqAnswer({ item }: { item: FaqItem }) {
  return (
    <p className="max-w-[58ch] pb-6 text-lg leading-relaxed text-pretty text-copy">
      {item.answer}
      {item.link && (
        <Link href={item.link.href} rel="noreferrer" className={`${TEXT_LINK} mt-2 flex min-h-11 items-center`}>
          {item.link.label}
        </Link>
      )}
    </p>
  );
}

function ChicagoBody({ body, label, href }: { body: string; label: string; href: string }) {
  return (
    <>
      <p className="leading-relaxed text-copy">{body}</p>
      <Link href={href} className={`${TEXT_LINK} inline-flex min-h-11 items-center`}>
        {label}
      </Link>
    </>
  );
}

export function HomeFaq({ items }: { items: FaqItem[] }) {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <div className="divide-y divide-ink/15">
        {items.map((item) => (
          <details key={item.key} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-5 py-5 text-lg font-semibold text-pretty hover:text-emerald-700 sm:py-6 [&::-webkit-details-marker]:hidden">
              <h3>{item.question}</h3>
              <PlusIcon open="group-open:hidden" />
            </summary>
            <FaqAnswer item={item} />
          </details>
        ))}
      </div>
    );
  }

  return (
    <Accordion multiple aria-labelledby="faq-title" className="divide-y divide-ink/15">
      {items.map((item) => (
        <AccordionItem key={item.key} value={item.key}>
          <AccordionHeader>
            <AccordionTrigger className="flex w-full cursor-pointer list-none items-center justify-between gap-5 py-5 text-left text-lg font-semibold text-pretty hover:text-emerald-700 [&[data-open]_svg>path:last-child]:hidden sm:py-6">
              {item.question}
              <PlusIcon />
            </AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel hiddenUntilFound>
            <FaqAnswer item={item} />
          </AccordionPanel>
        </AccordionItem>
      ))}
    </Accordion>
  );
}

export function ChicagoDetails({ title, body, label, href }: { title: string; body: string; label: string; href: string }) {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <details className="mt-3 group">
        <summary className={`${TRIGGER} flex items-center justify-between gap-5 py-2.5 [&::-webkit-details-marker]:hidden`}>
          <h3 className="font-semibold">{title}</h3>
          <svg viewBox="0 0 20 20" aria-hidden="true" className="size-5 shrink-0 transition-transform group-open:rotate-45" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M10 4v12" />
            <path d="M4 10h12" />
          </svg>
        </summary>
        <div className="space-y-2">
          <ChicagoBody body={body} label={label} href={href} />
        </div>
      </details>
    );
  }

  return (
    <Collapsible className="mt-3">
      <h3>
        <CollapsibleTrigger className={`${TRIGGER} flex min-h-11 items-center justify-between gap-5 py-2.5 text-left font-semibold [&[data-open]_svg]:rotate-45`}>
          {title}
          <svg viewBox="0 0 20 20" aria-hidden="true" className="size-5 shrink-0 transition-transform" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M10 4v12" />
            <path d="M4 10h12" />
          </svg>
        </CollapsibleTrigger>
      </h3>
      <CollapsiblePanel hiddenUntilFound className="space-y-2">
        <ChicagoBody body={body} label={label} href={href} />
      </CollapsiblePanel>
    </Collapsible>
  );
}
