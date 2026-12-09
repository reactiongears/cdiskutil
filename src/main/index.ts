import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';

// CDU001 stub. The real composition root arrives with CDU032a and the window hardening with CDU018.
function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => win.show());

  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(join(import.meta.dirname, '../renderer/index.html'));
  }
  return win;
}

void app.whenReady().then(() => {
  if (process.env['CDU_SELFTEST'] === '1') {
    // The smoke self-test lands with CDU018; until then the exit code is a failure.
    console.error('smoke:selftest not implemented (CDU018)');
    app.exit(1);
    return;
  }
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});
