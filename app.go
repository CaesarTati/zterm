package main

import (
	"context"
	"errors"
	"path"

	"github.com/wailsapp/wails/v2/pkg/runtime"
	"zterm/internal/sshclient"
)

// App exposes SSH, SFTP, and terminal operations to the Wails frontend.
type App struct {
	ctx         context.Context
	manager     *sshclient.Manager
	store       *sshclient.HostStore
	workspaces  *sshclient.WorkspaceStore
	windowState WindowState
}

// NewApp creates a new App instance.
func NewApp() *App {
	store, _ := sshclient.NewHostStore()
	workspaces, _ := sshclient.NewWorkspaceStore()
	return &App{
		manager:     sshclient.NewManager(),
		store:       store,
		workspaces:  workspaces,
		windowState: loadWindowState(),
	}
}

func (a *App) startup(ctx context.Context) {
	a.ctx = ctx
}

func (a *App) beforeClose(ctx context.Context) (prevent bool) {
	if !runtime.WindowIsMinimised(ctx) {
		isMax := runtime.WindowIsMaximised(ctx)
		if isMax {
			a.windowState.Maximised = true
		} else {
			w, h := runtime.WindowGetSize(ctx)
			if w >= 960 && h >= 640 {
				a.windowState.Width = w
				a.windowState.Height = h
			}
			a.windowState.Maximised = false
		}
	}
	_ = saveWindowState(a.windowState)
	return false
}

func (a *App) shutdown(ctx context.Context) {
	a.manager.CloseAll()
}

// ListSavedHosts returns saved custom hosts followed by entries parsed from ~/.ssh/config.
func (a *App) ListSavedHosts() ([]sshclient.HostConfig, error) {
	var all []sshclient.HostConfig
	if a.store != nil {
		saved, err := a.store.List()
		if err != nil {
			return nil, err
		}
		all = append(all, saved...)
	}
	sshCfgHosts, err := sshclient.LoadDefaultSSHConfig()
	if err == nil {
		all = append(all, sshCfgHosts...)
	}
	return all, nil
}

// SaveHost persists a custom SSH host configuration.
func (a *App) SaveHost(cfg sshclient.HostConfig) (sshclient.HostConfig, error) {
	if a.store == nil {
		var err error
		a.store, err = sshclient.NewHostStore()
		if err != nil {
			return sshclient.HostConfig{}, err
		}
	}
	return a.store.Save(cfg)
}

// DeleteHost deletes a saved custom SSH host configuration.
func (a *App) DeleteHost(id string) error {
	if a.store == nil {
		return nil
	}
	return a.store.Delete(id)
}

// GetHostWorkspace returns the persisted workspace state (open files & root path) for a host.
func (a *App) GetHostWorkspace(hostKey string) (sshclient.HostWorkspace, error) {
	if a.workspaces == nil {
		var err error
		a.workspaces, err = sshclient.NewWorkspaceStore()
		if err != nil {
			return sshclient.HostWorkspace{}, err
		}
	}
	return a.workspaces.Get(hostKey)
}

// SaveHostWorkspace persists the open files and root path for a host.
func (a *App) SaveHostWorkspace(hostKey string, ws sshclient.HostWorkspace) error {
	if a.workspaces == nil {
		var err error
		a.workspaces, err = sshclient.NewWorkspaceStore()
		if err != nil {
			return err
		}
	}
	return a.workspaces.Save(hostKey, ws)
}

// GetLastHostID returns the last connected host ID persisted in ~/.zterm/last_host.json.
func (a *App) GetLastHostID() string {
	return loadLastHostID()
}

// SaveLastHostID persists the last connected host ID to ~/.zterm/last_host.json.
func (a *App) SaveLastHostID(hostID string) error {
	return saveLastHostID(hostID)
}

// Connect opens an SSH + SFTP connection.
func (a *App) Connect(cfg sshclient.HostConfig) (*sshclient.ConnectResult, error) {
	return a.manager.Connect(cfg)
}

// Disconnect closes the specified connection and its terminals.
func (a *App) Disconnect(connID string) error {
	return a.manager.Disconnect(connID)
}

