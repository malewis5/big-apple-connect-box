"use client";

import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@ui-sdk/react/accordion";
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

const FAQ_LIST = "min-w-0 divide-y divide-ink/15 border-y border-ink/15";
const QUESTION = "flex w-full cursor-pointer items-center justify-between gap-5 py-6 text-left text-lg font-semibold leading-snug text-pretty hover:text-emerald-700 sm:gap-8 sm:py-7 sm:text-xl";

function PlusIcon({ open }: { open?: string }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="size-8 shrink-0 rounded-full bg-mint p-1.5 text-ink group-hover:bg-ink group-hover:text-white" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M3 10h14" />
      <path d="M10 3v14" className={open} />
    </svg>
  );
}

function FaqAnswer({ item }: { item: FaqItem }) {
  return (
    <p className="max-w-[58ch] pb-7 text-base sm:pb-8 sm:text-lg leading-relaxed text-pretty text-copy">
      {item.answer}
      {item.link && (
        <Link href={item.link.href} rel="noreferrer" className={`${TEXT_LINK} mt-2 flex min-h-11 items-center`}>
          {item.link.label}
        </Link>
      )}
    </p>
  );
}

export function HomeFaq({ items }: { items: FaqItem[] }) {
  const isHydrated = useHydrated();

  if (!isHydrated) {
    return (
      <div className={FAQ_LIST}>
        {items.map((item) => (
          <details key={item.key} className="group">
            <summary className={`${QUESTION} list-none [&::-webkit-details-marker]:hidden`}>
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
    <Accordion multiple aria-labelledby="faq-title" className={FAQ_LIST}>
      {items.map((item) => (
        <AccordionItem key={item.key} value={item.key}>
          <AccordionHeader>
            <AccordionTrigger className={`${QUESTION} group`}>
              {item.question}
              <PlusIcon open="group-aria-expanded:hidden" />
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
