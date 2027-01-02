package sshclient

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/user"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

const defaultMaxReadBytes int64 = 2 * 1024 * 1024

// HostConfig describes an SSH connection target.
type HostConfig struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	User        string `json:"user"`
	AuthType    string `json:"authType"`
	KeyPath     string `json:"keyPath"`
	Password    string `json:"password,omitempty"`
	Passphrase  string `json:"passphrase,omitempty"`
	InitialPath string `json:"initialPath"`
	Source      string `json:"source"`
}

// FileEntry represents a remote file or directory returned by SFTP ReadDir.
type FileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	Mode    string `json:"mode"`
	ModTime int64  `json:"modTime"`
}

// FileContent represents the result of reading a remote file.
type FileContent struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Size      int64  `json:"size"`
	ModTime   int64  `json:"modTime"`
	Truncated bool   `json:"truncated"`
	IsBinary  bool   `json:"isBinary"`
}

// FileStat represents lightweight remote file metadata for change detection.
type FileStat struct {
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
	Exists  bool   `json:"exists"`
}

// ConnectResult returns the connection handle and initial remote directory.
type ConnectResult struct {
	ConnID   string `json:"connId"`
	HomeDir  string `json:"homeDir"`
	HostName string `json:"hostName"`
}

type connection struct {
	id         string
	cfg        HostConfig
	sshClient  *ssh.Client
	sftpClient *sftp.Client
	stopCh     chan struct{}
	closeOnce  sync.Once
}

func (c *connection) close() {
	c.closeOnce.Do(func() {
		close(c.stopCh)
		if c.sftpClient != nil {
			_ = c.sftpClient.Close()
		}
		if c.sshClient != nil {
			_ = c.sshClient.Close()
		}
	})
}

type terminalSession struct {
	id        string
	connID    string
	session   *ssh.Session
	stdin     io.WriteCloser
	closeOnce sync.Once
	mu        sync.Mutex
}

func (t *terminalSession) close() {
	t.closeOnce.Do(func() {
		if t.stdin != nil {
			_ = t.stdin.Close()
		}
		if t.session != nil {
			_ = t.session.Close()
		}
	})
}

// Manager manages active SSH/SFTP connections and PTY terminal sessions.
type Manager struct {
	mu      sync.RWMutex
	conns   map[string]*connection
	terms   map[string]*terminalSession
	uploads map[string]context.CancelFunc
}

// NewManager creates a new SSH/SFTP connection manager.
func NewManager() *Manager {
	return &Manager{
		conns:   make(map[string]*connection),
		terms:   make(map[string]*terminalSession),
		uploads: make(map[string]context.CancelFunc),
	}
}

// NormalizeRemotePath normalizes a POSIX remote path.
func NormalizeRemotePath(p string) string {
	p = strings.TrimSpace(strings.ReplaceAll(p, "\\", "/"))
	if p == "" {
		return "/"
	}
	cleaned := path.Clean(p)
	if cleaned == "." || cleaned == "" {
		return "/"
	}
	if !strings.HasPrefix(cleaned, "/") {
		cleaned = "/" + cleaned
	}
	return cleaned
}

func newID(prefix string) string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
	}
	return prefix + "-" + hex.EncodeToString(b[:])
}

func expandLocalHome(p string) string {
	p = strings.TrimSpace(p)
	if p == "" {
		return ""
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, "~\\") {
		home, err := os.UserHomeDir()
		if err == nil && home != "" {
			if len(p) == 1 {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func currentLocalUsername() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		parts := strings.Split(u.Username, "\\")
		return parts[len(parts)-1]
	}
	return "root"
}

func buildAuthMethods(cfg HostConfig) ([]ssh.AuthMethod, error) {
	authType := strings.ToLower(strings.TrimSpace(cfg.AuthType))
	if authType == "" {
		if cfg.Password != "" {
			authType = "password"
		} else {
			authType = "key"
		}
	}

	var methods []ssh.AuthMethod
	if authType == "password" {
		if cfg.Password == "" {
			return nil, errors.New("password is required for password authentication")
		}
		methods = append(methods, ssh.Password(cfg.Password))
		methods = append(methods, ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
			answers := make([]string, len(questions))
			for i := range questions {
				answers[i] = cfg.Password
			}
			return answers, nil
		}))
		return methods, nil
	}

	var keyCandidates []string
	if strings.TrimSpace(cfg.KeyPath) != "" {
		keyCandidates = append(keyCandidates, expandLocalHome(cfg.KeyPath))
	} else if home, err := os.UserHomeDir(); err == nil {
		keyCandidates = append(keyCandidates,
			filepath.Join(home, ".ssh", "id_ed25519"),
			filepath.Join(home, ".ssh", "id_ecdsa"),
			filepath.Join(home, ".ssh", "id_rsa"),
		)
	}

	var signers []ssh.Signer
	var lastParseErr error
	for _, candidate := range keyCandidates {
		data, err := os.ReadFile(candidate)
		if err != nil {
			continue
		}
		var signer ssh.Signer
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase(data, []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey(data)
		}
		if err != nil {
			lastParseErr = fmt.Errorf("parse key %s: %w", candidate, err)
			continue
		}
		signers = append(signers, signer)
	}

	if len(signers) == 0 {
		if lastParseErr != nil {
			return nil, lastParseErr
		}
		return nil, fmt.Errorf("no usable SSH private key found (checked: %s)", strings.Join(keyCandidates, ", "))
	}

	methods = append(methods, ssh.PublicKeys(signers...))
	if cfg.Password != "" {
		methods = append(methods, ssh.Password(cfg.Password))
	}
	return methods, nil
}

