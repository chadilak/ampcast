import {
    app,
    components,
    desktopCapturer,
    ipcMain,
    protocol,
    safeStorage,
    shell,
    BrowserWindow,
    Menu,
    nativeImage,
} from 'electron';
import electronUpdater from 'electron-updater';
import log from 'electron-log';
import contextMenu from 'electron-context-menu';
import unhandled from 'electron-unhandled';
import windowStateKeeper from 'electron-window-state';
import Store from 'electron-store';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {__dirname} from './config.js';
import server from './server.js';
import store from './store.js';
import menu from './menu.js';

const {autoUpdater} = electronUpdater;

unhandled();

if (!app.requestSingleInstanceLock()) {
    app.quit();
}

const appIcon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
appIcon.setTemplateImage(true);

const loginUrls = [
    'https://authorize.music.apple.com/',
    'https://accounts.spotify.com/authorize',
    'https://accounts.google.com/',
    'https://app.plex.tv/auth',
    'https://www.last.fm/api/auth',
    'https://oauth.ibroadcast.com/authorize',
    'https://secure.soundcloud.com/authorize',
];

let mainWindow;

async function createSplashScreen(mainWindowState) {
    const {x, y, width, height} = mainWindowState;

    const splash = new BrowserWindow({
        x: x + Math.floor((width - 512) / 2),
        y: y + Math.floor((height - 512) / 2),
        width: 512,
        height: 512,
        transparent: true,
        frame: false,
        alwaysOnTop: true,
        skipTaskbar: true,
    });
    await splash.loadFile(path.join(__dirname, 'splash.html'));
    if (mainWindowState.isMaximized) {
        splash.center();
    }
    splash.show();
    return splash;
}

async function createMainWindow(url, mainWindowState) {
    const {x, y, width, height} = mainWindowState;

    mainWindow = new BrowserWindow({
        show: false,
        x,
        y,
        width,
        height,
        minWidth: 800,
        minHeight: 600,
        icon: appIcon,
        backgroundColor: '#32312f',
        frame: false,
        webPreferences: {
            devTools: true,
            preload: path.join(__dirname, 'preload.js'),
        },
    });

    mainWindow.webContents.setWindowOpenHandler(({url}) => {
        if (url === `http://localhost:${server.port}/#mini-player`) {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    backgroundColor: '#32312f',
                    titleBarStyle: 'hidden',
                    minimizable: false,
                    maximizable: false,
                    alwaysOnTop: true,
                    skipTaskbar: true,
                    webPreferences: {
                        preload: path.join(__dirname, 'preload.js'),
                    },
                },
            };
        } else if (loginUrls.some((loginUrl) => url.startsWith(loginUrl))) {
            return {
                action: 'allow',
                overrideBrowserWindowOptions: {
                    icon: appIcon,
                    minimizable: false,
                    autoHideMenuBar: true,
                    modal: true,
                },
            };
        } else {
            shell.openExternal(url);
            return {action: 'deny'};
        }
    });

    mainWindowState.manage(mainWindow);

    await mainWindow.loadURL(url);
    mainWindow.show();
}

function watchNoctaliaTheme() {
    const themePath = path.join(os.homedir(), '.config', 'ampcast', 'Themes', 'noctalia.json');
    function applyTheme() {
        try {
            const raw = fs.readFileSync(themePath, 'utf8');
            JSON.parse(raw);
            mainWindow?.webContents.send('noctalia-theme', raw);
        } catch (e) {
            console.error('[Noctalia] Failed to read theme file:', e.message);
        }
    }
    mainWindow.webContents.once('did-finish-load', () => setTimeout(applyTheme, 200));
    fs.watchFile(themePath, {persistent: false, interval: 1000}, (curr, prev) => {
        if (curr.mtimeMs !== prev.mtimeMs) applyTheme();
    });
}

