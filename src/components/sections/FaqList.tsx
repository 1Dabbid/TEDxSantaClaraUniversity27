import type { ReactNode } from 'react';
import Link from 'next/link';
import type { FaqItem } from '@/lib/content';
import { faqSegments } from '@/lib/faq-text';

/**
 * The FAQ clauses: native <details>/<summary>, so they work without JavaScript,
 * are keyboard operable (Enter/Space) and are announced as expandable. Shared by
 * the home FAQ section and /faq.
 *
 * `ids` (on /faq only): each question gets its own address (`/faq#<id>`, ids from
 * lib/faq-ids.ts) and a "Link to this question" anchor under its answer. The home
 * section leaves them out, so the page never has two elements with one id. The
 * linked question is marked with `data-linked` (FaqHashOpen), not `:target`, which
 * the motion engine's pushState navigation never updates.
 */
const answer = (text: string) => (
  <p className="min-w-0 max-w-2xl leading-relaxed whitespace-pre-line text-mute [overflow-wrap:anywhere] sm:text-lg">{linkify(text)}</p>
);

const LINK_CLASS = 'text-white underline decoration-white/40 underline-offset-[0.2em] hover:decoration-white focus-visible:decoration-white';

/**
 * Answers are plain text, never HTML. Three things in one become links
 * (lib/faq-text.ts faqSegments decides, and is the only place that does): a full
 * https:// address (new tab, announced, shown without the https:// prefix), an
 * email address (mailto:), and [words](/page) or [words](https://…), where the
 * words are the link. A page of this site opens in the same tab.
 */
export function linkify(text: string): ReactNode {
  const segments = faqSegments(text);
  if (segments.every((seg) => seg.kind === 'text')) return text;
  return segments.map((seg, i) => {
    if (seg.kind === 'text') return seg.text;
    if (seg.kind === 'page') {
      return (
        <Link key={i} href={seg.href} data-faq-page-link className={LINK_CLASS}>
          {seg.label}
        </Link>
      );
    }
    if (seg.kind === 'email') {
      return (
        <a key={i} href={seg.href} data-faq-email className={LINK_CLASS}>
          {seg.label}
        </a>
      );
    }
    return (
      <a key={i} href={seg.href} target="_blank" rel="noopener noreferrer" data-faq-link className={LINK_CLASS}>
        {seg.label}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  });
}

export function FaqList({ items, ids, className = '' }: { items: FaqItem[]; ids?: string[]; className?: string }) {
  return (
    <ol data-reveal="stagger" className={`min-w-0 border-t border-white/15 ${className}`}>
      {items.map((item, i) => {
        const id = ids?.[i];
        return (
          <li key={i} id={id} className="min-w-0 border-b border-white/15 data-linked:border-b-accent">
            <details className="faq-clause group">
              <summary
                className="group/q grid min-h-11 cursor-pointer list-none grid-cols-[2.5rem_minmax(0,1fr)_2rem] max-[379.98px]:grid-cols-[2rem_minmax(0,1fr)_1.5rem] items-baseline gap-2 py-6 text-lg font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-[-2px] sm:grid-cols-[4rem_minmax(0,1fr)_2.5rem] sm:text-2xl sm:tracking-tight [&::-webkit-details-marker]:hidden"
              >
                <span
                  aria-hidden="true"
                  className="fine-print text-mute tabular-nums transition-colors duration-300 group-hover/q:text-white group-open:text-white"
                >
                  {String(i + 1).padStart(2, '0')}
                </span>
                {/* overflow-wrap: the long event name must not push the page sideways at 320px. */}
                <span className="min-w-0 text-balance [overflow-wrap:anywhere] transition-transform duration-500 ease-[var(--ease-cinema)] pointer-fine:group-hover/q:translate-x-1">
                  {item.question}
                </span>
                {/* Plus that turns into a minus: shape change, not colour. */}
                <span
                  aria-hidden="true"
                  className="relative ml-auto block size-4 self-center text-mute transition-colors duration-300 group-hover/q:text-white group-open:text-white"
                >
                  <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-current" />
                  <span className="faq-icon-v absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-current" />
                </span>
              </summary>
              <div className="faq-answer grid grid-cols-[2.5rem_minmax(0,1fr)_2rem] max-[379.98px]:grid-cols-[2rem_minmax(0,1fr)_1.5rem] gap-2 pb-8 sm:grid-cols-[4rem_minmax(0,1fr)_2.5rem]">
                <span aria-hidden="true" />
                {id ? (
                  <div className="min-w-0">
                    {answer(item.answer)}
                    <a
                      href={`#${id}`}
                      data-faq-permalink
                      className="fine-print link-draw tap mt-4 inline-flex min-h-11 items-center text-mute hover:text-white focus-visible:text-white pointer-fine:min-h-0 pointer-fine:py-1"
                    >
                      Link to this question<span className="sr-only tracking-normal normal-case">: {item.question}</span>
                    </a>
                  </div>
                ) : (
                  answer(item.answer)
                )}
              </div>
            </details>
          </li>
        );
      })}
    </ol>
  );
}