// Connect establishes an SSH connection and opens an SFTP subsystem.
func (m *Manager) Connect(cfg HostConfig) (*ConnectResult, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		return nil, errors.New("host cannot be empty")
	}
	port := cfg.Port
	if port <= 0 {
		port = 22
	}
	username := strings.TrimSpace(cfg.User)
	if username == "" {
		username = "root"
	}

	authMethods, err := buildAuthMethods(cfg)
	if err != nil {
		return nil, err
	}

	sshCfg := &ssh.ClientConfig{
		User:            username,
		Auth:            authMethods,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         15 * time.Second,
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	client, err := ssh.Dial("tcp", addr, sshCfg)
	if err != nil {
		return nil, fmt.Errorf("ssh dial %s: %w", addr, err)
	}

	sftpClient, err := sftp.NewClient(client)
	if err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("open sftp subsystem: %w", err)
	}

	homeDir := NormalizeRemotePath(cfg.InitialPath)
	if strings.TrimSpace(cfg.InitialPath) == "" {
		if wd, wdErr := sftpClient.Getwd(); wdErr == nil && wd != "" {
			homeDir = NormalizeRemotePath(wd)
		}
	}

	c := &connection{
		id:         newID("conn"),
		cfg:        cfg,
		sshClient:  client,
		sftpClient: sftpClient,
		stopCh:     make(chan struct{}),
	}

	m.mu.Lock()
	m.conns[c.id] = c
	m.mu.Unlock()

	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-c.stopCh:
				return
			case <-ticker.C:
				_, _, _ = c.sshClient.SendRequest("keepalive@openssh.com", true, nil)
			}
		}
	}()

	displayName := cfg.Name
	if strings.TrimSpace(displayName) == "" {
		displayName = fmt.Sprintf("%s@%s", username, host)
	}

	return &ConnectResult{
		ConnID:   c.id,
		HomeDir:  homeDir,
		HostName: displayName,
	}, nil
}

func (m *Manager) getConn(connID string) (*connection, error) {
	m.mu.RLock()
	c, ok := m.conns[connID]
	m.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("connection not found: %s", connID)
	}
	return c, nil
}

// Disconnect closes all terminals belonging to connID and tears down the SSH/SFTP connection.
func (m *Manager) Disconnect(connID string) error {
	m.mu.Lock()
	c, ok := m.conns[connID]
	if ok {
		delete(m.conns, connID)
	}
	var toClose []*terminalSession
	for tid, t := range m.terms {
		if t.connID == connID {
			toClose = append(toClose, t)
			delete(m.terms, tid)
		}
	}
	var uploadCancel context.CancelFunc
	if cancel, exists := m.uploads[connID]; exists {
		uploadCancel = cancel
		delete(m.uploads, connID)
	}
	m.mu.Unlock()

	if uploadCancel != nil {
		uploadCancel()
	}
	for _, t := range toClose {
		t.close()
	}
	if c != nil {
		c.close()
	}
	return nil
}

// CloseAll closes every active terminal and SSH connection.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	uploadCancels := make([]context.CancelFunc, 0, len(m.uploads))
	for cid, cancel := range m.uploads {
		uploadCancels = append(uploadCancels, cancel)
		delete(m.uploads, cid)
	}
	terms := make([]*terminalSession, 0, len(m.terms))
	for tid, t := range m.terms {
		terms = append(terms, t)
		delete(m.terms, tid)
	}
	conns := make([]*connection, 0, len(m.conns))
	for cid, c := range m.conns {
		conns = append(conns, c)
		delete(m.conns, cid)
	}
	m.mu.Unlock()

	for _, cancel := range uploadCancels {
		cancel()
	}
	for _, t := range terms {
		t.close()
	}
	for _, c := range conns {
		c.close()
	}
}

