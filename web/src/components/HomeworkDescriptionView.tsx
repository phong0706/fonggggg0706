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

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCharCode(code) : "";
    });
}

function htmlToMarkdownLines(rawLines: RenderedLine[]): RenderedLine[] {
  const joined = rawLines.map((l) => l.original).join("\n");
  if (!/<(?:html|head|body|p|div|table|ul|ol|li|h[1-6]|strong|span|br)\b/i.test(joined)) {
    return rawLines;
  }

  const struckOriginals = rawLines.filter((l) => l.struck).map((l) => l.original.trim()).filter(Boolean);

  let html = joined
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<img\s+[^>]*src=["']([^"']+)["'][^>]*>/gi, (tag, src) => {
      const altM = tag.match(/alt=["']([^"']*)["']/i);
      return `\n![${altM?.[1] || "Hình minh họa"}](${src})\n`;
    })
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
      const cleanTxt = decodeHtmlEntities(String(text).replace(/<[^>]+>/g, "")).trim() || href;
      return `[${cleanTxt}](${href})`;
    })
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
    .replace(/<h[4-6][^>]*>([\s\S]*?)<\/h[4-6]>/gi, "\n#### $1\n")
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
      const clean = decodeHtmlEntities(String(inner).replace(/<[^>]+>/g, "")).trim();
      return `\n\`\`\`\n${clean}\n\`\`\`\n`;
    })
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
    .replace(/<(?:strong|b)(?:\s[^>]*)?>([\s\S]*?)<\/(?:strong|b)>/gi, "**$1**")
    .replace(/<(?:em|i)(?:\s[^>]*)?>([\s\S]*?)<\/(?:em|i)>/gi, "*$1*")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "")
    .replace(/<tr[^>]*>/gi, "\n| ")
    .replace(/<\/(?:td|th)>/gi, " | ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|blockquote|ul|ol|table|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  html = decodeHtmlEntities(html)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const outLines = html.split("\n");
  return outLines.map((text, idx) => {
    const cleanText = text.replace(/\*\*\s*\*\*/g, "").trimEnd();
    const isStruck =
      struckOriginals.length > 0 &&
      struckOriginals.some((s) => {
        const plainS = decodeHtmlEntities(s.replace(/<[^>]+>/g, "")).trim();
        return plainS.length >= 12 && cleanText.includes(plainS.slice(0, 32));
      });
    return {
      lineNumber: idx + 1,
      original: cleanText,
      struck: isStruck,
    };
  });
}

export function HomeworkDescriptionView({
  lines: rawLines,
  attachments = [],
  starterUrls,
}: HomeworkDescriptionViewProps) {
  const lines = useMemo(() => htmlToMarkdownLines(rawLines), [rawLines]);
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
