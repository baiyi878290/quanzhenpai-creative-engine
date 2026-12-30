import { BrowserWindow, WebContentsView, shell } from 'electron';
import path from 'node:path';

const safeUrl = (value: string): string => {
  const url = new URL(value || 'https://www.bing.com');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('助手浏览器仅支持 HTTP/HTTPS');
  return url.toString();
};

export class AssistantWindows {
  private floating: BrowserWindow | null = null;
  private browser: WebContentsView | null = null;
  private browserOwner: BrowserWindow | null = null;
  private browserVisible = false;

  constructor(private preload: string, private renderer: string, private icon: string | null = null) {}

  /** 独立小助手窗口；parent 为空时不挂父窗口，避免主窗口收起时被一起隐藏 */
  float(parent: BrowserWindow | null, sessionId: string, draft = ''): { ok: boolean; sessionId: string } {
    if (this.floating && !this.floating.isDestroyed()) {
      this.floating.show();
      this.floating.focus();
      this.floating.webContents.send('mcodex:assistant:float-session', { sessionId });
      if (draft) this.floating.webContents.send('mcodex:assistant:prefill', { text: draft });
      return { ok: true, sessionId };
    }
    const win = new BrowserWindow({
      width: 460,
      height: 760,
      minWidth: 340,
      minHeight: 420,
      ...(parent ? { parent } : {}),
      ...(this.icon ? { icon: this.icon } : {}),
      // 浮窗不要系统标题栏：只保留助手内容，最小化/关闭由内容头部自绘
      frame: false,
      title: '全帧引擎 AI 助手',
      backgroundColor: '#111111',
      webPreferences: { preload: this.preload, contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    this.floating = win;
    win.on('closed', () => { this.floating = null; });
    void win.loadFile(this.renderer, { query: { assistant: 'detached', sessionId } }).then(() => {
      if (draft && !win.isDestroyed()) win.webContents.send('mcodex:assistant:prefill', { text: draft });
    });
    return { ok: true, sessionId };
  }

  private layoutBrowser(): void {
    const owner = this.browserOwner;
    const view = this.browser;
    if (!owner || owner.isDestroyed() || !view || !this.browserVisible) return;
    const { width, height } = owner.getContentBounds();
    view.setBounds({ x: 174, y: 28, width: Math.max(320, width - 594), height: Math.max(240, height - 28) });
  }

  async toggleBrowser(owner: BrowserWindow, visible: boolean, url?: string): Promise<{ visible: boolean; url: string }> {
    if (!this.browser) {
      const view = new WebContentsView({
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      this.browser = view;
      view.setBackgroundColor('#ffffff');
      view.webContents.setWindowOpenHandler(({ url: target }) => {
        try { void shell.openExternal(safeUrl(target)); } catch { /* 忽略不安全链接 */ }
        return { action: 'deny' };
      });
      view.webContents.on('will-navigate', (event, target) => {
        try { safeUrl(target); } catch { event.preventDefault(); }
      });
      await view.webContents.loadURL(safeUrl(url || 'https://www.bing.com'));
    } else if (url) {
      await this.browser.webContents.loadURL(safeUrl(url));
    }
    if (this.browserOwner && this.browserOwner !== owner && !this.browserOwner.isDestroyed()) {
      this.browserOwner.contentView.removeChildView(this.browser);
      this.browserOwner.removeListener('resize', this.layoutBrowser);
    }
    this.browserOwner = owner;
    this.browserVisible = visible;
    if (visible) {
      owner.contentView.addChildView(this.browser);
      owner.on('resize', this.layoutBrowser);
      this.layoutBrowser();
    } else if (!owner.isDestroyed()) {
      owner.contentView.removeChildView(this.browser);
      owner.removeListener('resize', this.layoutBrowser);
    }
    return { visible, url: this.browser.webContents.getURL() };
  }

  state(): { floating: boolean; browserVisible: boolean; browserUrl: string } {
    return {
      floating: Boolean(this.floating && !this.floating.isDestroyed()),
      browserVisible: this.browserVisible,
      browserUrl: this.browser ? this.browser.webContents.getURL() : '',
    };
  }

  dispose(): void {
    if (this.browserOwner && !this.browserOwner.isDestroyed() && this.browser) {
      try { this.browserOwner.contentView.removeChildView(this.browser); } catch { /* 已销毁 */ }
    }
    if (this.browser) {
      try { this.browser.webContents.close(); } catch { /* 已销毁 */ }
    }
    this.browser = null;
    this.browserOwner = null;
    if (this.floating && !this.floating.isDestroyed()) this.floating.close();
  }
}

export const assistantRendererPath = (appRoot: string): string => path.join(appRoot, 'src', 'desktop', 'renderer', 'studio.html');
