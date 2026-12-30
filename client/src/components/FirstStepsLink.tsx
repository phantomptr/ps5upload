import { BookOpen } from "lucide-react";
import { Link } from "react-router";

import { useTr } from "../state/lang";

/** The FAQ's walkthrough for someone new (#1238): faqDoc.test.ts checks that the answer is there. */
export const FIRST_STEPS_FAQ_ITEM = "quick-start-for-new-users--my-first-steps-in-ps5upload-after-the-jailbreak";

/** Shown while no PS5 is in the app: from the network to the first game and save backups. */
export function FirstStepsLink({ className = "" }: { className?: string }) {
  const tr = useTr();
  return (
    <Link
      to={`/faq?item=${encodeURIComponent(FIRST_STEPS_FAQ_ITEM)}`}
      className={`inline-flex min-h-11 items-center gap-2 text-sm font-medium text-[var(--color-accent)] hover:underline ${className}`}
      data-testid="first-steps-link"
    >
      <BookOpen size={16} aria-hidden className="shrink-0" />
      {tr("cs_first_steps_link", undefined, "New here? Read the first steps")}
    </Link>
  );
}