function createBridge() {
    ipcMain.on('quit', () => app.quit());
    ipcMain.on('minimize', () => mainWindow?.minimize());
    ipcMain.on('toggleMaximize', () => {
        if (mainWindow?.isMaximized()) mainWindow.unmaximize();
        else mainWindow?.maximize();
    });
    ipcMain.on('setFrameColor', (_color) => {});
    ipcMain.on('setFrameTextColor', (_symbolColor) => {});
    ipcMain.on('setFontSize', (_fontSize) => {});

    ipcMain.handle('getLocalhostIP', () => {
        return server.address;
    });

    ipcMain.handle('getPreferredPort', () => {
        return store.port;
    });
    ipcMain.handle('setPreferredPort', async (_, newPort) => {
        const parsedPort = parseInt(newPort, 10);
        if (parsedPort) {
            store.port = parsedPort;
            if (server.port !== parsedPort) {
                await server.stop();
                const port = await server.start();
                const url = `http://localhost:${port}/`;
                mainWindow.loadURL(url);
            }
        } else {
            throw TypeError(`Invalid port: '${newPort}'`);
        }
    });

    const credentials = new Store({
        name: 'ampcast-credentials',
    });
    ipcMain.handle('getCredential', (_, key) => {
        try {
            const value = credentials.get(key);
            if (value) {
                const buffer = Buffer.from(value, 'latin1');
                return safeStorage.decryptString(buffer);
            }
        } catch (err) {
            console.error(err);
        }
        return '';
    });
    ipcMain.handle('setCredential', (_, key, value) => {
        try {
            const buffer = safeStorage.encryptString(value);
            credentials.set(key, buffer.toString('latin1'));
        } catch (err) {
            console.error(err);
        }
    });
    ipcMain.handle('clearCredentials', () => {
        try {
            credentials.clear();
        } catch (err) {
            console.error(err);
        }
    });

    ipcMain.handle('enable-loopback-audio', () => {
        mainWindow?.webContents.session.setDisplayMediaRequestHandler(async (_, callback) => {
            if (isMac()) {
                try {
                    const [source] = await desktopCapturer.getSources({
                        thumbnailSize: {height: 0, width: 0},
                        types: ['screen'],
                    });
                    callback(source ? {audio: 'loopback', video: source} : {});
                } catch (err) {
                    log.warn('Failed to capture system audio', err);
                    callback({});
                }
            } else {
                callback({audio: 'loopback'});
            }
        });
    });
    ipcMain.handle('disable-loopback-audio', () => {
        mainWindow?.webContents.session.setDisplayMediaRequestHandler(null);
    });
}

async function checkForUpdatesAndNotify() {
    log.transports.file.level = 'info';
    autoUpdater.logger = log;
    try {
        await autoUpdater.checkForUpdatesAndNotify();
    } catch (err) {
        log.error(err);
    }
}

app.whenReady().then(async () => {
    const mainWindowState = windowStateKeeper({
        defaultWidth: 1200,
        defaultHeight: 768,
    });
    const splash = await createSplashScreen(mainWindowState);
    try {
        const [port] = await Promise.all([server.start(), components.whenReady()]);
        const host = `http://localhost:${port}/`;

        protocol.handle('ampcast', (request) => {
            const pathname = request.url.slice('ampcast://'.length);
            if (
                pathname.startsWith('auth/spotify/callback/') ||
                pathname.startsWith('auth/soundcloud/callback/')
            ) {
                return new Response('', {
                    status: 302,
                    headers: {Location: `${host}${pathname}`},
                });
            } else {
                return new Response('<h1>Not found</h1>', {
                    headers: {
                        status: 404,
                        'content-type': 'text/html',
                    },
                });
            }
        });

        contextMenu({showSaveImageAs: true, showSelectAll: false});
        Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
        createBridge();

        await createMainWindow(host, mainWindowState);
        watchNoctaliaTheme();
        splash.destroy();
        await checkForUpdatesAndNotify();

        app.on('activate', async () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                if (!mainWindow) {
                    await createMainWindow(host, mainWindowState);
                }
            }
        });
    } catch (err) {
        splash?.destroy();
        throw err;
    }
});

app.on('window-all-closed', () => {
    if (!isMac()) {
        app.quit();
    }
});

app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) {
            mainWindow.restore();
        }
        mainWindow.show();
    }
});

function isMac() {
    return process.platform === 'darwin';
}
