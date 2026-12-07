package sshclient

import (
	"path/filepath"
	"testing"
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
