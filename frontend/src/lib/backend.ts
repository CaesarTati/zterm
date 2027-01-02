export interface HostConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  authType: "key" | "password" | string;
  keyPath: string;
  password?: string;
  passphrase?: string;
  initialPath: string;
  source: string;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mode: string;
  modTime: number;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  modTime: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface FileStat {
  path: string;
  size: number;
  modTime: number;
  exists: boolean;
}

export interface ConnectResult {
  connId: string;
  homeDir: string;
  hostName: string;
}

export interface HostWorkspace {
  openFiles: string[];
  activeFile: string;
  rootPath: string;
}

export interface UploadResult {
  filesUploaded: number;
  dirsCreated: number;
  bytesUploaded: number;
  canceled?: boolean;
}

export interface DownloadResult {
  localPath: string;
  filesDownloaded: number;
  dirsCreated: number;
  bytesDownloaded: number;
  canceled?: boolean;
}

export interface UploadProgress {
  currentFile: string;
  filesDone: number;
  totalFiles: number;
  bytesUploaded: number;
  totalBytes: number;
  speedBytesSec: number;
  percent: number;
}

interface WailsApp {
  ListSavedHosts(): Promise<HostConfig[]>;
  SaveHost(cfg: HostConfig): Promise<HostConfig>;
  DeleteHost(id: string): Promise<void>;
  GetHostWorkspace(hostKey: string): Promise<HostWorkspace>;
  SaveHostWorkspace(hostKey: string, ws: HostWorkspace): Promise<void>;
  GetLastHostID(): Promise<string>;
  SaveLastHostID(hostID: string): Promise<void>;
  Connect(cfg: HostConfig): Promise<ConnectResult>;
  Disconnect(connId: string): Promise<void>;
  ListDir(connId: string, dirPath: string): Promise<FileEntry[]>;
  ReadFile(connId: string, filePath: string, maxBytes: number): Promise<FileContent>;
  StatFile(connId: string, filePath: string): Promise<FileStat>;
  WriteFile(connId: string, filePath: string, content: string): Promise<void>;
  CreateDir(connId: string, dirPath: string): Promise<void>;
  CreateFile(connId: string, filePath: string): Promise<void>;
  RenamePath(connId: string, oldPath: string, newPath: string): Promise<void>;
  DeletePath(connId: string, targetPath: string): Promise<void>;
  UploadPaths(connId: string, targetDir: string, localPaths: string[]): Promise<UploadResult>;
  CancelUpload(connId: string): Promise<boolean>;
  DownloadPath(connId: string, remotePath: string, isDir: boolean): Promise<DownloadResult>;
  OpenTerminal(connId: string, cols: number, rows: number): Promise<string>;
  WriteTerminal(termId: string, data: string): Promise<void>;
  ResizeTerminal(termId: string, cols: number, rows: number): Promise<void>;
  CloseTerminal(termId: string): Promise<void>;
}

interface WailsRuntime {
  EventsOn(eventName: string, callback: (...data: unknown[]) => void): () => void;
  EventsOff(eventName: string): void;
  OnFileDrop?: (callback: (x: number, y: number, paths: string[]) => void, useDropTarget: boolean) => void;
  OnFileDropOff?: () => void;
  ClipboardGetText?: () => Promise<string>;
  ClipboardSetText?: (text: string) => Promise<boolean>;
}

declare global {
  interface Window {
    go?: {
      main?: {
        App?: WailsApp;
      };
    };
    runtime?: WailsRuntime;
  }
}

function getApp(): WailsApp {
  const app = window.go?.main?.App;
  if (!app) {
    throw new Error("Wails backend bridge is not available");
  }
  return app;
}

export const backend = {
  listSavedHosts: () => getApp().ListSavedHosts(),
  saveHost: (cfg: HostConfig) => getApp().SaveHost(cfg),
  deleteHost: (id: string) => getApp().DeleteHost(id),
  getHostWorkspace: (hostKey: string) => getApp().GetHostWorkspace(hostKey),
  saveHostWorkspace: (hostKey: string, ws: HostWorkspace) => getApp().SaveHostWorkspace(hostKey, ws),
  getLastHostID: () => getApp().GetLastHostID(),
  saveLastHostID: (hostID: string) => getApp().SaveLastHostID(hostID),
  connect: (cfg: HostConfig) => getApp().Connect(cfg),
  disconnect: (connId: string) => getApp().Disconnect(connId),
  listDir: (connId: string, dirPath: string) => getApp().ListDir(connId, dirPath),
  readFile: (connId: string, filePath: string, maxBytes = 0) => getApp().ReadFile(connId, filePath, maxBytes),
  statFile: (connId: string, filePath: string) => getApp().StatFile(connId, filePath),
  writeFile: (connId: string, filePath: string, content: string) => getApp().WriteFile(connId, filePath, content),
  createDir: (connId: string, dirPath: string) => getApp().CreateDir(connId, dirPath),
  createFile: (connId: string, filePath: string) => getApp().CreateFile(connId, filePath),
  renamePath: (connId: string, oldPath: string, newPath: string) => getApp().RenamePath(connId, oldPath, newPath),
  deletePath: (connId: string, targetPath: string) => getApp().DeletePath(connId, targetPath),
  uploadPaths: (connId: string, targetDir: string, localPaths: string[]) =>
    getApp().UploadPaths(connId, targetDir, localPaths),
  cancelUpload: (connId: string) => getApp().CancelUpload(connId),
  downloadPath: (connId: string, remotePath: string, isDir: boolean) =>
    getApp().DownloadPath(connId, remotePath, isDir),
  openTerminal: (connId: string, cols: number, rows: number) => getApp().OpenTerminal(connId, cols, rows),
  writeTerminal: (termId: string, data: string) => getApp().WriteTerminal(termId, data),
  resizeTerminal: (termId: string, cols: number, rows: number) => getApp().ResizeTerminal(termId, cols, rows),
  closeTerminal: (termId: string) => getApp().CloseTerminal(termId),
  eventsOn: (eventName: string, cb: (...args: unknown[]) => void) => {
    if (!window.runtime?.EventsOn) {
      return () => {};
    }
    return window.runtime.EventsOn(eventName, cb);
  },
  eventsOff: (eventName: string) => {
    window.runtime?.EventsOff?.(eventName);
  },
  onFileDrop: (callback: (x: number, y: number, paths: string[]) => void, useDropTarget = true) => {
    window.runtime?.OnFileDrop?.(callback, useDropTarget);
  },
  onFileDropOff: () => {
    window.runtime?.OnFileDropOff?.();
  },
  clipboardSetText: async (text: string): Promise<void> => {
    if (window.runtime?.ClipboardSetText) {
      const ok = await window.runtime.ClipboardSetText(text);
      if (ok) return;
    }
    await navigator.clipboard?.writeText(text);
  },
  clipboardGetText: async (): Promise<string> => {
    if (window.runtime?.ClipboardGetText) {
      return window.runtime.ClipboardGetText();
    }
    return (await navigator.clipboard?.readText()) ?? "";
  }
};
