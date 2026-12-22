import { memo, useMemo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { msg, useUiLanguage } from "../locale";
import { parseMarkdownDetails, type MarkdownSegment } from "../ui/details-markdown";
import { CodeBlock, MarkdownDetailsBlock, openLink, TableBlock } from "../ui/Markdown";

type Node = { type: string; value?: string; url?: string; children?: Node[] };

// Transform text nodes only. Code samples, link labels and destinations stay literal.
function remarkSessions() {
  return function walk(node: Node) {
    if (!node.children || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap((child): Node[] => {
      if (child.type !== "text" || !child.value?.includes("[[session:")) {
        walk(child);
        return [child];
      }
      const parts = child.value.split(/\[\[session:([^\]\s]+)\]\]/g);
      return parts.map((value, i) => {
        if (i % 2 === 0) return { type: "text", value };
        const standalone = node.type === "paragraph" && node.children?.length === 1 &&
          !parts[i - 1].split("\n").at(-1)?.trim() && !parts[i + 1].split("\n")[0].trim();
        return { type: "link", url: (standalone ? "session-row:" : "session:") + value, children: [] };
      });
    });
  };
}

const ROUTER_REMARK_PLUGINS = [remarkGfm, remarkSessions];
const ROUTER_REHYPE_PLUGINS = [rehypeHighlight];
const routerUrlTransform = (url: string) =>
  /^session(?:-row)?:/.test(url) ? url : defaultUrlTransform(url);

function renderRouterSegments(
  segments: readonly MarkdownSegment[],
  components: Components,
): ReactNode {
  return segments.map((segment, index) => {
    if (segment.kind === "markdown") {
      return (
        <ReactMarkdown
          key={`md-${index}`}
          remarkPlugins={ROUTER_REMARK_PLUGINS}
          rehypePlugins={ROUTER_REHYPE_PLUGINS}
          urlTransform={routerUrlTransform}
          components={components}
        >
          {segment.text}
        </ReactMarkdown>
      );
    }
    return (
      <MarkdownDetailsBlock
        key={`details-${index}`}
        summary={segment.summary}
        defaultOpen={segment.defaultOpen}
      >
        {segment.children.length > 0
          ? renderRouterSegments(segment.children, components)
          : null}
      </MarkdownDetailsBlock>
    );
  });
}

export const RouterMarkdown = memo(function RouterMarkdown({ text, session }: {
  text: string;
  session?: (id: string, standalone: boolean) => ReactNode;
}) {
  useUiLanguage();
  const segments = useMemo(() => parseMarkdownDetails(text), [text]);
  const components: Components = {
    pre: CodeBlock,
    table: TableBlock,
    img: ({ alt }) => alt || null,
    a: ({ href, children }) => {
      const match = href?.match(/^session(-row)?:(.+)$/);
      if (match) return session?.(match[2], !!match[1]) ?? (children || msg("会话"));
      if (!href || !/^https?:\/\//i.test(href)) return children;
      return <a href={href} onClick={(e) => { e.preventDefault(); openLink(href); }}>{children}</a>;
    },
  };
  return (
    <div className="prose-chat router-prose min-w-0 select-text text-ink">
      {renderRouterSegments(segments, components)}
    </div>
  );
});