// ListDir lists one remote directory lazily (directories first, then files).
func (m *Manager) ListDir(connID, dirPath string) ([]FileEntry, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return nil, err
	}

	cleanDir := NormalizeRemotePath(dirPath)
	infos, err := c.sftpClient.ReadDir(cleanDir)
	if err != nil {
		return nil, fmt.Errorf("read dir %s: %w", cleanDir, err)
	}

	entries := make([]FileEntry, 0, len(infos))
	for _, info := range infos {
		name := info.Name()
		if name == "." || name == ".." {
			continue
		}
		fullPath := path.Join(cleanDir, name)
		isDir := info.IsDir()
		if info.Mode()&os.ModeSymlink != 0 {
			if targetInfo, statErr := c.sftpClient.Stat(fullPath); statErr == nil {
				isDir = targetInfo.IsDir()
			}
		}
		entries = append(entries, FileEntry{
			Name:    name,
			Path:    fullPath,
			IsDir:   isDir,
			Size:    info.Size(),
			Mode:    info.Mode().String(),
			ModTime: info.ModTime().Unix(),
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsDir != entries[j].IsDir {
			return entries[i].IsDir
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})

	return entries, nil
}

// ReadFile reads a remote file up to maxBytes (tailing the end if larger).
func (m *Manager) ReadFile(connID, filePath string, maxBytes int64) (*FileContent, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return nil, err
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxReadBytes
	}

	cleanPath := NormalizeRemotePath(filePath)
	info, err := c.sftpClient.Stat(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("stat %s: %w", cleanPath, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("%s is a directory", cleanPath)
	}

	f, err := c.sftpClient.Open(cleanPath)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", cleanPath, err)
	}
	defer f.Close()

	size := info.Size()
	modTime := info.ModTime().UnixNano()
	truncated := false
	if size > maxBytes {
		if _, err := f.Seek(size-maxBytes, io.SeekStart); err != nil {
			return nil, fmt.Errorf("seek %s: %w", cleanPath, err)
		}
		truncated = true
	}

	data, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", cleanPath, err)
	}

	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	if bytes.IndexByte(sample, 0) >= 0 {
		return &FileContent{
			Path:      cleanPath,
			Content:   "",
			Size:      size,
			ModTime:   modTime,
			Truncated: truncated,
			IsBinary:  true,
		}, nil
	}

	return &FileContent{
		Path:      cleanPath,
		Content:   string(data),
		Size:      size,
		ModTime:   modTime,
		Truncated: truncated,
		IsBinary:  false,
	}, nil
}

// StatFile returns lightweight metadata (size, modTime, exists) for a remote file.
func (m *Manager) StatFile(connID, filePath string) (*FileStat, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return nil, err
	}
	cleanPath := NormalizeRemotePath(filePath)
	info, err := c.sftpClient.Stat(cleanPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &FileStat{
				Path:   cleanPath,
				Exists: false,
			}, nil
		}
		return nil, fmt.Errorf("stat %s: %w", cleanPath, err)
	}
	return &FileStat{
		Path:    cleanPath,
		Size:    info.Size(),
		ModTime: info.ModTime().UnixNano(),
		Exists:  true,
	}, nil
}

// WriteFile writes UTF-8 text content back to a remote file.
func (m *Manager) WriteFile(connID, filePath, content string) error {
	c, err := m.getConn(connID)
	if err != nil {
		return err
	}

	cleanPath := NormalizeRemotePath(filePath)
	f, err := c.sftpClient.OpenFile(cleanPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return fmt.Errorf("open for write %s: %w", cleanPath, err)
	}
	defer f.Close()

	if _, err := io.WriteString(f, content); err != nil {
		return fmt.Errorf("write %s: %w", cleanPath, err)
	}
	return nil
}

// CreateDir creates a remote directory (including parent directories).
func (m *Manager) CreateDir(connID, dirPath string) error {
	c, err := m.getConn(connID)
	if err != nil {
		return err
	}
	cleanPath := NormalizeRemotePath(dirPath)
	if err := c.sftpClient.MkdirAll(cleanPath); err != nil {
		return fmt.Errorf("mkdir %s: %w", cleanPath, err)
	}
	return nil
}

// CreateFile creates a new empty remote file if it does not already exist.
func (m *Manager) CreateFile(connID, filePath string) error {
	c, err := m.getConn(connID)
	if err != nil {
		return err
	}
	cleanPath := NormalizeRemotePath(filePath)
	if _, err := c.sftpClient.Stat(cleanPath); err == nil {
		return fmt.Errorf("file already exists: %s", cleanPath)
	}
	f, err := c.sftpClient.OpenFile(cleanPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return fmt.Errorf("create file %s: %w", cleanPath, err)
	}
	return f.Close()
}

// RenamePath renames or moves a remote file or directory.
func (m *Manager) RenamePath(connID, oldPath, newPath string) error {
	c, err := m.getConn(connID)
	if err != nil {
		return err
	}
	oldClean := NormalizeRemotePath(oldPath)
	newClean := NormalizeRemotePath(newPath)
	if oldClean == "/" || newClean == "/" {
		return errors.New("cannot rename root directory")
	}
	if err := c.sftpClient.Rename(oldClean, newClean); err != nil {
		return fmt.Errorf("rename %s -> %s: %w", oldClean, newClean, err)
	}
	return nil
}

// DeletePath removes a remote file or recursively removes a remote directory.
func (m *Manager) DeletePath(connID, targetPath string) error {
	c, err := m.getConn(connID)
	if err != nil {
		return err
	}
	cleanPath := NormalizeRemotePath(targetPath)
	if cleanPath == "/" {
		return errors.New("refusing to delete root directory")
	}
	return deleteRecursive(c.sftpClient, cleanPath)
}

