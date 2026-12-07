package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

// WindowState stores the last window dimensions and maximized state in ~/.zterm/window.json.
type WindowState struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	Maximised bool `json:"maximised"`
}

func defaultWindowState() WindowState {
	return WindowState{
		Width:     1400,
		Height:    900,
		Maximised: false,
	}
}

func windowStatePath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".zterm", "window.json"), nil
}

func loadWindowState() WindowState {
	st := defaultWindowState()
	path, err := windowStatePath()
	if err != nil {
		return st
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st
		}
		return st
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return st
	}
	if err := json.Unmarshal(data, &st); err != nil {
		return defaultWindowState()
	}
	if st.Width < 960 {
		st.Width = 1400
	}
	if st.Height < 640 {
		st.Height = 900
	}
	return st
}

func saveWindowState(st WindowState) error {
	path, err := windowStatePath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	if st.Width < 960 {
		st.Width = 1400
	}
	if st.Height < 640 {
		st.Height = 900
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0600)
}
