import React from "react";

interface Props {
  content: string;
}

/**
 * Lightweight, zero-dependency Markdown renderer for fenced code blocks,
 * inline code, bold text, and paragraphs.
 */
export const MarkdownView: React.FC<Props> = ({ content }) => {
  const blocks: Array<{ type: "code" | "text"; lang?: string; body: string }> = [];
  // Blank lines next to a code block would add to the block's own margin
  const pushText = (raw: string) => {
    const body = raw.replace(/^\s*\n|\s+$/g, "");
    if (body) blocks.push({ type: "text", body });
  };
  const regex = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      pushText(content.slice(lastIndex, match.index));
    }
    blocks.push({ type: "code", lang: match[1] || "text", body: match[2].replace(/\n$/, "") });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < content.length) {
    pushText(content.slice(lastIndex));
  }

  const renderInline = (text: string) => {
    const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    return parts.map((p, idx) => {
      if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
        return (
          <code
            key={idx}
            style={{
              background: "var(--bg-2)",
              border: "1px solid var(--border)",
              borderRadius: 4,
              padding: "1px 4px",
              fontSize: "0.92em",
              color: "var(--cyan)",
            }}
          >
            {p.slice(1, -1)}
          </code>
        );
      }
      if (p.startsWith("**") && p.endsWith("**") && p.length > 4) {
        return <strong key={idx}>{p.slice(2, -2)}</strong>;
      }
      return <React.Fragment key={idx}>{p}</React.Fragment>;
    });
  };

  return (
    <div className="event-content">
      {blocks.map((b, i) =>
        b.type === "code" ? (
          <div key={i} style={{ margin: "8px 0" }}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                background: "var(--bg-2)",
                border: "1px solid var(--border)",
                borderBottom: "none",
                borderRadius: "6px 6px 0 0",
                padding: "3px 8px",
                fontSize: 10,
                color: "var(--text-2)",
              }}
            >
              <span>{b.lang}</span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: "1px 6px", fontSize: 10 }}
                onClick={() => void navigator.clipboard.writeText(b.body).catch(() => {})}
              >
                Copy
              </button>
            </div>
            <pre
              className="code-block"
              style={{ borderRadius: "0 0 6px 6px", fontFamily: "Consolas, monospace" }}
            >
              {b.body}
            </pre>
          </div>
        ) : (
          <div key={i} style={{ whiteSpace: "pre-wrap" }}>
            {renderInline(b.body)}
          </div>
        )
      )}
    </div>
  );
};