func deleteRecursive(client *sftp.Client, target string) error {
	info, err := client.Lstat(target)
	if err != nil {
		return fmt.Errorf("stat %s: %w", target, err)
	}
	if !info.IsDir() {
		return client.Remove(target)
	}
	entries, err := client.ReadDir(target)
	if err != nil {
		return fmt.Errorf("readdir %s: %w", target, err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == "." || name == ".." {
			continue
		}
		if err := deleteRecursive(client, path.Join(target, name)); err != nil {
			return err
		}
	}
	return client.RemoveDirectory(target)
}

// UploadResult summarizes a batch SFTP upload operation.
type UploadResult struct {
	FilesUploaded int   `json:"filesUploaded"`
	DirsCreated   int   `json:"dirsCreated"`
	BytesUploaded int64 `json:"bytesUploaded"`
	Canceled      bool  `json:"canceled"`
}

// UploadProgress reports live progress for a batch SFTP upload operation.
type UploadProgress struct {
	CurrentFile   string  `json:"currentFile"`
	FilesDone     int     `json:"filesDone"`
	TotalFiles    int     `json:"totalFiles"`
	BytesUploaded int64   `json:"bytesUploaded"`
	TotalBytes    int64   `json:"totalBytes"`
	SpeedBytesSec float64 `json:"speedBytesSec"`
	Percent       float64 `json:"percent"`
}

func calcUploadTotals(localPaths []string) (totalFiles int, totalBytes int64) {
	for _, lp := range localPaths {
		lp = strings.TrimSpace(lp)
		if lp == "" {
			continue
		}
		info, err := os.Stat(lp)
		if err != nil {
			continue
		}
		baseName := filepath.Base(lp)
		if baseName == "" || baseName == "." || baseName == string(filepath.Separator) {
			continue
		}
		if !info.IsDir() {
			totalFiles++
			totalBytes += info.Size()
			continue
		}
		_ = filepath.WalkDir(lp, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			fi, err := os.Stat(p)
			if err != nil || fi.IsDir() {
				return nil
			}
			totalFiles++
			totalBytes += fi.Size()
			return nil
		})
	}
	return totalFiles, totalBytes
}

type uploadProgressTracker struct {
	mu            sync.Mutex
	totalFiles    int
	totalBytes    int64
	filesDone     int
	bytesUploaded int64
	currentFile   string
	startTime     time.Time
	lastEmitTime  time.Time
	lastEmitBytes int64
	lastSpeed     float64
	onProgress    func(UploadProgress)
}

func newUploadProgressTracker(totalFiles int, totalBytes int64, onProgress func(UploadProgress)) *uploadProgressTracker {
	now := time.Now()
	return &uploadProgressTracker{
		totalFiles:   totalFiles,
		totalBytes:   totalBytes,
		startTime:    now,
		lastEmitTime: now,
		onProgress:   onProgress,
	}
}

func (t *uploadProgressTracker) SetCurrentFile(name string) {
	if t == nil || t.onProgress == nil {
		return
	}
	t.mu.Lock()
	t.currentFile = name
	snap := t.snapshotLocked(time.Now())
	t.mu.Unlock()
	t.onProgress(snap)
}

func (t *uploadProgressTracker) AddBytes(n int64) {
	if t == nil || t.onProgress == nil || n <= 0 {
		return
	}
	t.mu.Lock()
	t.bytesUploaded += n
	now := time.Now()
	if now.Sub(t.lastEmitTime) < 120*time.Millisecond {
		t.mu.Unlock()
		return
	}
	snap := t.snapshotLocked(now)
	t.mu.Unlock()
	t.onProgress(snap)
}

func (t *uploadProgressTracker) MarkFileDone() {
	if t == nil || t.onProgress == nil {
		return
	}
	t.mu.Lock()
	t.filesDone++
	snap := t.snapshotLocked(time.Now())
	t.mu.Unlock()
	t.onProgress(snap)
}

func (t *uploadProgressTracker) Finish() {
	if t == nil || t.onProgress == nil {
		return
	}
	t.mu.Lock()
	snap := t.snapshotLocked(time.Now())
	t.mu.Unlock()
	t.onProgress(snap)
}

func (t *uploadProgressTracker) snapshotLocked(now time.Time) UploadProgress {
	dt := now.Sub(t.lastEmitTime).Seconds()
	deltaBytes := t.bytesUploaded - t.lastEmitBytes
	if dt >= 0.05 && deltaBytes > 0 {
		inst := float64(deltaBytes) / dt
		if t.lastSpeed > 0 {
			t.lastSpeed = 0.4*inst + 0.6*t.lastSpeed
		} else {
			t.lastSpeed = inst
		}
		t.lastEmitTime = now
		t.lastEmitBytes = t.bytesUploaded
	} else if t.lastSpeed == 0 && t.bytesUploaded > 0 {
		if elapsed := now.Sub(t.startTime).Seconds(); elapsed > 0 {
			t.lastSpeed = float64(t.bytesUploaded) / elapsed
		}
	}

	var pct float64
	if t.totalBytes > 0 {
		pct = float64(t.bytesUploaded) * 100 / float64(t.totalBytes)
		if pct > 100 {
			pct = 100
		}
	} else if t.totalFiles > 0 {
		pct = float64(t.filesDone) * 100 / float64(t.totalFiles)
		if pct > 100 {
			pct = 100
		}
	} else {
		pct = 100
	}

	return UploadProgress{
		CurrentFile:   t.currentFile,
		FilesDone:     t.filesDone,
		TotalFiles:    t.totalFiles,
		BytesUploaded: t.bytesUploaded,
		TotalBytes:    t.totalBytes,
		SpeedBytesSec: t.lastSpeed,
		Percent:       pct,
	}
}

