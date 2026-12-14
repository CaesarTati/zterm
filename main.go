package main

import (
	"embed"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
)

//go:embed all:frontend/dist
var assets embed.FS

func main() {
	app := NewApp()
	startState := options.Normal
	if app.windowState.Maximised {
		startState = options.Maximised
	}

	err := wails.Run(&options.App{
		Title:            "zterm",
		Width:            app.windowState.Width,
		Height:           app.windowState.Height,
		MinWidth:         960,
		MinHeight:        640,
		WindowStartState: startState,
		AssetServer: &assetserver.Options{
			Assets: assets,
		},
		BackgroundColour: &options.RGBA{R: 24, G: 24, B: 27, A: 255},
		OnStartup:        app.startup,
		OnBeforeClose:    app.beforeClose,
		OnShutdown:       app.shutdown,
		DragAndDrop: &options.DragAndDrop{
			EnableFileDrop:     true,
			DisableWebViewDrop: false,
			CSSDropProperty:    "--wails-drop-target",
			CSSDropValue:       "drop",
		},
		Bind: []interface{}{
			app,
		},
		Windows: &windows.Options{
			Theme: windows.Dark,
			CustomTheme: &windows.ThemeSettings{
				DarkModeTitleBar:          windows.RGB(24, 24, 27),
				DarkModeTitleBarInactive:  windows.RGB(24, 24, 27),
				DarkModeTitleText:         windows.RGB(212, 212, 216),
				DarkModeTitleTextInactive: windows.RGB(113, 113, 122),
				DarkModeBorder:            windows.RGB(39, 39, 42),
				DarkModeBorderInactive:    windows.RGB(39, 39, 42),
			},
		},
	})
	if err != nil {
		println("Error:", err.Error())
	}
}
