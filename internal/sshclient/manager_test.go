package sshclient

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestParseSSHConfig(t *testing.T) {
	raw := `
# Global wildcard should be ignored
Host *
    ServerAliveInterval 60

Host 内网服务器
    HostName 192.168.20.233
    User root

Host prod-db
    HostName=10.0.0.12
    Port 2222
    User ubuntu
    IdentityFile "~/.ssh/prod_key" # inline comment
`
	hosts := ParseSSHConfig(raw)
	if len(hosts) != 2 {
		t.Fatalf("expected 2 hosts, got %d: %+v", len(hosts), hosts)
	}
	if hosts[0].Name != "内网服务器" || hosts[0].Host != "192.168.20.233" || hosts[0].Port != 22 || hosts[0].User != "root" {
		t.Fatalf("unexpected first host: %+v", hosts[0])
	}
	if hosts[1].Name != "prod-db" || hosts[1].Host != "10.0.0.12" || hosts[1].Port != 2222 || hosts[1].User != "ubuntu" || hosts[1].KeyPath != "~/.ssh/prod_key" {
		t.Fatalf("unexpected second host: %+v", hosts[1])
	}
}

func TestNormalizeRemotePath(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"", "/"},
		{"/", "/"},
		{"/data/game/x1/", "/data/game/x1"},
		{"data/game/x1", "/data/game/x1"},
		{`\data\game\..\logs`, "/data/logs"},
	}
	for _, tc := range cases {
		if got := NormalizeRemotePath(tc.in); got != tc.want {
			t.Errorf("NormalizeRemotePath(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestWorkspaceStoreRoundTrip(t *testing.T) {
	store := NewWorkspaceStoreAt(filepath.Join(t.TempDir(), "workspace.json"))
	hostKey := "root@192.168.20.233:22"

	want := HostWorkspace{
		OpenFiles:  []string{"/data/game/x1/cross_1/application.properties", "/data/ctl.log"},
		ActiveFile: "/data/game/x1/cross_1/application.properties",
		RootPath:   "/data/game/x1",
	}
	if err := store.Save(hostKey, want); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	got, err := store.Get(hostKey)
	if err != nil {
		t.Fatalf("Get failed: %v", err)
	}
	if got.ActiveFile != want.ActiveFile || got.RootPath != want.RootPath || len(got.OpenFiles) != len(want.OpenFiles) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for i := range want.OpenFiles {
		if got.OpenFiles[i] != want.OpenFiles[i] {
			t.Fatalf("OpenFiles[%d] = %q, want %q", i, got.OpenFiles[i], want.OpenFiles[i])
		}
	}
}

func TestCalcUploadTotals(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0755); err != nil {
		t.Fatalf("mkdir failed: %v", err)
	}
	f1 := filepath.Join(root, "a.txt")
	f2 := filepath.Join(sub, "b.bin")
	if err := os.WriteFile(f1, []byte("hello"), 0644); err != nil {
		t.Fatalf("write f1 failed: %v", err)
	}
	if err := os.WriteFile(f2, []byte("0123456789"), 0644); err != nil {
		t.Fatalf("write f2 failed: %v", err)
	}

	files, bytes := calcUploadTotals([]string{root})
	if files != 2 || bytes != 15 {
		t.Fatalf("calcUploadTotals(dir) = (%d, %d), want (2, 15)", files, bytes)
	}

	files, bytes = calcUploadTotals([]string{f1, f2})
	if files != 2 || bytes != 15 {
		t.Fatalf("calcUploadTotals(files) = (%d, %d), want (2, 15)", files, bytes)
	}
}

func TestUploadProgressTracker(t *testing.T) {
	var events []UploadProgress
	tracker := newUploadProgressTracker(2, 100, func(p UploadProgress) {
		events = append(events, p)
	})
	tracker.SetCurrentFile("a.txt")
	tracker.AddBytes(40)
	time.Sleep(10 * time.Millisecond)
	tracker.MarkFileDone()
	tracker.SetCurrentFile("b.txt")
	tracker.AddBytes(60)
	tracker.MarkFileDone()
	tracker.Finish()

	if len(events) == 0 {
		t.Fatal("expected progress events to be emitted")
	}
	last := events[len(events)-1]
	if last.Percent != 100 {
		t.Fatalf("final Percent = %v, want 100", last.Percent)
	}
	if last.BytesUploaded != 100 || last.TotalBytes != 100 {
		t.Fatalf("final bytes = %d/%d, want 100/100", last.BytesUploaded, last.TotalBytes)
	}
	if last.FilesDone != 2 || last.TotalFiles != 2 {
		t.Fatalf("final files = %d/%d, want 2/2", last.FilesDone, last.TotalFiles)
	}
	if last.SpeedBytesSec < 0 {
		t.Fatalf("final SpeedBytesSec = %v, want >= 0", last.SpeedBytesSec)
	}
}

func TestProgressReaderCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	pr := &progressReader{
		ctx: ctx,
		r:   bytes.NewReader([]byte("hello world")),
	}
	buf := make([]byte, 8)
	n, err := pr.Read(buf)
	if n != 0 || !errors.Is(err, context.Canceled) {
		t.Fatalf("Read() = (%d, %v), want (0, context.Canceled)", n, err)
	}
}

func TestManagerCancelUpload(t *testing.T) {
	m := NewManager()
	if m.CancelUpload("missing") {
		t.Fatal("expected CancelUpload on missing conn to return false")
	}

	ctx, cancel := context.WithCancel(context.Background())
	m.mu.Lock()
	m.uploads["conn-1"] = cancel
	m.mu.Unlock()

	if !m.CancelUpload("conn-1") {
		t.Fatal("expected CancelUpload on active upload to return true")
	}
	if !errors.Is(ctx.Err(), context.Canceled) {
		t.Fatalf("expected context to be canceled, got %v", ctx.Err())
	}
}