type progressReader struct {
	ctx     context.Context
	r       io.Reader
	onChunk func(int64)
}

func (pr *progressReader) Read(p []byte) (int, error) {
	if pr.ctx != nil {
		if err := pr.ctx.Err(); err != nil {
			return 0, err
		}
	}
	n, err := pr.r.Read(p)
	if n > 0 && pr.onChunk != nil {
		pr.onChunk(int64(n))
	}
	return n, err
}

// CancelUpload cancels an in-progress SFTP upload for connID.
func (m *Manager) CancelUpload(connID string) bool {
	m.mu.Lock()
	cancel, ok := m.uploads[connID]
	m.mu.Unlock()
	if !ok {
		return false
	}
	cancel()
	return true
}

// UploadPaths recursively uploads local files and directories into targetDir over SFTP.
func (m *Manager) UploadPaths(connID, targetDir string, localPaths []string) (*UploadResult, error) {
	return m.UploadPathsWithProgress(connID, targetDir, localPaths, nil)
}

// UploadPathsWithProgress recursively uploads local files and directories into targetDir over SFTP
// and invokes onProgress with live transfer progress and speed metrics.
func (m *Manager) UploadPathsWithProgress(connID, targetDir string, localPaths []string, onProgress func(UploadProgress)) (*UploadResult, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.uploads[connID] = cancel
	m.mu.Unlock()
	defer func() {
		cancel()
		m.mu.Lock()
		delete(m.uploads, connID)
		m.mu.Unlock()
	}()

	baseRemote := NormalizeRemotePath(targetDir)
	if err := c.sftpClient.MkdirAll(baseRemote); err != nil {
		return nil, fmt.Errorf("mkdir %s: %w", baseRemote, err)
	}

	var tracker *uploadProgressTracker
	if onProgress != nil {
		totalFiles, totalBytes := calcUploadTotals(localPaths)
		tracker = newUploadProgressTracker(totalFiles, totalBytes, onProgress)
	}

	res := &UploadResult{}
	for _, lp := range localPaths {
		if ctx.Err() != nil {
			res.Canceled = true
			return res, nil
		}
		lp = strings.TrimSpace(lp)
		if lp == "" {
			continue
		}
		info, err := os.Stat(lp)
		if err != nil {
			return res, fmt.Errorf("stat local %s: %w", lp, err)
		}
		baseName := filepath.Base(lp)
		if baseName == "" || baseName == "." || baseName == string(filepath.Separator) {
			continue
		}

		if !info.IsDir() {
			remotePath := path.Join(baseRemote, baseName)
			tracker.SetCurrentFile(baseName)
			written, err := uploadSingleFile(ctx, c.sftpClient, lp, remotePath, func(n int64) {
				tracker.AddBytes(n)
			})
			if err != nil {
				if errors.Is(err, context.Canceled) || ctx.Err() != nil {
					res.Canceled = true
					return res, nil
				}
				return res, err
			}
			res.FilesUploaded++
			res.BytesUploaded += written
			tracker.MarkFileDone()
			continue
		}

		remoteRoot := path.Join(baseRemote, baseName)
		if err := c.sftpClient.MkdirAll(remoteRoot); err != nil {
			return res, fmt.Errorf("mkdir %s: %w", remoteRoot, err)
		}
		res.DirsCreated++

		walkErr := filepath.WalkDir(lp, func(p string, d fs.DirEntry, err error) error {
			if ctx.Err() != nil {
				return context.Canceled
			}
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(lp, p)
			if err != nil {
				return err
			}
			if rel == "." {
				return nil
			}
			remotePath := path.Join(remoteRoot, filepath.ToSlash(rel))
			if d.IsDir() {
				if err := c.sftpClient.MkdirAll(remotePath); err != nil {
					return fmt.Errorf("mkdir %s: %w", remotePath, err)
				}
				res.DirsCreated++
				return nil
			}
			fi, err := os.Stat(p)
			if err != nil {
				return fmt.Errorf("stat local %s: %w", p, err)
			}
			if fi.IsDir() {
				if err := c.sftpClient.MkdirAll(remotePath); err != nil {
					return fmt.Errorf("mkdir %s: %w", remotePath, err)
				}
				res.DirsCreated++
				return nil
			}
			if err := c.sftpClient.MkdirAll(path.Dir(remotePath)); err != nil {
				return fmt.Errorf("mkdir %s: %w", path.Dir(remotePath), err)
			}
			tracker.SetCurrentFile(filepath.Base(p))
			written, err := uploadSingleFile(ctx, c.sftpClient, p, remotePath, func(n int64) {
				tracker.AddBytes(n)
			})
			if err != nil {
				return err
			}
			res.FilesUploaded++
			res.BytesUploaded += written
			tracker.MarkFileDone()
			return nil
		})
		if walkErr != nil {
			if errors.Is(walkErr, context.Canceled) || ctx.Err() != nil {
				res.Canceled = true
				return res, nil
			}
			return res, walkErr
		}
	}
	tracker.Finish()
	return res, nil
}

