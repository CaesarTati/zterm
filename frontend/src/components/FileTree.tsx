import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  CornerLeftUp,
  Download,
  File,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  RefreshCw,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import { backend, FileEntry, UploadProgress } from "../lib/backend";

interface FileTreeProps {
  connId: string | null;
  rootPath: string;
  activeFilePath: string | null;
  onRootPathChange: (nextPath: string) => void;
  onOpenFile: (path: string, options?: { preview?: boolean }) => void;
  onCdTerminal: (dirPath: string) => void;
  onError: (msg: string) => void;
}

type PendingAction =
  | { type: "newFile"; baseDir: string }
  | { type: "newDir"; baseDir: string }
  | { type: "rename"; entry: FileEntry }
  | { type: "delete"; entry: FileEntry };

interface ContextMenuState {
  x: number;
  y: number;
  entry: FileEntry | null;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size}B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}K`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)}M`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)}G`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 B/s";
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  if (bytesPerSec < 1024 * 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;
  return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

function parentDirOf(p: string): string {
  if (!p || p === "/") return "/";
  const trimmed = p.endsWith("/") && p.length > 1 ? p.slice(0, -1) : p;
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function joinPosix(base: string, name: string): string {
  const cleanName = name.replace(/^\/+/, "");
  if (!base || base === "/") return "/" + cleanName;
  return base.replace(/\/+$/, "") + "/" + cleanName;
}

export const FileTree: React.FC<FileTreeProps> = ({
  connId,
  rootPath,
  activeFilePath,
  onRootPathChange,
  onOpenFile,
  onCdTerminal,
  onError
}) => {
  const [pathInput, setPathInput] = useState(rootPath);
  const [dirMap, setDirMap] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [selectedEntry, setSelectedEntry] = useState<FileEntry | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [actionInput, setActionInput] = useState("");
  const [uploading, setUploading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const connIdRef = useRef(connId);
  const rootPathRef = useRef(rootPath);
  const uploadingRef = useRef(uploading);
  const onErrorRef = useRef(onError);
  const lastHoverDirRef = useRef<string | null>(null);
  const statusTimerRef = useRef<number | null>(null);

  connIdRef.current = connId;
  rootPathRef.current = rootPath;
  uploadingRef.current = uploading;
  onErrorRef.current = onError;

  useEffect(() => {
    setPathInput(rootPath);
  }, [rootPath]);

  const loadDir = useCallback(
    async (dirPath: string) => {
      if (!connId) return;
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }));
      try {
        const items = await backend.listDir(connId, dirPath);
        setDirMap((prev) => ({ ...prev, [dirPath]: items ?? [] }));
      } catch (e) {
        onError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [dirPath]: false }));
      }
    },
    [connId, onError]
  );

  const loadDirRef = useRef(loadDir);
  loadDirRef.current = loadDir;

  const resolveDirFromRow = (row: Element | null): string => {
    if (!row) return rootPathRef.current;
    const entryPath = row.getAttribute("data-entry-path");
    const isDir = row.getAttribute("data-entry-isdir") === "true";
    if (!entryPath) return rootPathRef.current;
    return isDir ? entryPath : parentDirOf(entryPath);
  };

  useEffect(() => {
    backend.onFileDrop(async (x, y, paths) => {
      const currentConnId = connIdRef.current;
      if (!currentConnId || !paths || paths.length === 0 || uploadingRef.current) {
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const directHit = document.elementFromPoint(x, y)?.closest(".tree-row") ?? null;
      const scaledHit =
        !directHit && dpr !== 1 ? document.elementFromPoint(x / dpr, y / dpr)?.closest(".tree-row") ?? null : null;
      const targetDir = directHit
        ? resolveDirFromRow(directHit)
        : scaledHit
        ? resolveDirFromRow(scaledHit)
        : lastHoverDirRef.current ?? rootPathRef.current;

      lastHoverDirRef.current = null;
      setDropTargetDir(null);

      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }

      uploadingRef.current = true;
      setUploading(true);
      setCanceling(false);
      setUploadProgress(null);
      setUploadStatus(`Uploading ${paths.length} item(s) to ${targetDir}...`);

      try {
        const res = await backend.uploadPaths(currentConnId, targetDir, paths);
        setExpanded((prev) => ({ ...prev, [targetDir]: true }));
        await loadDirRef.current(targetDir);

        if (res.canceled) {
          setUploadStatus(
            res.filesUploaded > 0
              ? `Upload canceled (${res.filesUploaded} file(s) uploaded)`
              : "Upload canceled"
          );
        } else {
          const sizeText = res.bytesUploaded > 0 ? ` (${formatBytes(res.bytesUploaded)})` : "";
          const parts = [`Uploaded ${res.filesUploaded} file(s)${sizeText}`];
          if (res.dirsCreated > 0) {
            parts.push(`${res.dirsCreated} folder(s)`);
          }
          setUploadStatus(`${parts.join(", ")} to ${targetDir}`);
        }
        statusTimerRef.current = window.setTimeout(() => {
          setUploadStatus(null);
          statusTimerRef.current = null;
        }, 3000);
      } catch (err) {
        setUploadStatus(null);
        onErrorRef.current(err instanceof Error ? err.message : String(err));
      } finally {
        uploadingRef.current = false;
        setUploading(false);
        setCanceling(false);
        setUploadProgress(null);
      }
    }, true);

    return () => {
      backend.onFileDropOff();
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const unsub = backend.eventsOn("upload:progress", (payload) => {
      if (!uploadingRef.current || !payload || typeof payload !== "object") {
        return;
      }
      setUploadProgress(payload as UploadProgress);
    });
    return () => {
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!contextMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest(".context-menu")) return;
      setContextMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onBlur = () => setContextMenu(null);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!connId) {
      setDirMap({});
      setExpanded({});
      setSelectedEntry(null);
      setPending(null);
      setDropTargetDir(null);
      setContextMenu(null);
      setCanceling(false);
      setUploadStatus(null);
      setUploadProgress(null);
      lastHoverDirRef.current = null;
      return;
    }
    setDirMap({});
    setExpanded({ [rootPath]: true });
    setSelectedEntry(null);
    setContextMenu(null);
    loadDir(rootPath);
  }, [connId, rootPath, loadDir]);

  const toggleDir = async (entry: FileEntry) => {
    setSelectedEntry(entry);
    const isOpen = !!expanded[entry.path];
    if (isOpen) {
      setExpanded((prev) => ({ ...prev, [entry.path]: false }));
      return;
    }
    setExpanded((prev) => ({ ...prev, [entry.path]: true }));
    if (!dirMap[entry.path]) {
      await loadDir(entry.path);
    }
  };

  const navigateTo = (target: string) => {
    const clean = target.trim() || "/";
    onRootPathChange(clean);
  };

  const showTransientStatus = (msg: string, durationMs = 3000) => {
    if (uploadingRef.current) return;
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    setUploadStatus(msg);
    statusTimerRef.current = window.setTimeout(() => {
      if (!uploadingRef.current) {
        setUploadStatus(null);
      }
      statusTimerRef.current = null;
    }, durationMs);
  };

  const handleCopyText = (text: string, label: string) => {
    backend
      .clipboardSetText(text)
      .then(() => {
        showTransientStatus(`Copied ${label}: ${text}`, 2200);
      })
      .catch((err) => {
        onError(err instanceof Error ? err.message : String(err));
      });
  };

  const handleDownload = async (entry: FileEntry) => {
    if (!connId || downloading) return;
    setContextMenu(null);
    setDownloading(true);
    if (!uploadingRef.current) {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
      setUploadStatus(`Downloading ${entry.name}...`);
    }
    try {
      const res = await backend.downloadPath(connId, entry.path, entry.isDir);
      if (res.canceled) {
        if (!uploadingRef.current) {
          setUploadStatus(null);
        }
        return;
      }
      if (entry.isDir) {
        showTransientStatus(
          `Downloaded ${entry.name} (${res.filesDownloaded} file(s), ${formatBytes(res.bytesDownloaded)})`,
          3000
        );
      } else {
        showTransientStatus(`Downloaded ${entry.name} (${formatBytes(res.bytesDownloaded)})`, 3000);
      }
    } catch (err) {
      if (!uploadingRef.current) {
        setUploadStatus(null);
      }
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  };

  const openContextMenu = (e: React.MouseEvent, entry: FileEntry | null) => {
    if (!connId) return;
    e.preventDefault();
    e.stopPropagation();
    if (entry) {
      setSelectedEntry(entry);
    }
    const menuWidth = 190;
    const menuHeight = entry ? 310 : 170;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 8);
    setContextMenu({
      x: Math.max(8, x),
      y: Math.max(8, y),
      entry
    });
  };

  const handleCancelUpload = () => {
    const currentConnId = connIdRef.current;
    if (!currentConnId || !uploadingRef.current || canceling) return;
    setCanceling(true);
    backend.cancelUpload(currentConnId).catch(() => {});
  };

  const getTargetBaseDir = (): string => {
    if (!selectedEntry) return rootPath;
    if (selectedEntry.isDir) return selectedEntry.path;
    return parentDirOf(selectedEntry.path);
  };

  const startAction = (act: PendingAction) => {
    setPending(act);
    if (act.type === "rename") {
      setActionInput(act.entry.name);
    } else {
      setActionInput("");
    }
  };

  const submitAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connId || !pending) return;
    try {
      if (pending.type === "newFile") {
        const name = actionInput.trim();
        if (!name) return;
        const target = joinPosix(pending.baseDir, name);
        await backend.createFile(connId, target);
        await loadDir(pending.baseDir);
        onOpenFile(target, { preview: false });
      } else if (pending.type === "newDir") {
        const name = actionInput.trim();
        if (!name) return;
        const target = joinPosix(pending.baseDir, name);
        await backend.createDir(connId, target);
        await loadDir(pending.baseDir);
      } else if (pending.type === "rename") {
        const name = actionInput.trim();
        if (!name || name === pending.entry.name) {
          setPending(null);
          return;
        }
        const parent = parentDirOf(pending.entry.path);
        const newPath = joinPosix(parent, name);
        await backend.renamePath(connId, pending.entry.path, newPath);
        await loadDir(parent);
      } else if (pending.type === "delete") {
        const parent = parentDirOf(pending.entry.path);
        await backend.deletePath(connId, pending.entry.path);
        setSelectedEntry(null);
        await loadDir(parent);
      }
      setPending(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const renderNodes = (dirPath: string, depth: number): React.ReactNode => {
    const entries = dirMap[dirPath];
    if (loadingDirs[dirPath] && !entries) {
      return (
        <div className="tree-hint" style={{ paddingLeft: 12 + depth * 14 }}>
          Loading...
        </div>
      );
    }
    if (!entries || entries.length === 0) {
      return (
        <div className="tree-hint" style={{ paddingLeft: 12 + depth * 14 }}>
          (empty)
        </div>
      );
    }
    return entries.map((entry) => {
      const isOpen = !!expanded[entry.path];
      const isSelected = selectedEntry?.path === entry.path;
      const isActive = activeFilePath === entry.path;
      const isDropTarget = entry.isDir && dropTargetDir === entry.path;
      return (
        <React.Fragment key={entry.path}>
          <div
            className={`tree-row ${isSelected ? "selected" : ""} ${isActive ? "active-file" : ""} ${
              isDropTarget ? "drop-target" : ""
            }`}
            data-entry-path={entry.path}
            data-entry-isdir={entry.isDir ? "true" : "false"}
            style={{ paddingLeft: 6 + depth * 14 }}
            title={`${entry.path} (${entry.mode}, ${formatBytes(entry.size)})`}
            onClick={() => {
              setSelectedEntry(entry);
              if (entry.isDir) {
                toggleDir(entry);
              } else {
                onOpenFile(entry.path, { preview: true });
              }
            }}
            onDoubleClick={() => {
              if (entry.isDir) {
                navigateTo(entry.path);
              } else {
                onOpenFile(entry.path, { preview: false });
              }
            }}
            onContextMenu={(e) => openContextMenu(e, entry)}
          >
            <span className="tree-caret">
              {entry.isDir ? (isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : null}
            </span>
            <span className="tree-icon">
              {entry.isDir ? (
                isOpen ? (
                  <FolderOpen size={14} className="icon-folder" />
                ) : (
                  <Folder size={14} className="icon-folder" />
                )
              ) : (
                <File size={14} className="icon-file" />
              )}
            </span>
            <span className="tree-name">{entry.name}</span>
            {!entry.isDir && <span className="tree-size">{formatBytes(entry.size)}</span>}
          </div>
          {entry.isDir && isOpen && renderNodes(entry.path, depth + 1)}
        </React.Fragment>
      );
    });
  };

  return (
    <div
      className={`sidebar-pane ${connId ? "drop-enabled" : ""} ${dropTargetDir ? "drop-active" : ""}`}
      onDragOver={(e) => {
        if (!connId) return;
        e.preventDefault();
        const row = (e.target as HTMLElement).closest(".tree-row");
        const nextDir = resolveDirFromRow(row);
        lastHoverDirRef.current = nextDir;
        if (dropTargetDir !== nextDir) {
          setDropTargetDir(nextDir);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          lastHoverDirRef.current = null;
          setDropTargetDir(null);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDropTargetDir(null);
      }}
    >
      <div className="pane-header">
        <span className="pane-title">SFTP EXPLORER</span>
        <div className="pane-actions">
          <button
            className="icon-btn"
            disabled={!connId}
            onClick={() => navigateTo(parentDirOf(rootPath))}
            title="Parent directory (..)"
          >
            <CornerLeftUp size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId}
            onClick={() => loadDir(rootPath)}
            title="Refresh current directory"
          >
            <RefreshCw size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId}
            onClick={() => startAction({ type: "newFile", baseDir: getTargetBaseDir() })}
            title="New File"
          >
            <FilePlus size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId}
            onClick={() => startAction({ type: "newDir", baseDir: getTargetBaseDir() })}
            title="New Folder"
          >
            <FolderPlus size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId || !selectedEntry}
            onClick={() => selectedEntry && startAction({ type: "rename", entry: selectedEntry })}
            title="Rename selected"
          >
            <Pencil size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId || !selectedEntry}
            onClick={() => selectedEntry && startAction({ type: "delete", entry: selectedEntry })}
            title="Delete selected"
          >
            <Trash2 size={14} />
          </button>
          <button
            className="icon-btn"
            disabled={!connId}
            onClick={() => onCdTerminal(getTargetBaseDir())}
            title="cd here in active terminal"
          >
            <Terminal size={14} />
          </button>
        </div>
      </div>

      <form
        className="path-bar"
        onSubmit={(e) => {
          e.preventDefault();
          navigateTo(pathInput);
        }}
      >
        <input
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          disabled={!connId}
          placeholder="/data/game/x1"
        />
        <button type="submit" className="btn btn-sm" disabled={!connId}>
          Go
        </button>
      </form>

      {uploading && uploadProgress ? (
        <div className="upload-status-bar upload-progress">
          <div className="upload-progress-head">
            <span className="upload-progress-file" title={uploadProgress.currentFile}>
              {uploadProgress.currentFile || "Uploading..."}
            </span>
            <span className="upload-progress-pct">{Math.round(uploadProgress.percent)}%</span>
            <button
              type="button"
              className="upload-cancel-btn"
              onClick={handleCancelUpload}
              disabled={canceling}
              title="Cancel upload"
            >
              <X size={11} />
              <span>{canceling ? "Canceling..." : "Cancel"}</span>
            </button>
          </div>
          <div className="upload-progress-track">
            <div
              className="upload-progress-fill"
              style={{ width: `${Math.min(100, Math.max(0, uploadProgress.percent))}%` }}
            />
          </div>
          <div className="upload-progress-meta">
            {formatBytes(uploadProgress.bytesUploaded)} / {formatBytes(uploadProgress.totalBytes)}
            {" · "}
            {formatSpeed(uploadProgress.speedBytesSec)}
            {uploadProgress.totalFiles > 1 ? ` (${uploadProgress.filesDone}/${uploadProgress.totalFiles})` : ""}
          </div>
        </div>
      ) : uploading ? (
        <div className="upload-status-bar upload-status-row">
          <span className="upload-progress-file" title={uploadStatus ?? "Uploading..."}>
            {uploadStatus ?? "Uploading..."}
          </span>
          <button
            type="button"
            className="upload-cancel-btn"
            onClick={handleCancelUpload}
            disabled={canceling}
            title="Cancel upload"
          >
            <X size={11} />
            <span>{canceling ? "Canceling..." : "Cancel"}</span>
          </button>
        </div>
      ) : (
        uploadStatus && (
          <div className="upload-status-bar" title={uploadStatus}>
            {uploadStatus}
          </div>
        )
      )}

      {pending && (
        <form className="inline-action-bar" onSubmit={submitAction}>
          {pending.type === "delete" ? (
            <>
              <span className="inline-action-label" title={pending.entry.path}>
                Delete {pending.entry.name}?
              </span>
              <button type="submit" className="btn btn-sm btn-danger">
                Delete
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setPending(null)}>
                Cancel
              </button>
            </>
          ) : (
            <>
              <input
                autoFocus
                value={actionInput}
                onChange={(e) => setActionInput(e.target.value)}
                placeholder={
                  pending.type === "newFile"
                    ? "New file name"
                    : pending.type === "newDir"
                    ? "New folder name"
                    : "New name"
                }
              />
              <button type="submit" className="btn btn-sm btn-primary">
                OK
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setPending(null)}>
                ×
              </button>
            </>
          )}
        </form>
      )}

      <div
        className="tree-scroll"
        onContextMenu={(e) => openContextMenu(e, null)}
        onScroll={() => {
          if (contextMenu) setContextMenu(null);
        }}
      >
        {!connId ? (
          <div className="empty-state">Select a host and click Connect to browse files over SFTP.</div>
        ) : (
          renderNodes(rootPath, 0)
        )}
      </div>

      {contextMenu && connId && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {contextMenu.entry === null ? (
            <>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  startAction({ type: "newFile", baseDir: rootPath });
                }}
              >
                <FilePlus size={13} /> New File
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  startAction({ type: "newDir", baseDir: rootPath });
                }}
              >
                <FolderPlus size={13} /> New Folder
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  loadDir(rootPath);
                }}
              >
                <RefreshCw size={13} /> Refresh
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  handleCopyText(rootPath, "path");
                }}
              >
                <Copy size={13} /> Copy Current Path
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  onCdTerminal(rootPath);
                }}
              >
                <Terminal size={13} /> cd in Terminal
              </button>
            </>
          ) : contextMenu.entry.isDir ? (
            <>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  navigateTo(target.path);
                }}
              >
                <FolderOpen size={13} /> Open as Root
              </button>
              <button
                type="button"
                className="context-menu-item"
                disabled={downloading}
                onClick={() => handleDownload(contextMenu.entry!)}
              >
                <Download size={13} /> Download Folder...
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  handleCopyText(target.path, "path");
                }}
              >
                <Copy size={13} /> Copy Path
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  handleCopyText(target.name, "name");
                }}
              >
                <Copy size={13} /> Copy Name
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "newFile", baseDir: target.path });
                }}
              >
                <FilePlus size={13} /> New File
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "newDir", baseDir: target.path });
                }}
              >
                <FolderPlus size={13} /> New Folder
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  loadDir(target.path);
                }}
              >
                <RefreshCw size={13} /> Refresh
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  onCdTerminal(target.path);
                }}
              >
                <Terminal size={13} /> cd in Terminal
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "rename", entry: target });
                }}
              >
                <Pencil size={13} /> Rename
              </button>
              <button
                type="button"
                className="context-menu-item danger"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "delete", entry: target });
                }}
              >
                <Trash2 size={13} /> Delete
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  onOpenFile(target.path, { preview: false });
                }}
              >
                <File size={13} /> Open
              </button>
              <button
                type="button"
                className="context-menu-item"
                disabled={downloading}
                onClick={() => handleDownload(contextMenu.entry!)}
              >
                <Download size={13} /> Download...
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  handleCopyText(target.path, "path");
                }}
              >
                <Copy size={13} /> Copy Path
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  handleCopyText(target.name, "name");
                }}
              >
                <Copy size={13} /> Copy Name
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "newFile", baseDir: parentDirOf(target.path) });
                }}
              >
                <FilePlus size={13} /> New File Here
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "newDir", baseDir: parentDirOf(target.path) });
                }}
              >
                <FolderPlus size={13} /> New Folder Here
              </button>
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  onCdTerminal(parentDirOf(target.path));
                }}
              >
                <Terminal size={13} /> cd in Terminal
              </button>
              <div className="context-menu-sep" />
              <button
                type="button"
                className="context-menu-item"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "rename", entry: target });
                }}
              >
                <Pencil size={13} /> Rename
              </button>
              <button
                type="button"
                className="context-menu-item danger"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  startAction({ type: "delete", entry: target });
                }}
              >
                <Trash2 size={13} /> Delete
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
