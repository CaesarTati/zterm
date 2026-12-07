import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

let configured = false;

export function ensureMonacoSetup(): typeof monaco {
  if (!configured) {
    (self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
      getWorker(_moduleId: string, label: string) {
        if (label === "json") {
          return new jsonWorker();
        }
        if (label === "css" || label === "scss" || label === "less") {
          return new cssWorker();
        }
        if (label === "html" || label === "handlebars" || label === "razor") {
          return new htmlWorker();
        }
        if (label === "typescript" || label === "javascript") {
          return new tsWorker();
        }
        return new editorWorker();
      }
    };
    monaco.editor.defineTheme("zterm-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {
        "editor.background": "#141417",
        "editorGutter.background": "#141417",
        "editorLineNumber.foreground": "#52525b",
        "editorLineNumber.activeForeground": "#a1a1aa",
        "editor.lineHighlightBackground": "#1c1c21",
        "editor.selectionBackground": "#264f78",
        "scrollbarSlider.background": "#ffffff24",
        "scrollbarSlider.hoverBackground": "#ffffff42",
        "scrollbarSlider.activeBackground": "#ffffff55"
      }
    });
    configured = true;
  }
  return monaco;
}

const EXT_LANG_MAP: Record<string, string> = {
  java: "java",
  go: "go",
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  xml: "xml",
  pom: "xml",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  less: "less",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  py: "python",
  sql: "sql",
  md: "markdown",
  markdown: "markdown",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  env: "ini",
  toml: "ini",
  lua: "lua",
  proto: "protobuf",
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  dockerfile: "dockerfile",
  log: "plaintext",
  txt: "plaintext"
};

export function detectLanguage(filePath: string): string {
  const base = filePath.split("/").pop()?.toLowerCase() ?? "";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "shell";
  const idx = base.lastIndexOf(".");
  if (idx < 0) return "plaintext";
  const ext = base.slice(idx + 1);
  return EXT_LANG_MAP[ext] ?? "plaintext";
}