// ListDir lazily lists one remote directory over SFTP.
func (a *App) ListDir(connID, dirPath string) ([]sshclient.FileEntry, error) {
	return a.manager.ListDir(connID, dirPath)
}

// ReadFile reads a remote file (up to maxBytes; 0 defaults to 2 MiB).
func (a *App) ReadFile(connID, filePath string, maxBytes int64) (*sshclient.FileContent, error) {
	return a.manager.ReadFile(connID, filePath, maxBytes)
}

// StatFile returns lightweight metadata for a remote file.
func (a *App) StatFile(connID, filePath string) (*sshclient.FileStat, error) {
	return a.manager.StatFile(connID, filePath)
}

// WriteFile writes content back to a remote file.
func (a *App) WriteFile(connID, filePath, content string) error {
	return a.manager.WriteFile(connID, filePath, content)
}

// CreateDir creates a remote directory.
func (a *App) CreateDir(connID, dirPath string) error {
	return a.manager.CreateDir(connID, dirPath)
}

// CreateFile creates an empty remote file.
func (a *App) CreateFile(connID, filePath string) error {
	return a.manager.CreateFile(connID, filePath)
}

// RenamePath renames or moves a remote file or directory.
func (a *App) RenamePath(connID, oldPath, newPath string) error {
	return a.manager.RenamePath(connID, oldPath, newPath)
}

// DeletePath deletes a remote file or directory recursively.
func (a *App) DeletePath(connID, targetPath string) error {
	return a.manager.DeletePath(connID, targetPath)
}

// UploadPaths recursively uploads local files and folders into targetDir over SFTP.
func (a *App) UploadPaths(connID, targetDir string, localPaths []string) (*sshclient.UploadResult, error) {
	return a.manager.UploadPathsWithProgress(connID, targetDir, localPaths, func(p sshclient.UploadProgress) {
		if a.ctx != nil {
			runtime.EventsEmit(a.ctx, "upload:progress", p)
		}
	})
}

// CancelUpload cancels an in-progress SFTP upload for the given connection.
func (a *App) CancelUpload(connID string) bool {
	return a.manager.CancelUpload(connID)
}

// DownloadPath prompts for a local destination and downloads a remote file or directory over SFTP.
func (a *App) DownloadPath(connID, remotePath string, isDir bool) (*sshclient.DownloadResult, error) {
	if a.ctx == nil {
		return nil, errors.New("application context is not ready")
	}
	var target string
	var err error
	if isDir {
		target, err = runtime.OpenDirectoryDialog(a.ctx, runtime.OpenDialogOptions{
			Title: "Select Download Folder",
		})
	} else {
		target, err = runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
			Title:           "Save File As",
			DefaultFilename: path.Base(remotePath),
		})
	}
	if err != nil {
		return nil, err
	}
	if target == "" {
		return &sshclient.DownloadResult{Canceled: true}, nil
	}
	return a.manager.DownloadPath(connID, remotePath, target)
}

// OpenTerminal starts an interactive PTY shell and emits term:data:<id> / term:exit:<id> events.
func (a *App) OpenTerminal(connID string, cols, rows int) (string, error) {
	var termID string
	var err error
	termID, err = a.manager.OpenTerminal(
		connID,
		cols,
		rows,
		func(b64 string) {
			if a.ctx != nil && termID != "" {
				runtime.EventsEmit(a.ctx, "term:data:"+termID, b64)
			}
		},
		func(reason string) {
			if a.ctx != nil && termID != "" {
				runtime.EventsEmit(a.ctx, "term:exit:"+termID, reason)
			}
		},
	)
	return termID, err
}

// WriteTerminal sends input to an active terminal session.
func (a *App) WriteTerminal(termID, data string) error {
	return a.manager.WriteTerminal(termID, data)
}

// ResizeTerminal resizes an active terminal PTY.
func (a *App) ResizeTerminal(termID string, cols, rows int) error {
	return a.manager.ResizeTerminal(termID, cols, rows)
}

// CloseTerminal closes a terminal session.
func (a *App) CloseTerminal(termID string) error {
	return a.manager.CloseTerminal(termID)
}
