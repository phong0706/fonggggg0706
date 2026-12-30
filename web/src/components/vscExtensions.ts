import type * as MonacoNS from "monaco-editor";
import type { GithubFileInput } from "../types";

export type CopilotEngineMode = "auto" | "github" | "ai";

export interface VscExtensionPrefs {
  copilot: boolean;
  copilotEngine: CopilotEngineMode;
  snippets: boolean;
  livePreview: boolean;
  bracketColor: boolean;
  wordWrap: boolean;
}

export const DEFAULT_VSC_EXTENSIONS: VscExtensionPrefs = {
  copilot: true,
  copilotEngine: "auto",
  snippets: true,
  livePreview: true,
  bracketColor: true,
  wordWrap: false,
};

const EXT_STORAGE_KEY = "rikkei_lms_vsc_ext_v1";

export function loadVscExtensionPrefs(): VscExtensionPrefs {
  try {
    const raw = localStorage.getItem(EXT_STORAGE_KEY);
    if (!raw) return DEFAULT_VSC_EXTENSIONS;
    const parsed = JSON.parse(raw) as Partial<VscExtensionPrefs>;
    const eng = parsed.copilotEngine;
    return {
      copilot: parsed.copilot !== false,
      copilotEngine: eng === "github" || eng === "ai" ? eng : "auto",
      snippets: parsed.snippets !== false,
      livePreview: parsed.livePreview !== false,
      bracketColor: parsed.bracketColor !== false,
      wordWrap: Boolean(parsed.wordWrap),
    };
  } catch {
    return DEFAULT_VSC_EXTENSIONS;
  }
}

export function saveVscExtensionPrefs(prefs: VscExtensionPrefs) {
  try {
    localStorage.setItem(EXT_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export function isWebPreviewFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".css");
}

export function isTerminalRunnableFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return /\.(?:py|js|mjs|cjs|ts|tsx|c|cpp|cc|cxx|sql|sh)$/.test(lower);
}

export function getRunnerLabel(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".py")) return "Python";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "TSX";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "Node.js";
  if (lower.endsWith(".c")) return "GCC (C)";
  if (lower.endsWith(".cpp") || lower.endsWith(".cc") || lower.endsWith(".cxx")) return "G++ (C++)";
  if (lower.endsWith(".sql")) return "SQLite";
  if (lower.endsWith(".sh")) return "Shell";
  if (isWebPreviewFile(lower)) return "Live Preview";
  return "Run";
}

interface SnippetDef {
  label: string;
  detail: string;
  insertText: string;
}

