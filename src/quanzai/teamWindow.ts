import { BrowserWindow } from 'electron';
import path from 'node:path';

const PRELOAD = path.join(__dirname, 'preload.cjs');
const PAGE = path.join(__dirname, 'team.html');

let teamWin: BrowserWindow | null = null;

/**
 * 团队工作台窗口：独立于编码主窗，frame:false 以便复刻截图里顶栏内的 − □ ×。
 * 关闭时只销毁自己，不影响编码主窗。
 */
export function createTeamWindow(): BrowserWindow {
  if (teamWin && !teamWin.isDestroyed()) {
    if (teamWin.isMinimized()) teamWin.restore();
    teamWin.focus();
    return teamWin;
  }
  teamWin = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    frame: false,
    title: 'AgentTeam',
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  void teamWin.loadFile(PAGE);
  teamWin.on('closed', () => {
    teamWin = null;
  });
  return teamWin;
}

export function closeTeamWindow(): void {
  if (teamWin && !teamWin.isDestroyed()) teamWin.close();
}

export function focusTeamWindow(): void {
  if (teamWin && !teamWin.isDestroyed()) teamWin.focus();
}