func uploadSingleFile(ctx context.Context, client *sftp.Client, localPath, remotePath string, onChunk func(int64)) (int64, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
	}
	src, err := os.Open(localPath)
	if err != nil {
		return 0, fmt.Errorf("open local %s: %w", localPath, err)
	}
	defer src.Close()

	dst, err := client.OpenFile(remotePath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC)
	if err != nil {
		return 0, fmt.Errorf("open remote %s: %w", remotePath, err)
	}
	reader := &progressReader{ctx: ctx, r: src, onChunk: onChunk}
	n, copyErr := io.Copy(dst, reader)
	closeErr := dst.Close()
	if errors.Is(copyErr, context.Canceled) || (ctx != nil && ctx.Err() != nil) {
		_ = client.Remove(remotePath)
		return n, context.Canceled
	}
	if copyErr != nil {
		return n, fmt.Errorf("upload %s: %w", remotePath, copyErr)
	}
	if closeErr != nil {
		return n, fmt.Errorf("close remote %s: %w", remotePath, closeErr)
	}
	return n, nil
}

// DownloadResult summarizes an SFTP download operation.
type DownloadResult struct {
	LocalPath       string `json:"localPath"`
	FilesDownloaded int    `json:"filesDownloaded"`
	DirsCreated     int    `json:"dirsCreated"`
	BytesDownloaded int64  `json:"bytesDownloaded"`
	Canceled        bool   `json:"canceled"`
}

// DownloadPath downloads a remote file to localTarget, or recursively downloads a remote directory into localTarget/<dirname>.
func (m *Manager) DownloadPath(connID, remotePath, localTarget string) (*DownloadResult, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return nil, err
	}
	cleanRemote := NormalizeRemotePath(remotePath)
	info, err := c.sftpClient.Stat(cleanRemote)
	if err != nil {
		return nil, fmt.Errorf("stat %s: %w", cleanRemote, err)
	}
	if !info.IsDir() {
		if err := os.MkdirAll(filepath.Dir(localTarget), 0755); err != nil {
			return nil, fmt.Errorf("mkdir local %s: %w", filepath.Dir(localTarget), err)
		}
		n, err := downloadSingleFile(c.sftpClient, cleanRemote, localTarget)
		if err != nil {
			return nil, err
		}
		return &DownloadResult{
			LocalPath:       localTarget,
			FilesDownloaded: 1,
			BytesDownloaded: n,
		}, nil
	}
	name := path.Base(cleanRemote)
	if name == "" || name == "/" || name == "." {
		name = "root"
	}
	localRoot := filepath.Join(localTarget, name)
	res := &DownloadResult{LocalPath: localRoot}
	if err := downloadDirRecursive(c.sftpClient, cleanRemote, localRoot, res); err != nil {
		return res, err
	}
	return res, nil
}

