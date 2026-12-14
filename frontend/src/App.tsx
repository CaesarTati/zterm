import React, { useCallback, useEffect, useRef, useState } from "react";
import { Pencil, Plug, Plus, Trash2, Unplug } from "lucide-react";
import { backend, HostConfig } from "./lib/backend";
import { FileTree } from "./components/FileTree";
import { EditorPane, OpenTab } from "./components/EditorPane";
import { TerminalPane, TermTab } from "./components/TerminalPane";
import { HostModal } from "./components/HostModal";

export const App: React.FC = () => {
  const [hosts, setHosts] = useState<HostConfig[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string>("");
  const [connId, setConnId] = useState<string | null>(null);
  const [connectedHostKey, setConnectedHostKey] = useState<string | null>(null);
  const [connectedLabel, setConnectedLabel] = useState<string>("");
  const [connecting, setConnecting] = useState(false);
  const [rootPath, setRootPath] = useState<string>("/");

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [tailFollowing, setTailFollowing] = useState(false);
  const workspaceReadyRef = useRef(false);
  const tabsRef = useRef<OpenTab[]>([]);
  tabsRef.current = tabs;

  const [terms, setTerms] = useState<TermTab[]>([]);
  const [activeTermId, setActiveTermId] = useState<string | null>(null);
  const termCounterRef = useRef(1);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostConfig | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [sidebarWidth, setSidebarWidth] = useState(280);
  const [termHeight, setTermHeight] = useState(300);

  const refreshHosts = useCallback(async (preferId?: string) => {
    try {
      const [listRes, lastHostId] = await Promise.all([
        backend.listSavedHosts(),
        backend.getLastHostID().catch(() => "")
      ]);
      const list = listRes ?? [];
      setHosts(list);
      setSelectedHostId((prev) => {
        if (preferId && list.some((h) => h.id === preferId)) return preferId;
        if (prev && list.some((h) => h.id === prev)) return prev;
        if (lastHostId && list.some((h) => h.id === lastHostId)) return lastHostId;
        return list[0]?.id ?? "";
      });
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    refreshHosts();
  }, [refreshHosts]);

  const selectedHost = hosts.find((h) => h.id === selectedHostId) ?? null;

  const openNewTerminalForConn = useCallback(async (targetConnId: string) => {
    const termId = await backend.openTerminal(targetConnId, 100, 28);
    const num = termCounterRef.current++;
    setTerms((prev) => [...prev, { termId, title: `bash-${num}` }]);
    setActiveTermId(termId);
    return termId;
  }, []);

  const connectWithHost = async (cfg: HostConfig) => {
    setConnecting(true);
    setStatusError(null);
    workspaceReadyRef.current = false;
    setConnectedHostKey(null);
    try {
      if (connId) {
        await backend.disconnect(connId);
        setConnId(null);
        setTerms([]);
        setActiveTermId(null);
        setTabs([]);
        setActiveFilePath(null);
      }
      const res = await backend.connect(cfg);
      backend.saveLastHostID(cfg.id).catch(() => {});
      setSelectedHostId(cfg.id);
      const hostKey = `${cfg.user}@${cfg.host}:${cfg.port}`;
      const ws = await backend.getHostWorkspace(hostKey).catch(() => null);

      termCounterRef.current = 1;
      setConnId(res.connId);
      setConnectedLabel(hostKey);
      setRootPath(ws?.rootPath || res.homeDir || "/");

      const restoredTabs: OpenTab[] = [];
      if (ws?.openFiles?.length) {
        const results = await Promise.allSettled(
          ws.openFiles.map((filePath) => backend.readFile(res.connId, filePath, 0))
        );
        for (let i = 0; i < ws.openFiles.length; i++) {
          const r = results[i];
          if (r.status === "fulfilled") {
            const p = ws.openFiles[i];
            const name = p.split("/").pop() || p;
            restoredTabs.push({
              path: p,
              name,
              content: r.value.content,
              savedContent: r.value.content,
              size: r.value.size,
              remoteModTime: r.value.modTime,
              remoteChanged: false,
              remoteDeleted: false,
              truncated: r.value.truncated,
              isBinary: r.value.isBinary,
              loading: false
            });
          }
        }
      }

      const nextActive =
        ws?.activeFile && restoredTabs.some((t) => t.path === ws.activeFile)
          ? ws.activeFile
          : restoredTabs.length > 0
          ? restoredTabs[restoredTabs.length - 1].path
          : null;

      workspaceReadyRef.current = true;
      setConnectedHostKey(hostKey);
      setTabs(restoredTabs);
      setActiveFilePath(nextActive);

      await openNewTerminalForConn(res.connId);
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e));
    } finally {
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    if (!connId) return;
    workspaceReadyRef.current = false;
    setConnectedHostKey(null);
    try {
      await backend.disconnect(connId);
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e));
    } finally {
      setConnId(null);
      setConnectedLabel("");
      setTerms([]);
      setActiveTermId(null);
      setTabs([]);
      setActiveFilePath(null);
    }
  };

  useEffect(() => {
    if (!connId || !connectedHostKey || !workspaceReadyRef.current) return;
    const pinnedTabs = tabs.filter((t) => !t.preview);
    backend
      .saveHostWorkspace(connectedHostKey, {
        openFiles: pinnedTabs.map((t) => t.path),
        activeFile: pinnedTabs.some((t) => t.path === activeFilePath) ? activeFilePath ?? "" : "",
        rootPath
      })
      .catch(() => {});
  }, [connId, connectedHostKey, tabs, activeFilePath, rootPath]);

  const handleSaveHost = async (cfg: HostConfig, connectAfterSave: boolean) => {
    const saved = await backend.saveHost(cfg);
    await refreshHosts(saved.id);
    if (connectAfterSave) {
      await connectWithHost(saved);
    }
  };

  const handleDeleteSelectedHost = async () => {
    if (!selectedHost || selectedHost.source !== "saved") return;
    try {
      await backend.deleteHost(selectedHost.id);
      await refreshHosts();
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : String(e));
    }
  };

  const loadFileIntoTab = useCallback(
    async (filePath: string, preview = false) => {
      if (!connId) return;
      const name = filePath.split("/").pop() || filePath;
      setTabs((prev) => {
        const exists = prev.some((t) => t.path === filePath);
        if (exists) {
          return prev.map((t) => (t.path === filePath ? { ...t, loading: true } : t));
        }
        const nextTab: OpenTab = {
          path: filePath,
          name,
          content: "",
          savedContent: "",
          size: 0,
          truncated: false,
          isBinary: false,
          loading: true,
          preview
        };
        if (preview) {
          const previewIdx = prev.findIndex((t) => t.preview);
          if (previewIdx !== -1) {
            return prev.map((t, idx) => (idx === previewIdx ? nextTab : t));
          }
        }
        return [...prev, nextTab];
      });
      setActiveFilePath(filePath);
      try {
        const res = await backend.readFile(connId, filePath, 0);
        setTabs((prev) =>
          prev.map((t) =>
            t.path === filePath
              ? {
                  ...t,
                  content: res.content,
                  savedContent: res.content,
                  size: res.size,
                  remoteModTime: res.modTime,
                  remoteChanged: false,
                  remoteDeleted: false,
                  truncated: res.truncated,
                  isBinary: res.isBinary,
                  loading: false
                }
              : t
          )
        );
      } catch (e) {
        setStatusError(e instanceof Error ? e.message : String(e));
        setTabs((prev) => prev.filter((t) => t.path !== filePath));
      }
    },
    [connId]
  );

  const handleOpenFile = useCallback(
    (filePath: string, options?: { preview?: boolean }) => {
      const preview = options?.preview ?? false;
      const existing = tabsRef.current.find((t) => t.path === filePath);
      if (existing) {
        if (!preview && existing.preview) {
          setTabs((prev) => prev.map((t) => (t.path === filePath ? { ...t, preview: false } : t)));
        }
        setActiveFilePath(filePath);
        return;
      }
      loadFileIntoTab(filePath, preview);
    },
    [loadFileIntoTab]
  );

  const handlePinTab = useCallback((filePath: string) => {
    setTabs((prev) => prev.map((t) => (t.path === filePath && t.preview ? { ...t, preview: false } : t)));
  }, []);

  const handleSaveTab = useCallback(
    async (filePath: string) => {
      if (!connId) return;
      const tab = tabs.find((t) => t.path === filePath);
      if (!tab || tab.truncated || tab.isBinary) return;
      setTabs((prev) => prev.map((t) => (t.path === filePath ? { ...t, saving: true } : t)));
      try {
        await backend.writeFile(connId, filePath, tab.content);
        const st = await backend.statFile(connId, filePath).catch(() => null);
        setTabs((prev) =>
          prev.map((t) =>
            t.path === filePath
              ? {
                  ...t,
                  savedContent: t.content,
                  size: st?.exists ? st.size : new Blob([t.content]).size,
                  remoteModTime: st?.exists ? st.modTime : t.remoteModTime,
                  remoteChanged: false,
                  remoteDeleted: false,
                  saving: false
                }
              : t
          )
        );
      } catch (e) {
        setStatusError(e instanceof Error ? e.message : String(e));
        setTabs((prev) => prev.map((t) => (t.path === filePath ? { ...t, saving: false } : t)));
      }
    },
    [connId, tabs]
  );

  useEffect(() => {
    if (!connId || !activeFilePath) {
      setTailFollowing(false);
      return;
    }
    let cancelled = false;
    let inFlight = false;

    const checkActiveFile = async () => {
      if (cancelled || inFlight) return;
      const tab = tabsRef.current.find((t) => t.path === activeFilePath);
      if (!tab || tab.loading || tab.saving) return;

      inFlight = true;
      try {
        const st = await backend.statFile(connId, tab.path);
        if (cancelled) return;

        if (!st.exists) {
          setTabs((prev) =>
            prev.map((t) => (t.path === tab.path && !t.remoteDeleted ? { ...t, remoteDeleted: true } : t))
          );
          return;
        }

        const latestTab = tabsRef.current.find((t) => t.path === tab.path);
        if (!latestTab || latestTab.loading || latestTab.saving) return;

        const changed =
          latestTab.remoteModTime !== undefined &&
          (st.modTime !== latestTab.remoteModTime || st.size !== latestTab.size);

        if (!changed) {
          if (latestTab.remoteDeleted) {
            setTabs((prev) =>
              prev.map((t) => (t.path === tab.path ? { ...t, remoteDeleted: false } : t))
            );
          }
          return;
        }

        const isDirty =
          !latestTab.truncated && !latestTab.isBinary && latestTab.content !== latestTab.savedContent;
        if (isDirty) {
          setTabs((prev) =>
            prev.map((t) =>
              t.path === tab.path ? { ...t, remoteChanged: true, remoteDeleted: false } : t
            )
          );
          return;
        }

        const res = await backend.readFile(connId, tab.path, 0);
        if (cancelled) return;
        setTabs((prev) =>
          prev.map((t) => {
            if (t.path !== tab.path) return t;
            const stillClean = t.truncated || t.isBinary || t.content === t.savedContent;
            if (!stillClean) {
              return { ...t, remoteChanged: true, remoteDeleted: false };
            }
            return {
              ...t,
              content: res.content,
              savedContent: res.content,
              size: res.size,
              remoteModTime: res.modTime,
              remoteChanged: false,
              remoteDeleted: false,
              truncated: res.truncated,
              isBinary: res.isBinary
            };
          })
        );
      } catch {
        // ignore transient stat/read errors during background polling
      } finally {
        inFlight = false;
      }
    };

    checkActiveFile();
    const pollMs = tailFollowing ? 1000 : 2500;
    const timer = window.setInterval(checkActiveFile, pollMs);
    window.addEventListener("focus", checkActiveFile);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", checkActiveFile);
    };
  }, [connId, activeFilePath, tailFollowing]);

  const handleCloseTab = (filePath: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.path !== filePath);
      if (activeFilePath === filePath) {
        setActiveFilePath(next.length > 0 ? next[next.length - 1].path : null);
      }
      return next;
    });
  };

  const handleCloseTerminal = async (termId: string) => {
    try {
      await backend.closeTerminal(termId);
    } catch {
      // ignore
    }
    setTerms((prev) => {
      const next = prev.filter((t) => t.termId !== termId);
      if (activeTermId === termId) {
        setActiveTermId(next.length > 0 ? next[next.length - 1].termId : null);
      }
      return next;
    });
  };

  const handleCdTerminal = (dirPath: string) => {
    if (!activeTermId) return;
    const escaped = dirPath.replace(/'/g, `'\\''`);
    backend.writeTerminal(activeTermId, `cd '${escaped}'\n`).catch((e) => {
      setStatusError(e instanceof Error ? e.message : String(e));
    });
  };

  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(180, Math.min(600, startW + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startTermDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = termHeight;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(140, Math.min(window.innerHeight - 200, startH - (ev.clientY - startY)));
      setTermHeight(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">zterm</span>
          <select
            className="host-select"
            value={selectedHostId}
            onChange={(e) => setSelectedHostId(e.target.value)}
            disabled={connecting}
          >
            {hosts.length === 0 && <option value="">No saved hosts</option>}
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.source === "ssh_config" ? "[SSH Config] " : "[Saved] "}
                {h.name} ({h.user}@{h.host}:{h.port})
              </option>
            ))}
          </select>
          {!connId ? (
            <button
              className="btn btn-primary"
              disabled={!selectedHost || connecting}
              onClick={() => selectedHost && connectWithHost(selectedHost)}
            >
              <Plug size={14} /> {connecting ? "Connecting..." : "Connect"}
            </button>
          ) : (
            <button className="btn btn-danger" onClick={handleDisconnect}>
              <Unplug size={14} /> Disconnect
            </button>
          )}
          <button
            className="btn"
            onClick={() => {
              setEditingHost(null);
              setModalOpen(true);
            }}
          >
            <Plus size={14} /> New Host
          </button>
          <button
            className="icon-btn"
            disabled={!selectedHost}
            onClick={() => {
              if (selectedHost) {
                setEditingHost(selectedHost);
                setModalOpen(true);
              }
            }}
            title={selectedHost?.source === "ssh_config" ? "Save editable copy of host" : "Edit host"}
          >
            <Pencil size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!selectedHost || selectedHost.source !== "saved"}
            onClick={handleDeleteSelectedHost}
            title="Delete saved host"
          >
            <Trash2 size={14} />
          </button>
        </div>
        <div className="topbar-right">
          {connId ? (
            <span className="conn-badge online">● {connectedLabel}</span>
          ) : (
            <span className="conn-badge offline">○ Disconnected</span>
          )}
        </div>
      </header>

      {statusError && (
        <div className="error-toast">
          <span>{statusError}</span>
          <button className="icon-btn" onClick={() => setStatusError(null)}>
            ×
          </button>
        </div>
      )}

      <div className="workspace">
        <div className="sidebar-wrap" style={{ width: sidebarWidth }}>
          <FileTree
            connId={connId}
            rootPath={rootPath}
            activeFilePath={activeFilePath}
            onRootPathChange={setRootPath}
            onOpenFile={handleOpenFile}
            onCdTerminal={handleCdTerminal}
            onError={setStatusError}
          />
        </div>
        <div className="splitter-v" onMouseDown={startSidebarDrag} />
        <div className="main-right">
          <div className="editor-wrap">
            <EditorPane
              connId={connId}
              tabs={tabs}
              activePath={activeFilePath}
              onSelectTab={setActiveFilePath}
              onCloseTab={handleCloseTab}
              onPinTab={handlePinTab}
              onChangeContent={(p, content) =>
                setTabs((prev) => prev.map((t) => (t.path === p ? { ...t, content, preview: false } : t)))
              }
              onSaveTab={handleSaveTab}
              onReloadTab={loadFileIntoTab}
              onTailFollowChange={setTailFollowing}
            />
          </div>
          <div className="splitter-h" onMouseDown={startTermDrag} />
          <div className="terminal-wrap" style={{ height: termHeight }}>
            <TerminalPane
              connId={connId}
              terms={terms}
              activeTermId={activeTermId}
              onNewTerminal={() => connId && openNewTerminalForConn(connId)}
              onSelectTerminal={setActiveTermId}
              onCloseTerminal={handleCloseTerminal}
              onTerminalExited={(tid) =>
                setTerms((prev) => prev.map((t) => (t.termId === tid ? { ...t, exited: true } : t)))
              }
            />
          </div>
        </div>
      </div>

      <HostModal
        open={modalOpen}
        initialHost={editingHost}
        onClose={() => setModalOpen(false)}
        onSave={handleSaveHost}
      />
    </div>
  );
};
