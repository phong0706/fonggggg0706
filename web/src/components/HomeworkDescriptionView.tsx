import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Paperclip, X, ZoomIn } from "lucide-react";

interface RenderedLine {
  lineNumber: number;
  original: string;
  struck: boolean;
}

interface HomeworkDescriptionViewProps {
  lines: RenderedLine[];
  attachments?: unknown[];
  starterUrls?: string[];
}

function resolveImageUrl(rawUrl: string, starterUrls?: string[]): string {
  const trimmed = rawUrl.trim();
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("data:image/")) {
    return trimmed;
  }
  const ghStarter = starterUrls?.find((u) => /github\.com\/[^/]+\/[^/]+/i.test(u));
  if (ghStarter) {
    const m = ghStarter.match(/github\.com\/([^/]+)\/([^/]+)(?:\/(?:tree|blob)\/([^/]+)\/(.+))?/i);
    if (m) {
      const owner = m[1];
      const repo = m[2].replace(/\.git$/i, "");
      const branch = m[3] || "main";
      const subPath = (m[4] || "").replace(/\/+$/, "");
      const cleanRel = trimmed.replace(/^\.?\//, "");
      return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${subPath ? `${subPath}/` : ""}${cleanRel}`;
    }
  }
  return trimmed;
}

function renderInlineMarkdown(
  text: string,
  starterUrls: string[] | undefined,
  onZoomImage: (src: string, alt: string) => void
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Match: ![alt](url) | <img ...src="..."> | [text](url) | **bold** | `code` | *italic* | bare URL
  const tokenRe =
    /(!\[([^\]]*)\]\(([^)\s]+)\))|(<img\s+[^>]*src=["']([^"']+)["'][^>]*>)|(\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))|(\*\*([^*]+)\*\*)|(`([^`]+)`)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>)]+)/gi;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    if (match[1]) {
      // Markdown image ![alt](url)
      const alt = match[2] || "Hình minh họa đề bài";
      const src = resolveImageUrl(match[3], starterUrls);
      nodes.push(
        <button
          key={`img-${keyIdx++}`}
          type="button"
          className="hw-md-img-btn"
          onClick={() => onZoomImage(src, alt)}
          title="Bấm để phóng to ảnh"
        >
          <img src={src} alt={alt} className="hw-md-img" loading="lazy" />
          <span className="hw-md-img-zoom">
            <ZoomIn size={12} /> Phóng to
          </span>
        </button>
      );
    } else if (match[4]) {
      // HTML <img>
      const altMatch = match[4].match(/alt=["']([^"']*)["']/i);
      const alt = altMatch?.[1] || "Hình minh họa đề bài";
      const src = resolveImageUrl(match[5], starterUrls);
      nodes.push(
        <button
          key={`himg-${keyIdx++}`}
          type="button"
          className="hw-md-img-btn"
          onClick={() => onZoomImage(src, alt)}
          title="Bấm để phóng to ảnh"
        >
          <img src={src} alt={alt} className="hw-md-img" loading="lazy" />
          <span className="hw-md-img-zoom">
            <ZoomIn size={12} /> Phóng to
          </span>
        </button>
      );
    } else if (match[6]) {
      // [text](url)
      nodes.push(
        <a
          key={`lnk-${keyIdx++}`}
          href={match[8]}
          target="_blank"
          rel="noreferrer"
          className="hw-md-link"
        >
          {match[7]} <ExternalLink size={10} />
        </a>
      );
    } else if (match[9]) {
      // **bold**
      nodes.push(
        <strong key={`b-${keyIdx++}`} className="hw-md-strong">
          {match[10]}
        </strong>
      );
    } else if (match[11]) {
      // `code`
      nodes.push(
        <code key={`c-${keyIdx++}`} className="hw-md-inline-code">
          {match[12]}
        </code>
      );
    } else if (match[13]) {
      // *italic*
      nodes.push(
        <em key={`i-${keyIdx++}`} className="hw-md-em">
          {match[14]}
        </em>
      );
    } else if (match[15]) {
      // bare URL — strip any trailing punctuation like >, ., , ;
      const rawUrl = match[15];
      const trailingMatch = rawUrl.match(/([>.,;:]+)$/);
      const url = trailingMatch ? rawUrl.slice(0, -trailingMatch[1].length) : rawUrl;
      const trailingText = trailingMatch ? trailingMatch[1] : "";
      if (/\.(png|jpe?g|gif|webp|svg)(?:\?.*)?$/i.test(url)) {
        nodes.push(
          <button
            key={`uimg-${keyIdx++}`}
            type="button"
            className="hw-md-img-btn"
            onClick={() => onZoomImage(url, "Hình minh họa")}
            title="Bấm để phóng to ảnh"
          >
            <img src={url} alt="Hình minh họa" className="hw-md-img" loading="lazy" />
            <span className="hw-md-img-zoom">
              <ZoomIn size={12} /> Phóng to
            </span>
          </button>
        );
      } else {
        nodes.push(
          <a
            key={`url-${keyIdx++}`}
            href={url}
            target="_blank"
            rel="noreferrer"
            className="hw-md-link"
          >
            {url}
          </a>
        );
      }
      if (trailingText) nodes.push(trailingText);
    }

    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function HomeworkDescriptionView({
  lines,
  attachments = [],
  starterUrls,
}: HomeworkDescriptionViewProps) {
  const [zoomImg, setZoomImg] = useState<{ src: string; alt: string } | null>(null);

  useEffect(() => {
    if (!zoomImg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomImg(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomImg]);

  // Normalize extra attachments from homework.byId
  const normalizedAttachments = useMemo(() => {
    const out: Array<{ url: string; name: string; isImage: boolean }> = [];
    for (const raw of attachments) {
      if (typeof raw === "string" && raw.trim()) {
        const url = raw.trim();
        out.push({
          url,
          name: url.split("/").pop()?.split("?")[0] || "Tài liệu đính kèm",
          isImage: /\.(png|jpe?g|gif|webp|svg)(?:\?.*)?$/i.test(url),
        });
      } else if (raw && typeof raw === "object") {
        const o = raw as Record<string, unknown>;
        const url = String(o.url ?? o.fileUrl ?? o.link ?? o.path ?? "").trim();
        if (!url) continue;
        const name = String(
          o.name ?? o.fileName ?? o.title ?? url.split("/").pop()?.split("?")[0] ?? "Đính kèm"
        );
        const typeStr = String(o.mimeType ?? o.type ?? "");
        const isImage =
          typeStr.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)(?:\?.*)?$/i.test(url);
        out.push({ url, name, isImage });
      }
    }
    return out;
  }, [attachments]);

  // Group fenced code blocks & render clean Markdown blocks
  const blocks = useMemo(() => {
    const nodes: React.ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const ln = lines[i];

      if (ln.struck) {
        nodes.push(
          <div
            key={`s-${ln.lineNumber}`}
            className="struck-ai-line"
            title="Đã tự động gạch bỏ khỏi prompt gửi AI"
          >
            <span className="struck-tag">ĐÃ GẠCH BỎ</span>
            <del>{ln.original}</del>
          </div>
        );
        i += 1;
        continue;
      }

      const trimmed = ln.original.trim();

      // Fenced code block ```...```
      if (trimmed.startsWith("```")) {
        const lang = trimmed.slice(3).trim();
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i].original.trim().startsWith("```")) {
          codeLines.push(lines[i].original);
          i += 1;
        }
        i += 1; // skip closing fence
        nodes.push(
          <div key={`cb-${ln.lineNumber}`} className="hw-md-codeblock">
            {lang && <div className="hw-md-codeblock-lang">{lang}</div>}
            <pre className="mono">{codeLines.join("\n")}</pre>
          </div>
        );
        continue;
      }

      // Heading (#, ##, ###)
      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const cleanHeading = headingMatch[2].replace(/^\*\*(.+)\*\*$/, "$1");
        nodes.push(
          <div key={`h-${ln.lineNumber}`} className={`hw-md-h hw-md-h${level}`}>
            {renderInlineMarkdown(cleanHeading, starterUrls, (src, alt) =>
              setZoomImg({ src, alt })
            )}
          </div>
        );
        i += 1;
        continue;
      }

      // Blank line
      if (!trimmed) {
        nodes.push(<div key={`sp-${ln.lineNumber}`} className="hw-md-spacer" />);
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^[-*_]{3,}$/.test(trimmed)) {
        nodes.push(<hr key={`hr-${ln.lineNumber}`} className="hw-md-hr" />);
        i += 1;
        continue;
      }

      // Markdown table row
      if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
        const tableRows: string[] = [];
        while (
          i < lines.length &&
          lines[i].original.trim().startsWith("|") &&
          lines[i].original.trim().endsWith("|")
        ) {
          const row = lines[i].original.trim();
          if (!/^\|[\s:|-]+\|$/.test(row)) {
            tableRows.push(row);
          }
          i += 1;
        }
        nodes.push(
          <div key={`tb-${ln.lineNumber}`} className="hw-md-table-wrap">
            <table className="hw-md-table">
              <tbody>
                {tableRows.map((row, rIdx) => {
                  const cells = row
                    .slice(1, -1)
                    .split("|")
                    .map((c) => c.trim());
                  return (
                    <tr key={rIdx}>
                      {cells.map((cell, cIdx) => {
                        const Tag = rIdx === 0 ? "th" : "td";
                        return (
                          <Tag key={cIdx}>
                            {renderInlineMarkdown(cell, starterUrls, (src, alt) =>
                              setZoomImg({ src, alt })
                            )}
                          </Tag>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Bullet / numbered list item
      const listMatch = trimmed.match(/^([-*+]|\d+\.)\s+(.+)$/);
      if (listMatch) {
        nodes.push(
          <div key={`li-${ln.lineNumber}`} className="hw-md-li">
            <span className="hw-md-li-bullet">{listMatch[1] === "-" || listMatch[1] === "*" || listMatch[1] === "+" ? "•" : listMatch[1]}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              {renderInlineMarkdown(listMatch[2], starterUrls, (src, alt) =>
                setZoomImg({ src, alt })
              )}
            </div>
          </div>
        );
        i += 1;
        continue;
      }

      // Regular paragraph line (with inline images/bold/code/links)
      nodes.push(
        <div key={`p-${ln.lineNumber}`} className="hw-desc-line">
          {renderInlineMarkdown(ln.original, starterUrls, (src, alt) =>
            setZoomImg({ src, alt })
          )}
        </div>
      );
      i += 1;
    }

    return nodes;
  }, [lines, starterUrls]);

  return (
    <div className="hw-description-box hw-md-root">
      {blocks}

      {normalizedAttachments.length > 0 && (
        <div className="hw-attachments-box">
          <div className="hw-attachments-title">
            <Paperclip size={13} /> Tệp &amp; hình ảnh đính kèm ({normalizedAttachments.length})
          </div>
          <div className="hw-attachments-grid">
            {normalizedAttachments.map((att, idx) =>
              att.isImage ? (
                <button
                  key={`${att.url}-${idx}`}
                  type="button"
                  className="hw-md-img-btn"
                  onClick={() => setZoomImg({ src: att.url, alt: att.name })}
                  title={`Phóng to ${att.name}`}
                >
                  <img src={att.url} alt={att.name} className="hw-md-img" loading="lazy" />
                  <span className="hw-md-img-zoom">
                    <ZoomIn size={12} /> {att.name}
                  </span>
                </button>
              ) : (
                <a
                  key={`${att.url}-${idx}`}
                  href={att.url}
                  target="_blank"
                  rel="noreferrer"
                  className="hw-attachment-link"
                >
                  <Paperclip size={12} /> {att.name} <ExternalLink size={11} />
                </a>
              )
            )}
          </div>
        </div>
      )}

      {zoomImg &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="guide-lightbox-backdrop"
            onClick={() => setZoomImg(null)}
            role="dialog"
            aria-modal="true"
            aria-label={zoomImg.alt}
          >
            <div className="guide-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <div className="guide-lightbox-top">
                <strong style={{ fontSize: 13.5, color: "#f8fafc" }}>{zoomImg.alt}</strong>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => setZoomImg(null)}
                >
                  <X size={15} /> Đóng (ESC)
                </button>
              </div>
              <div className="guide-lightbox-img-wrap">
                <img src={zoomImg.src} alt={zoomImg.alt} className="guide-lightbox-img" />
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
