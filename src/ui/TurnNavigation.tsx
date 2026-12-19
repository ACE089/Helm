import { memo, useLayoutEffect, useRef, useState, type RefObject } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { readingTurn, type NavigationTurn } from "../chat/turn-navigation";
import { msg, useUiLanguage } from "../locale";

const widths = [26, 20, 14, 10];

const AnswerPreview = memo(function AnswerPreview({ text }: { text: string }) {
  return (
    <div className="mt-1 line-clamp-3 max-h-[60px] text-ink/85 [&_table]:w-full [&_table]:table-fixed [&_th]:text-left [&_td]:truncate [&_th]:truncate">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        allowedElements={["p", "table", "thead", "tbody", "tr", "td", "th", "br", "li"]}
        unwrapDisallowed
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export function TurnNavigation({
  turns, scrollRef, onJump,
}: {
  turns: NavigationTurn[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onJump: (target: HTMLElement) => void;
}) {
  useUiLanguage();
  const railRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(turns.length - 1);
  const [preview, setPreview] = useState<{ index: number; y: number } | null>(null);
  const selectedTop = useRef<number | null>(null);
  const count = turns.length;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const questions = el.getElementsByClassName("chat-question");
    selectedTop.current = null;
    const update = () => {
      if (!el.clientHeight || questions.length !== count) return;
      // Short turns can share the same clamped destination at the end of the chat.
      if (selectedTop.current === el.scrollTop) return;
      selectedTop.current = null;
      if (el.scrollHeight - el.clientHeight - el.scrollTop <= 1) {
        setActive(count - 1);
        return;
      }
      const line = el.getBoundingClientRect().top + Math.min(140, el.clientHeight * 0.25);
      setActive(readingTurn(count, (i) => questions[i].getBoundingClientRect().top, line));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [scrollRef, count]);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const marker = rail?.children[active] as HTMLElement | undefined;
    if (!rail || !marker || preview) return;
    const y = marker.offsetTop - rail.scrollTop;
    if (y < 0 || y + marker.offsetHeight > rail.clientHeight) {
      rail.scrollTop = marker.offsetTop - rail.clientHeight / 2;
    }
  }, [active, preview, count]);

  function show(index: number, marker: HTMLElement) {
    const rail = railRef.current!;
    const y = rail.offsetTop + marker.offsetTop - rail.scrollTop + marker.offsetHeight / 2;
    setPreview({ index, y });
  }

  function jump(index: number) {
    const el = scrollRef.current;
    const target = el?.querySelector<HTMLElement>(`[data-chat-turn-index="${index}"]`);
    if (!el || !target) return;
    onJump(target);
    selectedTop.current = el.scrollTop;
    setActive(index);
  }

  const turn = preview && turns[preview.index];
  return (
    <nav
      aria-label={msg("会话问题导航")}
      className="pointer-events-none absolute inset-y-2 left-[clamp(4px,calc(50%-390px),16px)] right-2 z-10 flex items-center"
      onMouseLeave={() => setPreview(null)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPreview(null);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") setPreview(null);
      }}
    >
      <div
        ref={railRef}
        className={`pointer-events-auto relative max-h-full overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${
          preview ? "w-10" : "w-5"
        }`}
      >
        {turns.map(({ id, question }, index) => {
          const distance = preview ? Math.abs(preview.index - index) : Infinity;
          return (
            <button
              key={id}
              type="button"
              tabIndex={active === index ? 0 : -1}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                const next = event.key === "ArrowDown" ? index + 1 : index - 1;
                const marker = railRef.current?.children[next] as HTMLElement | undefined;
                marker?.focus();
              }}
              aria-current={active === index ? "location" : undefined}
              aria-label={msg("第 {turn} 轮 · {question}", { turn: index + 1, question: question.slice(0, 100) })}
              className="flex h-[10px] w-full items-center pl-[6px] focus-visible:outline-none"
              onMouseEnter={(event) => show(index, event.currentTarget)}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible")) show(index, event.currentTarget);
              }}
              onClick={() => jump(index)}
            >
              <span
                className={`h-[2px] shrink-0 transition-[width,background-color] duration-150 ease-out motion-reduce:transition-none ${
                  distance === 0 ? "bg-ink" : active === index ? "bg-ink/65" : "bg-ink/20"
                }`}
                style={{ width: widths[distance] ?? 6 }}
              />
            </button>
          );
        })}
      </div>
      {turn && (
        <div
          className="pointer-events-auto absolute left-10 w-[min(320px,calc(100%-40px))] -translate-y-1/2"
          style={{ top: `clamp(62px, ${preview.y}px, 100% - 62px)` }}
        >
          <button
            type="button"
            tabIndex={-1}
            className="popover-panel block w-full overflow-hidden p-2.5 text-left text-[13px] leading-5 text-ink [overflow-wrap:anywhere]"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => jump(preview.index)}
          >
            <span className="line-clamp-2 font-medium">{turn.question}</span>
            {turn.answer && <AnswerPreview text={turn.answer} />}
          </button>
        </div>
      )}
    </nav>
  );
}