const SNIPPET_PACK: Record<string, SnippetDef[]> = {
  python: [
    {
      label: "def",
      detail: "Hàm Python cơ bản",
      insertText: "def ${1:func_name}(${2:params}):\n    ${3:pass}",
    },
    {
      label: "ifmain",
      detail: "Entry point if __name__ == '__main__'",
      insertText: 'if __name__ == "__main__":\n    ${1:main()}',
    },
    {
      label: "fori",
      detail: "Vòng lặp for range",
      insertText: "for ${1:i} in range(${2:n}):\n    ${3:pass}",
    },
    {
      label: "tryex",
      detail: "Khối try / except ValueError",
      insertText: "try:\n    ${1:pass}\nexcept ${2:ValueError} as e:\n    ${3:print(e)}",
    },
    {
      label: "readint",
      detail: "Đọc số nguyên từ input()",
      insertText: "${1:n} = int(input().strip())",
    },
    {
      label: "readlist",
      detail: "Đọc danh sách số nguyên",
      insertText: "${1:arr} = list(map(int, input().split()))",
    },
  ],
  c: [
    {
      label: "main",
      detail: "Khung chương trình C chuẩn",
      insertText:
        '#include <stdio.h>\n\nint main() {\n    ${1:printf("Hello\\n");}\n    return 0;\n}',
    },
    {
      label: "fori",
      detail: "Vòng lặp for C",
      insertText: "for (int ${1:i} = 0; ${1:i} < ${2:n}; ${1:i}++) {\n    ${3}\n}",
    },
    {
      label: "scanf",
      detail: "Đọc biến bằng scanf",
      insertText: 'scanf("${1:%d}", &${2:n});',
    },
    {
      label: "printf",
      detail: "In ra màn hình printf",
      insertText: 'printf("${1:%d}\\n", ${2:ans});',
    },
  ],
  cpp: [
    {
      label: "main",
      detail: "Khung chương trình C++17 chuẩn",
      insertText:
        "#include <bits/stdc++.h>\nusing namespace std;\n\nint main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    ${1}\n    return 0;\n}",
    },
    {
      label: "fori",
      detail: "Vòng lặp for C++",
      insertText: "for (int ${1:i} = 0; ${1:i} < ${2:n}; ++${1:i}) {\n    ${3}\n}",
    },
    {
      label: "vec",
      detail: "Vector C++",
      insertText: "vector<${1:int}> ${2:a}(${3:n});",
    },
  ],
  javascript: [
    {
      label: "clg",
      detail: "console.log()",
      insertText: "console.log(${1:value});",
    },
    {
      label: "fn",
      detail: "Arrow function",
      insertText: "const ${1:name} = (${2:args}) => {\n  ${3}\n};",
    },
    {
      label: "forof",
      detail: "for..of loop",
      insertText: "for (const ${1:item} of ${2:list}) {\n  ${3}\n}",
    },
    {
      label: "fetchjson",
      detail: "Async fetch JSON",
      insertText:
        'const res = await fetch("${1:url}");\nconst data = await res.json();',
    },
  ],
  typescript: [
    {
      label: "clg",
      detail: "console.log()",
      insertText: "console.log(${1:value});",
    },
    {
      label: "iface",
      detail: "TypeScript interface",
      insertText: "interface ${1:Name} {\n  ${2:id}: ${3:string};\n}",
    },
    {
      label: "fn",
      detail: "Typed arrow function",
      insertText: "const ${1:name} = (${2:arg}: ${3:string}): ${4:void} => {\n  ${5}\n};",
    },
  ],
  html: [
    {
      label: "html5",
      detail: "Khung trang HTML5 đầy đủ",
      insertText:
        '<!DOCTYPE html>\n<html lang="vi">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>${1:Trang web}</title>\n  <link rel="stylesheet" href="style.css" />\n</head>\n<body>\n  ${2:<h1>Xin chào</h1>}\n  <script src="script.js"></script>\n</body>\n</html>',
    },
    {
      label: "card",
      detail: "Thẻ div card cơ bản",
      insertText: '<div class="${1:card}">\n  <h2>${2:Tiêu đề}</h2>\n  <p>${3:Nội dung}</p>\n</div>',
    },
  ],
  css: [
    {
      label: "flexcenter",
      detail: "Flexbox căn giữa hoàn hảo",
      insertText: "display: flex;\nalign-items: center;\njustify-content: center;\ngap: ${1:12px};",
    },
    {
      label: "grid",
      detail: "CSS Grid responsive",
      insertText:
        "display: grid;\ngrid-template-columns: repeat(auto-fit, minmax(${1:220px}, 1fr));\ngap: ${2:16px};",
    },
  ],
  sql: [
    {
      label: "sel",
      detail: "SELECT ... FROM ... WHERE",
      insertText: "SELECT ${1:*}\nFROM ${2:table_name}\nWHERE ${3:condition};",
    },
    {
      label: "ctable",
      detail: "CREATE TABLE",
      insertText:
        "CREATE TABLE ${1:users} (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  ${2:name} TEXT NOT NULL\n);",
    },
  ],
};

const registeredMonacoInstances = new WeakSet<object>();

