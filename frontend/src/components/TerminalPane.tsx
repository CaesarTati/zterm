import React, { useEffect, useRef } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { Plus, Terminal as TermIcon, X } from "lucide-react";
import { backend } from "../lib/backend";

export interface TermTab {
  termId: string;
  title: string;
  exited?: boolean;
}

interface TerminalPaneProps {
  connId: string | null;
  terms: TermTab[];
  activeTermId: string | null;
  onNewTerminal: () => void;
  onSelectTerminal: (termId: string) => void;
  onCloseTerminal: (termId: string) => void;
  onTerminalExited: (termId: string) => void;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

const SingleTerminal: React.FC<{
  termId: string;
  visible: boolean;
  onExited: (termId: string) => void;
}> = ({ termId, visible, onExited }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'SF Mono', Menlo, Monaco, Consolas, 'Cascadia Mono', 'Courier New', monospace",
      scrollback: 5000,
      theme: {
        background: "#141417",
        foreground: "#e4e4e7",
        cursor: "#60a5fa",
        cursorAccent: "#141417",
        selectionBackground: "#264f78",
        black: "#27272a",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e4e4e7",
        brightBlack: "#71717a",
        brightRed: "#fca5a5",
        brightGreen: "#86efac",
        brightYellow: "#fde047",
        brightBlue: "#93c5fd",
        brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9",
        brightWhite: "#fafafa"
      }
    });
    const fitAddon = new FitAddon();
    const linksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(linksAddon);
    term.open(el);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === "keydown" && ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
        if (ev.code === "KeyC" && term.hasSelection()) {
          ev.preventDefault();
          backend.clipboardSetText(term.getSelection()).catch(() => {});
          return false;
        }
        if (ev.code === "KeyV") {
          ev.preventDefault();
          backend
            .clipboardGetText()
            .then((txt) => {
              if (txt) term.paste(txt);
            })
            .catch(() => {});
          return false;
        }
      }
      if (ev.type === "keydown" && ev.ctrlKey && !ev.altKey) {
        if (!ev.shiftKey && ev.code === "KeyC" && term.hasSelection()) {
          ev.preventDefault();
          backend.clipboardSetText(term.getSelection()).catch(() => {});
          return false;
        }
        if (!ev.shiftKey && ev.code === "KeyV") {
          return false;
        }
        if (ev.shiftKey && ev.code === "KeyV") {
          ev.preventDefault();
          backend
            .clipboardGetText()
            .then((txt) => {
              if (txt) term.paste(txt);
            })
            .catch(() => {});
          return false;
        }
      }
      return true;
    });

    const dataDispose = term.onData((data) => {
      backend.writeTerminal(termId, data).catch(() => {});
    });

    const unsubData = backend.eventsOn(`term:data:${termId}`, (payload) => {
      if (typeof payload === "string" && payload.length > 0) {
        term.write(base64ToBytes(payload));
      }
    });

    const unsubExit = backend.eventsOn(`term:exit:${termId}`, (reason) => {
      term.writeln(`\r\n\x1b[33m[Process exited${reason ? `: ${String(reason)}` : ""}]\x1b[0m`);
      onExited(termId);
    });

    let resizeTimer: number | undefined;
    const syncSize = () => {
      try {
        fitAddon.fit();
        backend.resizeTerminal(termId, term.cols, term.rows).catch(() => {});
      } catch {
        // ignore resize errors when hidden
      }
    };

    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(syncSize, 60);
    });
    observer.observe(el);

    syncSize();
    term.focus();

    return () => {
      window.clearTimeout(resizeTimer);
      observer.disconnect();
      unsubData();
      unsubExit();
      dataDispose.dispose();
      term.dispose();
      fitRef.current = null;
      termRef.current = null;
    };
  }, [termId, onExited]);

  useEffect(() => {
    if (visible && fitRef.current && termRef.current) {
      fitRef.current.fit();
      backend.resizeTerminal(termId, termRef.current.cols, termRef.current.rows).catch(() => {});
      termRef.current.focus();
    }
  }, [visible, termId]);

  return (
    <div
      ref={hostRef}
      className="xterm-host"
      style={{ display: visible ? "block" : "none" }}
      onContextMenu={(e) => {
        e.preventDefault();
        backend
          .clipboardGetText()
          .then((txt) => {
            if (txt) termRef.current?.paste(txt);
          })
          .catch(() => {});
      }}
    />
  );
};

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  connId,
  terms,
  activeTermId,
  onNewTerminal,
  onSelectTerminal,
  onCloseTerminal,
  onTerminalExited
}) => {
  return (
    <div className="terminal-pane">
      <div className="term-header">
        <div className="term-tabs">
          {terms.map((t) => (
            <div
              key={t.termId}
              className={`term-tab ${t.termId === activeTermId ? "active" : ""}`}
              onClick={() => onSelectTerminal(t.termId)}
            >
              <TermIcon size={12} />
              <span>
                {t.title}
                {t.exited ? " (exited)" : ""}
              </span>
              <button
                className="tab-close"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTerminal(t.termId);
                }}
                title="Close terminal"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
        <button className="btn btn-sm" disabled={!connId} onClick={onNewTerminal} title="New SSH Terminal">
          <Plus size={13} /> Terminal
        </button>
      </div>
      <div className="term-body">
        {terms.length === 0 ? (
          <div className="empty-state">
            {connId ? "Click '+ Terminal' to open an interactive shell." : "Connect to a host to open an SSH terminal."}
          </div>
        ) : (
          terms.map((t) => (
            <SingleTerminal
              key={t.termId}
              termId={t.termId}
              visible={t.termId === activeTermId}
              onExited={onTerminalExited}
            />
          ))
        )}
      </div>
    </div>
  );
};
