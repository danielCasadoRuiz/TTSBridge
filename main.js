const { app, BrowserWindow } = require("electron");
const path = require("path");

let win = null;

function createWindow() {
    win = new BrowserWindow({
        width: 800,
        height: 600,
        show: false,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            backgroundThrottling: false
        }
    });

    win.loadFile(path.join(__dirname, "bridge.html"));

    win.webContents.on("did-finish-load", () => {
        console.log("[Electron] bridge carregat");
    });

    win.on("closed", () => {
        win = null;
    });
}

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
    app.quit();
});