export function ensureBuiltInSnippetsRegistered(
  monaco: typeof MonacoNS,
  isEnabledRef: { current: boolean }
) {
  if (registeredMonacoInstances.has(monaco)) return;
  registeredMonacoInstances.add(monaco);

  for (const [lang, items] of Object.entries(SNIPPET_PACK)) {
    monaco.languages.registerCompletionItemProvider(lang, {
      provideCompletionItems(model, position) {
        if (!isEnabledRef.current) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        return {
          suggestions: items.map((sn) => ({
            label: sn.label,
            kind: monaco.languages.CompletionItemKind.Snippet,
            detail: `⚡ Snippet · ${sn.detail}`,
            insertText: sn.insertText,
            insertTextRules:
              monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            range,
          })),
        };
      },
    });
  }
}

const PREVIEW_CONSOLE_BRIDGE = `<script>
(function(){
  function send(level, args){
    try {
      var text = Array.prototype.slice.call(args).map(function(a){
        if (typeof a === 'object') { try { return JSON.stringify(a); } catch(e){ return String(a); } }
        return String(a);
      }).join(' ');
      window.parent.postMessage({ type: 'vsc-preview-console', level: level, text: text }, '*');
    } catch(e){}
  }
  ['log','warn','error','info'].forEach(function(lv){
    var orig = console[lv];
    console[lv] = function(){ send(lv, arguments); if (orig) orig.apply(console, arguments); };
  });
  window.addEventListener('error', function(e){
    send('error', [e.message + (e.lineno ? ' (dòng ' + e.lineno + ')' : '')]);
  });
})();
</script>`;

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").toLowerCase();
}

export function buildHtmlPreviewDocument(
  files: GithubFileInput[],
  activeFilePath: string | null
): string {
  const byName = new Map<string, GithubFileInput>();
  for (const f of files) {
    byName.set(normalizeRelPath(f.path), f);
    const base = normalizeRelPath(f.path).split("/").pop() || "";
    if (base && !byName.has(base)) byName.set(base, f);
  }

  const activeLower = (activeFilePath || "").toLowerCase();
  const htmlFile =
    (activeLower.endsWith(".html") || activeLower.endsWith(".htm")
      ? files.find((f) => f.path === activeFilePath)
      : null) ||
    files.find((f) => /\.html?$/i.test(f.path)) ||
    null;

  if (!htmlFile) {
    // Synthesize a clean preview wrapper when user only has CSS/JS files
    const cssBlocks = files
      .filter((f) => f.path.toLowerCase().endsWith(".css"))
      .map((f) => `<style>/* ${f.path} */\n${f.content}</style>`)
      .join("\n");
    const jsBlocks = files
      .filter((f) => f.path.toLowerCase().endsWith(".js"))
      .map((f) => `<script>/* ${f.path} */\n${f.content}<\/script>`)
      .join("\n");
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">${PREVIEW_CONSOLE_BRIDGE}${cssBlocks}</head><body style="font-family:system-ui,sans-serif;padding:16px"><h3>Live Preview</h3><p>Chưa có file <code>index.html</code> — đang chạy các file CSS/JS hiện có.</p>${jsBlocks}</body></html>`;
  }

  let html = htmlFile.content;

  // Inline local <link rel="stylesheet" href="..."> from workspace files
  html = html.replace(
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi,
    (match, href: string) => {
      if (/^https?:\/\//i.test(href)) return match;
      const found = byName.get(normalizeRelPath(href));
      return found ? `<style>/* ${found.path} */\n${found.content}</style>` : match;
    }
  );
  html = html.replace(
    /<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']stylesheet["'][^>]*\/?>/gi,
    (match, href: string) => {
      if (/^https?:\/\//i.test(href)) return match;
      const found = byName.get(normalizeRelPath(href));
      return found ? `<style>/* ${found.path} */\n${found.content}</style>` : match;
    }
  );

  // Inline local <script src="..."></script> from workspace files
  html = html.replace(
    /<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi,
    (match, src: string) => {
      if (/^https?:\/\//i.test(src)) return match;
      const found = byName.get(normalizeRelPath(src));
      return found ? `<script>/* ${found.path} */\n${found.content}<\/script>` : match;
    }
  );

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${PREVIEW_CONSOLE_BRIDGE}`);
  } else {
    html = `${PREVIEW_CONSOLE_BRIDGE}\n${html}`;
  }
  return html;
}
