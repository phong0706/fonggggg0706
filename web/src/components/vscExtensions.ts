import type * as MonacoNS from "monaco-editor";
import type { GithubFileInput } from "../types";

export type CopilotEngineMode = "auto" | "github" | "ai";

export interface VscExtensionPrefs {
  copilot: boolean;
  autoInsert: boolean;
  copilotEngine: CopilotEngineMode;
  snippets: boolean;
  livePreview: boolean;
  bracketColor: boolean;
  wordWrap: boolean;
}

export const DEFAULT_VSC_EXTENSIONS: VscExtensionPrefs = {
  copilot: true,
  autoInsert: false,
  copilotEngine: "ai",
  snippets: true,
  livePreview: true,
  bracketColor: true,
  wordWrap: false,
};

const EXT_STORAGE_KEY = "rikkei_lms_vsc_ext_v3";

export function loadVscExtensionPrefs(): VscExtensionPrefs {
  try {
    const raw = localStorage.getItem(EXT_STORAGE_KEY);
    if (!raw) return DEFAULT_VSC_EXTENSIONS;
    const parsed = JSON.parse(raw) as Partial<VscExtensionPrefs>;
    const eng = parsed.copilotEngine;
    return {
      copilot: parsed.copilot !== false,
      autoInsert: Boolean(parsed.autoInsert),
      copilotEngine: eng === "github" || eng === "auto" ? eng : "ai",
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
      label: "import",
      detail: "Import module Python",
      insertText: "import ${1|math,sys,os,json,re,random,datetime,collections,itertools,heapq,bisect,csv,pathlib|}",
    },
    {
      label: "from",
      detail: "From ... import ...",
      insertText: "from ${1|collections,itertools,math,typing,datetime,functools|} import ${2:defaultdict}",
    },
    {
      label: "def",
      detail: "Hàm Python cơ bản",
      insertText: "def ${1:func_name}(${2:params}):\n    ${3:pass}",
    },
    {
      label: "class",
      detail: "Lớp Python với __init__",
      insertText: "class ${1:ClassName}:\n    def __init__(self, ${2:value}):\n        self.${2:value} = ${2:value}",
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
      label: "forenum",
      detail: "Vòng lặp for enumerate",
      insertText: "for ${1:idx}, ${2:item} in enumerate(${3:items}):\n    ${4:pass}",
    },
    {
      label: "while",
      detail: "Vòng lặp while",
      insertText: "while ${1:condition}:\n    ${2:pass}",
    },
    {
      label: "tryex",
      detail: "Khối try / except ValueError",
      insertText: "try:\n    ${1:pass}\nexcept ${2:ValueError} as e:\n    ${3:print(e)}",
    },
    {
      label: "withopen",
      detail: "Đọc/ghi file UTF-8 an toàn",
      insertText: 'with open("${1:data.txt}", "${2|r,w,a|}", encoding="utf-8") as f:\n    ${3:content = f.read()}',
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
    {
      label: "print",
      detail: "In f-string ra màn hình",
      insertText: 'print(f"${1:Kết quả: {ans}}")',
    },
    {
      label: "sorted",
      detail: "Sắp xếp list theo key",
      insertText: "sorted(${1:items}, key=lambda x: ${2:x})",
    },
    {
      label: "listcomp",
      detail: "List comprehension",
      insertText: "[${1:x} for ${1:x} in ${2:items} if ${3:condition}]",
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
    {
      label: "ins",
      detail: "INSERT INTO ... VALUES ...",
      insertText: "INSERT INTO ${1:table_name} (${2:col1, col2})\nVALUES (${3:val1, val2});",
    },
  ],
  java: [
    {
      label: "main",
      detail: "Java public class + main",
      insertText:
        'import java.util.*;\n\npublic class ${1:Main} {\n    public static void main(String[] args) {\n        Scanner sc = new Scanner(System.in);\n        ${2:System.out.println("Hello");}\n    }\n}',
    },
    {
      label: "sout",
      detail: "System.out.println()",
      insertText: "System.out.println(${1:value});",
    },
    {
      label: "fori",
      detail: "Vòng lặp for Java",
      insertText: "for (int ${1:i} = 0; ${1:i} < ${2:n}; ${1:i}++) {\n    ${3}\n}",
    },
  ],
  shell: [
    {
      label: "bash",
      detail: "Bash script header",
      insertText: "#!/usr/bin/env bash\nset -euo pipefail\n\n${1:echo \"Hello\"}",
    },
    {
      label: "fori",
      detail: "Bash for loop",
      insertText: 'for ${1:item} in ${2:"$@"}; do\n  echo "$${1:item}"\ndone',
    },
  ],
};

interface LangCompletionEntry {
  label: string;
  detail: string;
  kind: "kw" | "fn" | "mod";
}

const LANGUAGE_KEYWORDS_AND_BUILTINS: Record<string, LangCompletionEntry[]> = {
  python: [
    { label: "import", detail: "Python keyword", kind: "kw" },
    { label: "from", detail: "Python keyword", kind: "kw" },
    { label: "return", detail: "Python keyword", kind: "kw" },
    { label: "elif", detail: "Python keyword", kind: "kw" },
    { label: "else", detail: "Python keyword", kind: "kw" },
    { label: "break", detail: "Python keyword", kind: "kw" },
    { label: "continue", detail: "Python keyword", kind: "kw" },
    { label: "lambda", detail: "Python keyword", kind: "kw" },
    { label: "raise", detail: "Python keyword", kind: "kw" },
    { label: "assert", detail: "Python keyword", kind: "kw" },
    { label: "True", detail: "Boolean true", kind: "kw" },
    { label: "False", detail: "Boolean false", kind: "kw" },
    { label: "None", detail: "Null value", kind: "kw" },
    { label: "print", detail: "builtin: print(*objects)", kind: "fn" },
    { label: "input", detail: "builtin: input(prompt='')", kind: "fn" },
    { label: "len", detail: "builtin: len(obj)", kind: "fn" },
    { label: "range", detail: "builtin: range(start, stop, step)", kind: "fn" },
    { label: "enumerate", detail: "builtin: enumerate(iterable, start=0)", kind: "fn" },
    { label: "zip", detail: "builtin: zip(*iterables)", kind: "fn" },
    { label: "map", detail: "builtin: map(func, iterable)", kind: "fn" },
    { label: "filter", detail: "builtin: filter(func, iterable)", kind: "fn" },
    { label: "sum", detail: "builtin: sum(iterable, start=0)", kind: "fn" },
    { label: "min", detail: "builtin: min(iterable)", kind: "fn" },
    { label: "max", detail: "builtin: max(iterable)", kind: "fn" },
    { label: "abs", detail: "builtin: abs(x)", kind: "fn" },
    { label: "round", detail: "builtin: round(number, ndigits)", kind: "fn" },
    { label: "isinstance", detail: "builtin: isinstance(obj, classinfo)", kind: "fn" },
    { label: "ValueError", detail: "Exception: invalid value", kind: "kw" },
    { label: "TypeError", detail: "Exception: invalid type", kind: "kw" },
    { label: "KeyError", detail: "Exception: missing dict key", kind: "kw" },
    { label: "IndexError", detail: "Exception: index out of range", kind: "kw" },
    { label: "math", detail: "stdlib module", kind: "mod" },
    { label: "sys", detail: "stdlib module", kind: "mod" },
    { label: "os", detail: "stdlib module", kind: "mod" },
    { label: "json", detail: "stdlib module", kind: "mod" },
    { label: "re", detail: "stdlib module (regex)", kind: "mod" },
    { label: "random", detail: "stdlib module", kind: "mod" },
    { label: "datetime", detail: "stdlib module", kind: "mod" },
    { label: "collections", detail: "stdlib module (deque, Counter, defaultdict)", kind: "mod" },
    { label: "itertools", detail: "stdlib module", kind: "mod" },
    { label: "heapq", detail: "stdlib module (min-heap)", kind: "mod" },
    { label: "bisect", detail: "stdlib module (binary search)", kind: "mod" },
  ],
  c: [
    { label: "#include", detail: "Preprocessor include", kind: "kw" },
    { label: "stdio.h", detail: "Standard I/O header", kind: "mod" },
    { label: "stdlib.h", detail: "Memory & utility header", kind: "mod" },
    { label: "string.h", detail: "String functions header", kind: "mod" },
    { label: "math.h", detail: "Math functions header", kind: "mod" },
    { label: "stdbool.h", detail: "Boolean type header", kind: "mod" },
    { label: "printf", detail: "stdio: printf(fmt, ...)", kind: "fn" },
    { label: "scanf", detail: "stdio: scanf(fmt, &var)", kind: "fn" },
    { label: "fgets", detail: "stdio: fgets(buf, size, stdin)", kind: "fn" },
    { label: "malloc", detail: "stdlib: malloc(size)", kind: "fn" },
    { label: "calloc", detail: "stdlib: calloc(n, size)", kind: "fn" },
    { label: "free", detail: "stdlib: free(ptr)", kind: "fn" },
    { label: "qsort", detail: "stdlib: qsort(base, n, size, cmp)", kind: "fn" },
    { label: "strlen", detail: "string.h: strlen(s)", kind: "fn" },
    { label: "strcpy", detail: "string.h: strcpy(dst, src)", kind: "fn" },
    { label: "strcmp", detail: "string.h: strcmp(a, b)", kind: "fn" },
    { label: "sizeof", detail: "C operator", kind: "kw" },
    { label: "struct", detail: "C struct", kind: "kw" },
    { label: "typedef", detail: "C typedef", kind: "kw" },
    { label: "return", detail: "C keyword", kind: "kw" },
    { label: "NULL", detail: "Null pointer", kind: "kw" },
  ],
  cpp: [
    { label: "#include", detail: "Preprocessor include", kind: "kw" },
    { label: "iostream", detail: "C++ I/O header", kind: "mod" },
    { label: "vector", detail: "STL dynamic array", kind: "mod" },
    { label: "algorithm", detail: "STL sort/binary_search", kind: "mod" },
    { label: "string", detail: "STL string", kind: "mod" },
    { label: "unordered_map", detail: "STL hash map", kind: "mod" },
    { label: "queue", detail: "STL queue / priority_queue", kind: "mod" },
    { label: "stack", detail: "STL stack", kind: "mod" },
    { label: "cout", detail: "std::cout << ...", kind: "fn" },
    { label: "cin", detail: "std::cin >> ...", kind: "fn" },
    { label: "endl", detail: "std::endl", kind: "kw" },
    { label: "sort", detail: "std::sort(v.begin(), v.end())", kind: "fn" },
    { label: "push_back", detail: "vector.push_back(val)", kind: "fn" },
    { label: "emplace_back", detail: "vector.emplace_back(args...)", kind: "fn" },
    { label: "nullptr", detail: "C++ null pointer", kind: "kw" },
    { label: "auto", detail: "Type inference", kind: "kw" },
    { label: "namespace", detail: "using namespace std;", kind: "kw" },
  ],
  javascript: [
    { label: "const", detail: "JS block-scoped constant", kind: "kw" },
    { label: "let", detail: "JS block-scoped variable", kind: "kw" },
    { label: "async", detail: "Async function", kind: "kw" },
    { label: "await", detail: "Await Promise", kind: "kw" },
    { label: "function", detail: "JS function", kind: "kw" },
    { label: "return", detail: "Return value", kind: "kw" },
    { label: "console.log", detail: "Log to console", kind: "fn" },
    { label: "fetch", detail: "HTTP fetch(url, opts)", kind: "fn" },
    { label: "JSON.parse", detail: "Parse JSON string", kind: "fn" },
    { label: "JSON.stringify", detail: "Serialize to JSON", kind: "fn" },
    { label: "document.querySelector", detail: "Select DOM element", kind: "fn" },
    { label: "addEventListener", detail: "Attach DOM event", kind: "fn" },
    { label: "Promise.all", detail: "Await multiple promises", kind: "fn" },
  ],
  typescript: [
    { label: "interface", detail: "TS interface", kind: "kw" },
    { label: "type", detail: "TS type alias", kind: "kw" },
    { label: "export", detail: "ES module export", kind: "kw" },
    { label: "import", detail: "ES module import", kind: "kw" },
    { label: "async", detail: "Async function", kind: "kw" },
    { label: "await", detail: "Await Promise", kind: "kw" },
    { label: "Record", detail: "Record<K, V> utility type", kind: "mod" },
    { label: "Partial", detail: "Partial<T> utility type", kind: "mod" },
    { label: "console.log", detail: "Log to console", kind: "fn" },
  ],
  html: [
    { label: "div", detail: "Container element", kind: "kw" },
    { label: "section", detail: "Semantic section", kind: "kw" },
    { label: "header", detail: "Page/section header", kind: "kw" },
    { label: "main", detail: "Main content", kind: "kw" },
    { label: "footer", detail: "Footer", kind: "kw" },
    { label: "nav", detail: "Navigation bar", kind: "kw" },
    { label: "button", detail: "Clickable button", kind: "kw" },
    { label: "input", detail: "Form input", kind: "kw" },
    { label: "form", detail: "HTML form", kind: "kw" },
    { label: "table", detail: "Data table", kind: "kw" },
  ],
  css: [
    { label: "display", detail: "flex | grid | block | inline-flex", kind: "kw" },
    { label: "justify-content", detail: "center | space-between | flex-start", kind: "kw" },
    { label: "align-items", detail: "center | stretch | flex-start", kind: "kw" },
    { label: "grid-template-columns", detail: "CSS Grid columns", kind: "kw" },
    { label: "border-radius", detail: "Rounded corners", kind: "kw" },
    { label: "box-shadow", detail: "Drop shadow", kind: "kw" },
    { label: "transition", detail: "Smooth CSS transition", kind: "kw" },
    { label: "@media", detail: "Responsive media query", kind: "kw" },
  ],
  sql: [
    { label: "SELECT", detail: "Query columns", kind: "kw" },
    { label: "FROM", detail: "Source table", kind: "kw" },
    { label: "WHERE", detail: "Filter rows", kind: "kw" },
    { label: "INNER JOIN", detail: "Join matching rows", kind: "kw" },
    { label: "LEFT JOIN", detail: "Left outer join", kind: "kw" },
    { label: "GROUP BY", detail: "Aggregate grouping", kind: "kw" },
    { label: "HAVING", detail: "Filter groups", kind: "kw" },
    { label: "ORDER BY", detail: "Sort results ASC/DESC", kind: "kw" },
    { label: "INSERT INTO", detail: "Insert rows", kind: "kw" },
    { label: "UPDATE", detail: "Update rows", kind: "kw" },
    { label: "DELETE FROM", detail: "Delete rows", kind: "kw" },
    { label: "CREATE TABLE", detail: "Define table", kind: "kw" },
    { label: "COUNT(*)", detail: "Aggregate count", kind: "fn" },
    { label: "SUM", detail: "Aggregate sum", kind: "fn" },
    { label: "AVG", detail: "Aggregate average", kind: "fn" },
  ],
  java: [
    { label: "public", detail: "Java access modifier", kind: "kw" },
    { label: "class", detail: "Java class", kind: "kw" },
    { label: "static", detail: "Java static", kind: "kw" },
    { label: "void", detail: "Void return type", kind: "kw" },
    { label: "System.out.println", detail: "Print line", kind: "fn" },
    { label: "Scanner", detail: "java.util.Scanner", kind: "mod" },
    { label: "ArrayList", detail: "java.util.ArrayList", kind: "mod" },
    { label: "HashMap", detail: "java.util.HashMap", kind: "mod" },
  ],
  shell: [
    { label: "echo", detail: "Print text", kind: "fn" },
    { label: "export", detail: "Export env variable", kind: "kw" },
    { label: "grep", detail: "Search text pattern", kind: "fn" },
    { label: "chmod", detail: "Change permissions", kind: "fn" },
  ],
};

const registeredMonacoInstances = new WeakSet<object>();

export function ensureBuiltInSnippetsRegistered(
  monaco: typeof MonacoNS,
  isEnabledRef: { current: boolean }
) {
  if (registeredMonacoInstances.has(monaco)) return;
  registeredMonacoInstances.add(monaco);

  const allLangs = new Set([
    ...Object.keys(SNIPPET_PACK),
    ...Object.keys(LANGUAGE_KEYWORDS_AND_BUILTINS),
  ]);

  for (const lang of allLangs) {
    const items = SNIPPET_PACK[lang] ?? [];
    const builtins = LANGUAGE_KEYWORDS_AND_BUILTINS[lang] ?? [];
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: [" ", ".", "<", "#"],
      provideCompletionItems(model, position) {
        if (!isEnabledRef.current) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const snippetSuggestions = items.map((sn) => ({
          label: sn.label,
          kind: monaco.languages.CompletionItemKind.Snippet,
          detail: `⚡ Snippet · ${sn.detail}`,
          insertText: sn.insertText,
          insertTextRules:
            monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          range,
        }));
        const builtinSuggestions = builtins.map((b) => ({
          label: b.label,
          kind:
            b.kind === "fn"
              ? monaco.languages.CompletionItemKind.Function
              : b.kind === "mod"
                ? monaco.languages.CompletionItemKind.Module
                : monaco.languages.CompletionItemKind.Keyword,
          detail: b.detail,
          insertText: b.label,
          range,
        }));
        return {
          suggestions: [...snippetSuggestions, ...builtinSuggestions],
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

/**
 * 0ms Real-Time Local Inline Ghost-Text matcher.
 * Fires instantly on high-confidence prefixes while typing — ZERO network wait!
 */
const INSTANT_GHOST_PATTERNS: Record<string, Array<[RegExp, (m: RegExpMatchArray) => string | null]>> = {
  python: [
    [/^\s*(impo(?:r(?:t)?)?)$/, (m) => `${"import".slice(m[1].length)} sys`],
    [/^\s*import\s+$/, () => "math"],
    [/^\s*from\s+$/, () => "collections import defaultdict"],
    [/^\s*if (__name__?)$/, (m) => ("__name__".startsWith(m[1]) ? `${"__name__".slice(m[1].length)} == "__main__":\n    main()` : null)],
    [/^\s*def (__init__?)$/, (m) => ("__init__".startsWith(m[1]) ? `${"__init__".slice(m[1].length)}(self):\n        ` : null)],
    [/^\s*for\s+([a-zA-Z_]\w*)\s+in\s+(r(?:a(?:n(?:g(?:e)?)?)?)?)$/, (m) => `${"range".slice(m[2].length)}(n):\n    `],
    [/^\s*n\s*=\s*int\((in(?:p(?:u(?:t)?)?)?)$/, (m) => `${"input".slice(m[1].length)}().strip())`],
    [/^\s*arr\s*=\s*list\((ma(?:p)?)$/, (m) => `${"map".slice(m[1].length)}(int, input().split()))`],
    [/^\s*with\s+op\w*$/, () => 'en("data.txt", "r", encoding="utf-8") as f:\n    data = f.read()'],
  ],
  c: [
    [/^\s*#include\s*<(st(?:d(?:i(?:o(?:\.(?:h)?)?)?)?)?)$/, (m) => `${"stdio.h".slice(m[1].length)}>\n\nint main() {\n    \n    return 0;\n}`],
    [/^\s*int\s+main\s*\(\s*$/, () => ") {\n    \n    return 0;\n}"],
    [/^\s*for\s*\(\s*int\s+([a-zA-Z_]\w*)\s*=\s*0\s*;\s*\1\s*<\s*$/, (m) => `n; ${m[1]}++) {\n    \n}`],
  ],
  cpp: [
    [/^\s*#include\s*<(bi(?:t(?:s)?)?)$/, (m) => `${"bits/stdc++.h".slice(m[1].length)}>\nusing namespace std;\n\nint main() {\n    ios::sync_with_stdio(false);\n    cin.tie(nullptr);\n    \n    return 0;\n}`],
    [/^\s*int\s+main\s*\(\s*$/, () => ") {\n    \n    return 0;\n}"],
  ],
  javascript: [
    [/^\s*console\.(lo(?:g)?)$/, (m) => `${"log".slice(m[1].length)}();`],
    [/^\s*document\.(querySe(?:l(?:e(?:c(?:t(?:o(?:r)?)?)?)?)?)?)$/, (m) => `${"querySelector".slice(m[1].length)}("");`],
  ],
  typescript: [
    [/^\s*console\.(lo(?:g)?)$/, (m) => `${"log".slice(m[1].length)}();`],
    [/^\s*export\s+interface\s+([A-Za-z_]\w*)$/, () => " {\n  id: string;\n}"],
  ],
  html: [
    [/^\s*<!(DOC(?:T(?:Y(?:P(?:E)?)?)?)?)$/i, (m) => `${"DOCTYPE".slice(m[1].length)} html>\n<html lang="vi">\n<head>\n  <meta charset="UTF-8" />\n  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n  <title>Trang web</title>\n</head>\n<body>\n  \n</body>\n</html>`],
  ],
  css: [
    [/^\s*display:\s*(fl(?:e(?:x)?)?)$/, (m) => `${"flex".slice(m[1].length)};\n  align-items: center;\n  justify-content: center;`],
    [/^\s*display:\s*(gr(?:i(?:d)?)?)$/, (m) => `${"grid".slice(m[1].length)};\n  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));\n  gap: 16px;`],
  ],
  sql: [
    [/^\s*SELECT\s+\*\s+(FR(?:O(?:M)?)?)$/i, (m) => `${"FROM".slice(m[1].length)} table_name WHERE 1=1;`],
    [/^\s*CREATE\s+(TAB(?:L(?:E)?)?)$/i, (m) => `${"TABLE".slice(m[1].length)} items (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  name TEXT NOT NULL\n);`],
  ],
  java: [
    [/^\s*public\s+static\s+vo\w*$/, () => "id main(String[] args) {\n        \n    }"],
    [/^\s*System\.out\.pr\w*$/, () => 'intln("");'],
  ],
  shell: [
    [/^\s*#!\/bin\/ba\w*$/, () => "sh\nset -euo pipefail\n"],
  ],
};

export function matchInstantLocalGhostText(language: string, prefix: string): string | null {
  const lastLine = prefix.split(/\r?\n/).pop() || "";
  if (lastLine.trim().length < 4) return null;
  const rules = INSTANT_GHOST_PATTERNS[language];
  if (!rules) return null;
  for (const [re, build] of rules) {
    const m = lastLine.match(re);
    if (m) return build(m);
  }
  return null;
}

/**
 * 0ms Prefix-Slice Continuation Cache (true GitHub Copilot trick).
 * If the user keeps typing characters matching the previous AI suggestion,
 * immediately return the remaining suffix in 0ms without calling the API again!
 */
export interface PrefixSliceEntry {
  filePath: string;
  basePrefix: string;
  completion: string;
  usedModel: string;
}

export function matchPrefixSliceCache(
  entry: PrefixSliceEntry | null,
  filePath: string,
  currentPrefix: string
): { completion: string; usedModel: string } | null {
  if (!entry || entry.filePath !== filePath || !entry.completion) return null;
  if (!currentPrefix.startsWith(entry.basePrefix)) return null;
  const typed = currentPrefix.slice(entry.basePrefix.length);
  if (typed.length === 0) {
    return { completion: entry.completion, usedModel: entry.usedModel };
  }
  // Exact character-by-character match while typing along
  if (typed.length < entry.completion.length && entry.completion.startsWith(typed)) {
    return {
      completion: entry.completion.slice(typed.length),
      usedModel: entry.usedModel,
    };
  }
  // Tolerant match ignoring leading spaces/newlines so ghost-text stays visible while user indents/types along!
  const trimmedComp = entry.completion.replace(/^\s+/, "");
  const trimmedTyped = typed.replace(/^\s+/, "");
  if (
    trimmedTyped.length > 0 &&
    trimmedTyped.length < trimmedComp.length &&
    trimmedComp.toLowerCase().startsWith(trimmedTyped.toLowerCase())
  ) {
    return {
      completion: trimmedComp.slice(trimmedTyped.length),
      usedModel: entry.usedModel,
    };
  }
  return null;
}

