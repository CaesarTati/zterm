import React, { useEffect, useMemo, useRef, useState } from "react";
import type * as MonacoType from "monaco-editor";
import { AlertTriangle, RefreshCw, Save, X } from "lucide-react";
import { backend } from "../lib/backend";
import { detectLanguage, ensureMonacoSetup } from "../lib/monaco";

function getEditorSelectionText(editor: MonacoType.editor.IStandaloneCodeEditor): string {
  const model = editor.getModel();
  const selections = editor.getSelections();
  if (!model || !selections || selections.length === 0) return "";
  const eol = model.getEOL();
  const nonEmpty = selections.filter((s) => !s.isEmpty());
  if (nonEmpty.length > 0) {
    return nonEmpty.map((s) => model.getValueInRange(s)).join(eol);
  }
  const lineNumber = selections[0].positionLineNumber;
  return model.getLineContent(lineNumber) + eol;
}

function isEditorNearBottom(editor: MonacoType.editor.IStandaloneCodeEditor): {
  scrollable: boolean;
  atBottom: boolean;
} {
  const maxScrollTop = Math.max(0, editor.getScrollHeight() - editor.getLayoutInfo().height);
  return {
    scrollable: maxScrollTop > 0,
    atBottom: maxScrollTop > 0 && maxScrollTop - editor.getScrollTop() <= 24
  };
}

function suffixKey(segs: string[], depth: number): string {
  if (segs.length === 0) return "/";
  return depth > segs.length ? "/" + segs.join("/") : segs.slice(-depth).join("/");
}

function computeTabPathHints(tabs: OpenTab[]): Map<string, string> {
  const hints = new Map<string, string>();
  const byName = new Map<string, OpenTab[]>();

  for (const tab of tabs) {
    const group = byName.get(tab.name);
    if (group) {
      group.push(tab);
    } else {
      byName.set(tab.name, [tab]);
    }
  }

  for (const group of byName.values()) {
    if (group.length <= 1) continue;

    const items = group.map((tab) => {
      const parts = tab.path.split("/").filter(Boolean);
      return { tab, segs: parts.slice(0, -1) };
    });
    const maxSegs = items.reduce((max, item) => Math.max(max, item.segs.length), 0);

    const candidates = items.map(({ tab, segs }) => {
      let chosenDepth = maxSegs + 1;
      for (let d = 1; d <= maxSegs + 1; d++) {
        const key = suffixKey(segs, d);
        const hasDup = items.some((other) => other.tab.path !== tab.path && suffixKey(other.segs, d) === key);
        if (!hasDup) {
          chosenDepth = d;
          break;
        }
      }

      const fullUnique = suffixKey(segs, chosenDepth);
      const compact =
        segs.length === 0
          ? "/"
          : chosenDepth > segs.length
          ? "/" + segs.join("/")
          : chosenDepth <= 2
          ? segs.slice(-chosenDepth).join("/")
          : `${segs[segs.length - chosenDepth]}/…/${segs[segs.length - 1]}`;

      return { path: tab.path, fullUnique, compact };
    });

    const compactCounts = new Map<string, number>();
    for (const c of candidates) {
      compactCounts.set(c.compact, (compactCounts.get(c.compact) ?? 0) + 1);
    }

    for (const c of candidates) {
      hints.set(c.path, (compactCounts.get(c.compact) ?? 0) > 1 ? c.fullUnique : c.compact);
    }
  }

  return hints;
}

export interface OpenTab {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  size: number;
  remoteModTime?: number;
  remoteChanged?: boolean;
  remoteDeleted?: boolean;
  truncated: boolean;
  isBinary: boolean;
  loading?: boolean;
  saving?: boolean;
  preview?: boolean;
}

interface EditorPaneProps {
  connId: string | null;
  tabs: OpenTab[];
  activePath: string | null;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onPinTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveTab: (path: string) => void;
  onReloadTab: (path: string) => void;
  onTailFollowChange?: (following: boolean) => void;
}