func downloadDirRecursive(client *sftp.Client, remoteDir, localDir string, res *DownloadResult) error {
	if err := os.MkdirAll(localDir, 0755); err != nil {
		return fmt.Errorf("mkdir local %s: %w", localDir, err)
	}
	res.DirsCreated++

	entries, err := client.ReadDir(remoteDir)
	if err != nil {
		return fmt.Errorf("readdir %s: %w", remoteDir, err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == "." || name == ".." {
			continue
		}
		nextRemote := path.Join(remoteDir, name)
		nextLocal := filepath.Join(localDir, name)
		if entry.IsDir() {
			if err := downloadDirRecursive(client, nextRemote, nextLocal, res); err != nil {
				return err
			}
			continue
		}
		n, err := downloadSingleFile(client, nextRemote, nextLocal)
		if err != nil {
			return err
		}
		res.FilesDownloaded++
		res.BytesDownloaded += n
	}
	return nil
}

func downloadSingleFile(client *sftp.Client, remotePath, localPath string) (int64, error) {
	src, err := client.Open(remotePath)
	if err != nil {
		return 0, fmt.Errorf("open remote %s: %w", remotePath, err)
	}
	defer src.Close()

	dst, err := os.Create(localPath)
	if err != nil {
		return 0, fmt.Errorf("create local %s: %w", localPath, err)
	}
	n, copyErr := io.Copy(dst, src)
	closeErr := dst.Close()
	if copyErr != nil {
		return n, fmt.Errorf("download %s: %w", remotePath, copyErr)
	}
	if closeErr != nil {
		return n, fmt.Errorf("close local %s: %w", localPath, closeErr)
	}
	return n, nil
}

// OpenTerminal starts an interactive PTY shell over the existing SSH connection.
func (m *Manager) OpenTerminal(connID string, cols, rows int, onData func(string), onExit func(string)) (string, error) {
	c, err := m.getConn(connID)
	if err != nil {
		return "", err
	}
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}

	sess, err := c.sshClient.NewSession()
	if err != nil {
		return "", fmt.Errorf("new ssh session: %w", err)
	}

	modes := ssh.TerminalModes{
		ssh.ECHO:          1,
		ssh.TTY_OP_ISPEED: 14400,
		ssh.TTY_OP_OSPEED: 14400,
	}
	if err := sess.RequestPty("xterm-256color", rows, cols, modes); err != nil {
		_ = sess.Close()
		return "", fmt.Errorf("request pty: %w", err)
	}

	stdin, err := sess.StdinPipe()
	if err != nil {
		_ = sess.Close()
		return "", fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := sess.StdoutPipe()
	if err != nil {
		_ = sess.Close()
		return "", fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		_ = sess.Close()
		return "", fmt.Errorf("stderr pipe: %w", err)
	}

	if err := sess.Shell(); err != nil {
		_ = sess.Close()
		return "", fmt.Errorf("start shell: %w", err)
	}

	t := &terminalSession{
		id:      newID("term"),
		connID:  connID,
		session: sess,
		stdin:   stdin,
	}

	m.mu.Lock()
	m.terms[t.id] = t
	m.mu.Unlock()

	emitChunk := func(b []byte) {
		if len(b) == 0 || onData == nil {
			return
		}
		encoded := base64.StdEncoding.EncodeToString(b)
		t.mu.Lock()
		onData(encoded)
		t.mu.Unlock()
	}

	var pumpWG sync.WaitGroup
	pump := func(r io.Reader) {
		defer pumpWG.Done()
		buf := make([]byte, 16*1024)
		for {
			n, readErr := r.Read(buf)
			if n > 0 {
				emitChunk(buf[:n])
			}
			if readErr != nil {
				return
			}
		}
	}

	pumpWG.Add(2)
	go pump(stdout)
	go pump(stderr)

	go func() {
		waitErr := sess.Wait()
		pumpWG.Wait()

		m.mu.Lock()
		delete(m.terms, t.id)
		m.mu.Unlock()
		t.close()

		if onExit != nil {
			reason := ""
			if waitErr != nil {
				reason = waitErr.Error()
			}
			onExit(reason)
		}
	}()

	return t.id, nil
}

// WriteTerminal sends keyboard/paste input to an active PTY terminal.
func (m *Manager) WriteTerminal(termID, data string) error {
	m.mu.RLock()
	t, ok := m.terms[termID]
	m.mu.RUnlock()
	if !ok {
		return fmt.Errorf("terminal session not found: %s", termID)
	}
	_, err := io.WriteString(t.stdin, data)
	return err
}

// ResizeTerminal updates the PTY window dimensions.
func (m *Manager) ResizeTerminal(termID string, cols, rows int) error {
	m.mu.RLock()
	t, ok := m.terms[termID]
	m.mu.RUnlock()
	if !ok {
		return nil
	}
	if cols <= 0 || rows <= 0 {
		return nil
	}
	return t.session.WindowChange(rows, cols)
}

// CloseTerminal closes a single PTY terminal session.
func (m *Manager) CloseTerminal(termID string) error {
	m.mu.Lock()
	t, ok := m.terms[termID]
	if ok {
		delete(m.terms, termID)
	}
	m.mu.Unlock()
	if t != nil {
		t.close()
	}
	return nil
}

// LoadDefaultSSHConfig reads ~/.ssh/config and returns parsed hosts.
func LoadDefaultSSHConfig() ([]HostConfig, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	cfgPath := filepath.Join(home, ".ssh", "config")
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	return ParseSSHConfig(string(data)), nil
}

// ParseSSHConfig parses standard OpenSSH config Host blocks into HostConfig entries.
func ParseSSHConfig(raw string) []HostConfig {
	defaultUser := currentLocalUsername()
	var results []HostConfig
	var current *HostConfig

	flush := func() {
		if current == nil {
			return
		}
		if strings.TrimSpace(current.Host) == "" {
			current.Host = current.Name
		}
		if current.Port <= 0 {
			current.Port = 22
		}
		if strings.TrimSpace(current.User) == "" {
			current.User = defaultUser
		}
		if current.InitialPath == "" {
			current.InitialPath = "/"
		}
		results = append(results, *current)
		current = nil
	}

	scanner := bufio.NewScanner(strings.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val := splitConfigKV(line)
		if key == "" {
			continue
		}
		switch strings.ToLower(key) {
		case "host":
			flush()
			aliases := strings.Fields(val)
			var chosen string
			for _, a := range aliases {
				if !strings.ContainsAny(a, "*?!") {
					chosen = a
					break
				}
			}
			if chosen == "" {
				continue
			}
			current = &HostConfig{
				ID:          "sshcfg:" + chosen,
				Name:        chosen,
				Port:        22,
				AuthType:    "key",
				InitialPath: "/",
				Source:      "ssh_config",
			}
		case "hostname":
			if current != nil {
				current.Host = trimQuotes(val)
			}
		case "user":
			if current != nil {
				current.User = trimQuotes(val)
			}
		case "port":
			if current != nil {
				if p, err := strconv.Atoi(trimQuotes(val)); err == nil && p > 0 {
					current.Port = p
				}
			}
		case "identityfile":
			if current != nil && current.KeyPath == "" {
				current.KeyPath = trimQuotes(val)
			}
		}
	}
	flush()
	return results
}

func splitConfigKV(line string) (string, string) {
	inQuotes := false
	for i := 0; i < len(line); i++ {
		if line[i] == '"' {
			inQuotes = !inQuotes
		} else if line[i] == '#' && !inQuotes {
			line = strings.TrimSpace(line[:i])
			break
		}
	}
	if line == "" {
		return "", ""
	}
	idx := strings.IndexAny(line, " \t=")
	if idx < 0 {
		return line, ""
	}
	key := strings.TrimSpace(line[:idx])
	rest := strings.TrimSpace(line[idx+1:])
	rest = strings.TrimLeft(rest, "= \t")
	return key, strings.TrimSpace(rest)
}

func trimQuotes(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return s[1 : len(s)-1]
	}
	return s
}

