"use client";

import { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";

export interface FaqItem {
  id?: string;
  q: string;
  a: string;
}

/**
 * The accordion, taking its questions as a prop.
 *
 * It used to read the global `faq` array directly, which made it the one FAQ
 * the site could have. Feature and comparison pages each need their own —
 * and each of those lists is also what feeds `faqSchema`, so a page's visible
 * answers and its structured data come from one array by construction.
 */
export function FaqAccordion({
  items,
  className,
}: {
  items: ReadonlyArray<FaqItem>;
  className?: string;
}) {
  const [open, setOpen] = useState<number | null>(0);

  useEffect(() => {
    const openLinkedAnswer = () => {
      const index = items.findIndex(
        (item) => item.id && window.location.hash === `#${item.id}`
      );
      if (index !== -1) setOpen(index);
    };
    openLinkedAnswer();
    window.addEventListener("hashchange", openLinkedAnswer);
    return () => window.removeEventListener("hashchange", openLinkedAnswer);
  }, [items]);

  return (
    <div
      className={cn(
        "divide-y divide-line overflow-hidden rounded-2xl border border-line bg-white shadow-soft",
        className
      )}
    >
      {items.map((item, i) => {
        const isOpen = open === i;
        return (
          <div key={item.q} id={item.id} className={item.id ? "scroll-mt-24" : undefined}>
            <button
              onClick={() => setOpen(isOpen ? null : i)}
              className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
              aria-expanded={isOpen}
            >
              <span className="text-sm font-medium text-ink">{item.q}</span>
              <Plus
                className={cn(
                  "h-4 w-4 shrink-0 text-clay-600 transition-transform duration-300",
                  isOpen && "rotate-45"
                )}
              />
            </button>
            <div
              className={cn(
                "grid transition-all duration-300 ease-out",
                isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
              )}
            >
              <div className="overflow-hidden">
                <p className="px-5 pb-5 text-sm leading-relaxed text-ink-500">
                  {item.a}
                </p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