export const EditorPane: React.FC<EditorPaneProps> = ({
  connId,
  tabs,
  activePath,
  onSelectTab,
  onCloseTab,
  onPinTab,
  onChangeContent,
  onSaveTab,
  onReloadTab,
  onTailFollowChange
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MonacoType.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, MonacoType.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, MonacoType.editor.ICodeEditorViewState>>(new Map());
  const renderedPathRef = useRef<string | null>(null);
  const restoringViewRef = useRef(false);
  const [tailFollowing, setTailFollowing] = useState(false);
  const tailFollowingRef = useRef(false);
  const activePathRef = useRef<string | null>(activePath);
  const activeTabRef = useRef<OpenTab | null>(null);
  const onChangeRef = useRef(onChangeContent);
  const onSaveRef = useRef(onSaveTab);
  const onTailFollowChangeRef = useRef(onTailFollowChange);
  const suppressChangeRef = useRef(false);

  const activeTab = tabs.find((t) => t.path === activePath) ?? null;

  activePathRef.current = activePath;
  activeTabRef.current = activeTab;
  onChangeRef.current = onChangeContent;
  onSaveRef.current = onSaveTab;
  onTailFollowChangeRef.current = onTailFollowChange;

  const isDirty = (tab: OpenTab) => !tab.truncated && !tab.isBinary && tab.content !== tab.savedContent;

  const syncTailFollowState = (tab: OpenTab | null) => {
    const editor = editorRef.current;
    const next =
      !!editor &&
      !!tab &&
      !tab.loading &&
      !tab.isBinary &&
      !isDirty(tab) &&
      !!containerRef.current &&
      containerRef.current.offsetParent !== null &&
      isEditorNearBottom(editor).atBottom;
    if (tailFollowingRef.current !== next) {
      tailFollowingRef.current = next;
      setTailFollowing(next);
      onTailFollowChangeRef.current?.(next);
    }
  };

  const saveRenderedViewState = () => {
    const editor = editorRef.current;
    const path = renderedPathRef.current;
    if (
      restoringViewRef.current ||
      !editor ||
      !path ||
      !editor.getModel() ||
      !containerRef.current ||
      containerRef.current.offsetParent === null
    ) {
      return;
    }
    const vs = editor.saveViewState();
    if (vs) {
      viewStatesRef.current.set(path, vs);
    }
  };

  useEffect(() => {
    const monaco = ensureMonacoSetup();
    const hostEl = containerRef.current;
    if (!hostEl) return;

    const editor = monaco.editor.create(hostEl, {
      theme: "zterm-dark",
      automaticLayout: true,
      minimap: { enabled: true },
      fontSize: 13,
      fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
      scrollBeyondLastLine: false,
      tabSize: 2,
      renderWhitespace: "selection",
      wordWrap: "off"
    });
    editorRef.current = editor;

    const sub = editor.onDidChangeModelContent(() => {
      if (suppressChangeRef.current) return;
      const p = activePathRef.current;
      if (!p) return;
      onChangeRef.current(p, editor.getValue());
    });
    const scrollSub = editor.onDidScrollChange(() => {
      if (restoringViewRef.current) return;
      saveRenderedViewState();
      syncTailFollowState(activeTabRef.current);
    });
    const cursorSub = editor.onDidChangeCursorSelection(saveRenderedViewState);

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const p = activePathRef.current;
      if (p) {
        onSaveRef.current(p);
      }
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyC, () => {
      const text = getEditorSelectionText(editor);
      if (text) {
        backend.clipboardSetText(text).catch(() => {});
      }
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyX, () => {
      const text = getEditorSelectionText(editor);
      if (text) {
        backend.clipboardSetText(text).catch(() => {});
      }
      if (editor.getOption(monaco.editor.EditorOption.readOnly)) return;
      const model = editor.getModel();
      const selections = editor.getSelections();
      if (!model || !selections || selections.length === 0) return;
      const nonEmpty = selections.filter((s) => !s.isEmpty());
      const edits =
        nonEmpty.length > 0
          ? nonEmpty.map((s) => ({ range: s, text: "" }))
          : (() => {
              const line = selections[0].positionLineNumber;
              if (line < model.getLineCount()) {
                return [{ range: new monaco.Range(line, 1, line + 1, 1), text: "" }];
              }
              if (line > 1) {
                return [
                  {
                    range: new monaco.Range(line - 1, model.getLineMaxColumn(line - 1), line, model.getLineMaxColumn(line)),
                    text: ""
                  }
                ];
              }
              return [{ range: new monaco.Range(1, 1, 1, model.getLineMaxColumn(1)), text: "" }];
            })();
      editor.pushUndoStop();
      editor.executeEdits("zterm-cut", edits);
      editor.pushUndoStop();
    });

    const handleDomCopy = (e: ClipboardEvent) => {
      const text = getEditorSelectionText(editor);
      if (!text) return;
      e.clipboardData?.setData("text/plain", text);
      backend.clipboardSetText(text).catch(() => {});
    };
    hostEl.addEventListener("copy", handleDomCopy);

    return () => {
      hostEl.removeEventListener("copy", handleDomCopy);
      sub.dispose();
      scrollSub.dispose();
      cursorSub.dispose();
      editor.dispose();
      for (const m of modelsRef.current.values()) {
        m.dispose();
      }
      modelsRef.current.clear();
      viewStatesRef.current.clear();
      renderedPathRef.current = null;
      editorRef.current = null;
    };
  }, []);

  useEffect(() => {
    viewStatesRef.current.clear();
    renderedPathRef.current = null;
    syncTailFollowState(null);
  }, [connId]);

  useEffect(() => {
    const monaco = ensureMonacoSetup();
    const editor = editorRef.current;
    if (!editor) return;

    const currentPaths = new Set(tabs.map((t) => t.path));
    for (const [p, model] of modelsRef.current.entries()) {
      if (!currentPaths.has(p)) {
        model.dispose();
        modelsRef.current.delete(p);
      }
    }

    if (!activeTab || activeTab.isBinary || activeTab.loading) {
      saveRenderedViewState();
      renderedPathRef.current = null;
      restoringViewRef.current = true;
      editor.setModel(null);
      restoringViewRef.current = false;
      syncTailFollowState(null);
      return;
    }

    if (renderedPathRef.current && renderedPathRef.current !== activeTab.path) {
      saveRenderedViewState();
    }

    let model = modelsRef.current.get(activeTab.path);
    const lang = detectLanguage(activeTab.path);
    if (!model) {
      const uri = monaco.Uri.parse(`inmemory://sftp${activeTab.path}`);
      model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(activeTab.content, lang, uri);
      modelsRef.current.set(activeTab.path, model);
    } else {
      if (model.getValue() !== activeTab.content) {
        const isCurrentModel = editor.getModel() === model;
        const wasAtBottom = isCurrentModel ? isEditorNearBottom(editor).atBottom : false;
        const prevPos = isCurrentModel ? editor.getPosition() : null;
        const prevScrollTop = isCurrentModel ? editor.getScrollTop() : 0;
        if (isCurrentModel) {
          restoringViewRef.current = true;
          suppressChangeRef.current = true;
          model.setValue(activeTab.content);
          if (wasAtBottom) {
            const nextMaxScrollTop = Math.max(0, editor.getScrollHeight() - editor.getLayoutInfo().height);
            editor.setScrollTop(nextMaxScrollTop);
          } else {
            if (prevPos) editor.setPosition(prevPos);
            editor.setScrollTop(prevScrollTop);
          }
          suppressChangeRef.current = false;
          restoringViewRef.current = false;
          saveRenderedViewState();
        } else {
          suppressChangeRef.current = true;
          model.setValue(activeTab.content);
          suppressChangeRef.current = false;
        }
      }
      if (model.getLanguageId() !== lang) {
        monaco.editor.setModelLanguage(model, lang);
      }
    }

    if (editor.getModel() !== model) {
      restoringViewRef.current = true;
      suppressChangeRef.current = true;
      editor.setModel(model);
      renderedPathRef.current = activeTab.path;
      editor.layout();
      const savedViewState = viewStatesRef.current.get(activeTab.path);
      if (savedViewState) {
        editor.restoreViewState(savedViewState);
      }
      suppressChangeRef.current = false;
      restoringViewRef.current = false;
    }
    editor.updateOptions({
      readOnly: activeTab.truncated || activeTab.isBinary
    });
    syncTailFollowState(activeTab);
  }, [tabs, activeTab]);

  const tabPathHints = useMemo(() => computeTabPathHints(tabs), [tabs]);

  return (
    <div className="editor-pane">
      <div className="tab-bar">
        {tabs.map((tab) => {
          const dirty = isDirty(tab);
          const isActive = tab.path === activePath;
          const pathHint = tabPathHints.get(tab.path);
          return (
            <div
              key={tab.path}
              className={`tab-item ${isActive ? "active" : ""} ${tab.preview ? "preview" : ""}`}
              title={tab.path}
              onClick={() => onSelectTab(tab.path)}
              onDoubleClick={() => {
                if (tab.preview) onPinTab(tab.path);
              }}
            >
              <span className="tab-name">{tab.name}</span>
              {pathHint && <span className="tab-path-hint">{pathHint}</span>}
              {dirty && <span className="dirty-dot" title="Unsaved changes">●</span>}
              <button
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.path);
                }}
                title="Close tab"
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>

      {activeTab && (
        <div className="editor-toolbar">
          <span className="editor-path" title={activeTab.path}>
            {activeTab.path}
          </span>
          <div className="editor-toolbar-right">
            {tailFollowing && (
              <span className="badge badge-tail" title="Scrolled to bottom: automatically following remote file updates">
                ● Tail
              </span>
            )}
            <span className="badge">{detectLanguage(activeTab.path)}</span>
            <span className="badge">{(activeTab.size / 1024).toFixed(1)} KB</span>
            <button
              className="btn btn-sm"
              onClick={() => onReloadTab(activeTab.path)}
              disabled={activeTab.loading}
              title="Reload from remote"
            >
              <RefreshCw size={13} /> Reload
            </button>
            <button
              className="btn btn-sm btn-primary"
              onClick={() => onSaveTab(activeTab.path)}
              disabled={activeTab.truncated || activeTab.isBinary || activeTab.saving || !isDirty(activeTab)}
              title="Save to remote (Ctrl+S)"
            >
              <Save size={13} /> {activeTab.saving ? "Saving..." : "Save"}
            </button>
          </div>
        </div>
      )}

      {activeTab?.remoteDeleted && (
        <div className="banner-warn">
          <AlertTriangle size={14} />
          <span>Remote file no longer exists on the server. Press Ctrl+S to recreate it, or close this tab.</span>
        </div>
      )}

      {activeTab?.remoteChanged && (
        <div className="banner-warn">
          <AlertTriangle size={14} />
          <span style={{ flex: 1 }}>Remote file changed on the server while you have unsaved local edits.</span>
          <button className="btn btn-sm" onClick={() => onReloadTab(activeTab.path)}>
            <RefreshCw size={12} /> Reload Remote
          </button>
        </div>
      )}

      {activeTab?.truncated && (
        <div className="banner-warn">
          <AlertTriangle size={14} />
          <span>
            File is larger than 2 MiB ({(activeTab.size / (1024 * 1024)).toFixed(2)} MiB). Showing tail in read-only mode to prevent accidental truncation.
          </span>
        </div>
      )}

      <div className="editor-body">
        <div
          ref={containerRef}
          className="monaco-host"
          style={{ display: activeTab && !activeTab.isBinary && !activeTab.loading ? "block" : "none" }}
        />
        {!activeTab && (
          <div className="empty-state">
            Click any file in the SFTP Explorer to view or edit it with Monaco Editor (Ctrl+S saves back over SFTP).
          </div>
        )}
        {activeTab?.loading && <div className="empty-state">Loading {activeTab.path}...</div>}
        {activeTab?.isBinary && (
          <div className="empty-state">
            Binary file ({(activeTab.size / 1024).toFixed(1)} KB) cannot be displayed in the text editor.
          </div>
        )}
      </div>
    </div>
  );
};
