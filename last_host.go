package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

type lastHostState struct {
	LastHostID string `json:"lastHostId"`
}

func lastHostPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".zterm", "last_host.json"), nil
}

func loadLastHostID() string {
	path, err := lastHostPath()
	if err != nil {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return ""
		}
		return ""
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return ""
	}
	var st lastHostState
	if err := json.Unmarshal(data, &st); err != nil {
		return ""
	}
	return st.LastHostID
}

func saveLastHostID(hostID string) error {
	path, err := lastHostPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(lastHostState{LastHostID: hostID}, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