// HostStore persists user-created SSH hosts in ~/.zterm/hosts.json.
type HostStore struct {
	mu       sync.Mutex
	filePath string
}

// NewHostStore creates a store backed by ~/.zterm/hosts.json.
func NewHostStore() (*HostStore, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(home, ".zterm")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	return &HostStore{
		filePath: filepath.Join(dir, "hosts.json"),
	}, nil
}

// List returns all saved custom hosts.
func (s *HostStore) List() ([]HostConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readLocked()
}

// Save inserts or updates a host configuration.
func (s *HostStore) Save(cfg HostConfig) (HostConfig, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	hosts, err := s.readLocked()
	if err != nil {
		return HostConfig{}, err
	}
	if cfg.ID == "" || strings.HasPrefix(cfg.ID, "sshcfg:") {
		cfg.ID = newID("host")
	}
	if cfg.Port <= 0 {
		cfg.Port = 22
	}
	if strings.TrimSpace(cfg.User) == "" {
		cfg.User = "root"
	}
	if cfg.AuthType == "" {
		cfg.AuthType = "key"
	}
	if cfg.InitialPath == "" {
		cfg.InitialPath = "/"
	}
	cfg.Source = "saved"

	updated := false
	for i := range hosts {
		if hosts[i].ID == cfg.ID {
			hosts[i] = cfg
			updated = true
			break
		}
	}
	if !updated {
		hosts = append(hosts, cfg)
	}

	if err := s.writeLocked(hosts); err != nil {
		return HostConfig{}, err
	}
	return cfg, nil
}

// Delete removes a saved host by ID.
func (s *HostStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	hosts, err := s.readLocked()
	if err != nil {
		return err
	}
	filtered := make([]HostConfig, 0, len(hosts))
	for _, h := range hosts {
		if h.ID != id {
			filtered = append(filtered, h)
		}
	}
	return s.writeLocked(filtered)
}

func (s *HostStore) readLocked() ([]HostConfig, error) {
	data, err := os.ReadFile(s.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, nil
	}
	var hosts []HostConfig
	if err := json.Unmarshal(data, &hosts); err != nil {
		return nil, err
	}
	return hosts, nil
}

func (s *HostStore) writeLocked(hosts []HostConfig) error {
	data, err := json.MarshalIndent(hosts, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(s.filePath, data, 0600)
}

// HostWorkspace remembers open editor files and the last SFTP root directory per server.
type HostWorkspace struct {
	OpenFiles  []string `json:"openFiles"`
	ActiveFile string   `json:"activeFile"`
	RootPath   string   `json:"rootPath"`
}

// WorkspaceStore persists per-host workspace state in ~/.zterm/workspace.json.
type WorkspaceStore struct {
	mu       sync.Mutex
	filePath string
}

// NewWorkspaceStore creates a store backed by ~/.zterm/workspace.json.
func NewWorkspaceStore() (*WorkspaceStore, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(home, ".zterm")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	return NewWorkspaceStoreAt(filepath.Join(dir, "workspace.json")), nil
}

// NewWorkspaceStoreAt creates a WorkspaceStore at a custom file path.
func NewWorkspaceStoreAt(filePath string) *WorkspaceStore {
	return &WorkspaceStore{filePath: filePath}
}

// Get returns the saved workspace state for hostKey.
func (s *WorkspaceStore) Get(hostKey string) (HostWorkspace, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	all, err := s.readAllLocked()
	if err != nil {
		return HostWorkspace{}, err
	}
	return all[hostKey], nil
}

// Save stores the workspace state for hostKey.
func (s *WorkspaceStore) Save(hostKey string, ws HostWorkspace) error {
	if strings.TrimSpace(hostKey) == "" {
		return errors.New("hostKey cannot be empty")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	all, err := s.readAllLocked()
	if err != nil {
		return err
	}
	if all == nil {
		all = make(map[string]HostWorkspace)
	}
	all[hostKey] = ws
	data, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(s.filePath, data, 0600)
}

func (s *WorkspaceStore) readAllLocked() (map[string]HostWorkspace, error) {
	data, err := os.ReadFile(s.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return map[string]HostWorkspace{}, nil
		}
		return nil, err
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return map[string]HostWorkspace{}, nil
	}
	var all map[string]HostWorkspace
	if err := json.Unmarshal(data, &all); err != nil {
		return nil, err
	}
	if all == nil {
		all = map[string]HostWorkspace{}
	}
	return all, nil
}
