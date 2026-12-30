import { BrowserWindow, Menu, app, ipcMain, screen } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/** 桌面精灵可用尺寸，同时作为窗口边长（DIP）；128 为默认，占屏面积为原 256 的四分之一 */
export const PET_SIZES = [64, 128, 256, 512] as const;

/** 动作状态：与渲染层 pet.js 的 STATES 保持一致 */
export const PET_ACTIONS: { key: string; label: string }[] = [
  { key: 'think', label: '思考' },
  { key: 'work', label: '专注工作' },
  { key: 'happy', label: '喜' },
  { key: 'angry', label: '怒' },
  { key: 'sad', label: '哀' },
  { key: 'joy', label: '乐' },
  { key: 'celebrate', label: '完成庆祝' },
  { key: 'greet', label: '打招呼' },
];

/** 单击/双击可绑定的行为；none 表示不响应 */
export type PetClickAction = 'greet' | 'assistant' | 'none';
export type PetDblclickAction = 'float' | 'main' | 'assistant' | 'none';

/** 桌面精灵配置，持久化在 settings.json 的 pet 字段（与设置页同源） */
export interface PetSettings {
  enabled: boolean;
  size: number;
  alwaysOnTop: boolean;
  pauseWhenHidden: boolean;
  contextMenu: boolean;
  clickAction: PetClickAction;
  dblclickAction: PetDblclickAction;
  name: string;
  greeting: string;
}

export const DEFAULT_PET_SETTINGS: PetSettings = {
  enabled: true,
  size: 128,
  alwaysOnTop: true,
  pauseWhenHidden: true,
  contextMenu: true,
  clickAction: 'greet',
  dblclickAction: 'float',
  name: '全崽',
  greeting: '你好，我是全崽',
};

interface PetState {
  enabled: boolean;
  size: number;
  x: number | null;
  y: number | null;
}

const DEFAULT_STATE: PetState = { enabled: false, size: 128, x: null, y: null };

/** 主进程提供给精灵的外部能力，全部走回调，避免精灵反向依赖主进程模块 */
export interface PetHost {
  /** 打开主窗口 */
  openMain: () => void;
  /** 主窗口的助手面板：打开并预填文本 */
  openAssistant: (prompt?: string) => void;
  /** 独立的小助手窗口：不打断主界面，同样只预填不发送 */
  openAssistantWindow: (prompt?: string) => void;
  /** 打开设置中心的「桌面精灵」分区 */
  openSettings: () => void;
  /** 读当前配置（settings.json 的 pet 字段），每次现读保证与设置页同源 */
  getConfig: () => PetSettings;
  /** 只负责持久化配置；窗口效果由 DesktopPet 自己应用 */
  updateConfig: (patch: Partial<PetSettings>) => void;
}

/**
 * 桌面精灵：透明置顶、无边框的小窗，加载 quanquan-pet-idle 系列素材。
 * 拖拽、右键菜单、尺寸切换全部走主进程，渲染层只发事件。
 */
export class DesktopPet {
  private win: BrowserWindow | null = null;
  private state: PetState;
  private dragTimer: NodeJS.Timeout | null = null;
  private grabX = 0;
  private grabY = 0;
  private ipcBound = false;

  constructor(
    private readonly stateFile: string,
    private readonly host: PetHost,
  ) {
    this.state = this.read();
  }

  /** 读取配置并把非法值夹回默认，保证窗口尺寸永远合法 */
  private config(): PetSettings {
    const raw = this.host.getConfig();
    const size = PET_SIZES.includes(raw.size as never) ? raw.size : DEFAULT_PET_SETTINGS.size;
    return { ...DEFAULT_PET_SETTINGS, ...raw, size };
  }

  private read(): PetState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<PetState>;
      const size = PET_SIZES.includes(raw.size as never) ? Number(raw.size) : DEFAULT_STATE.size;
      return {
        enabled: raw.enabled !== false,
        size,
        x: typeof raw.x === 'number' ? raw.x : null,
        y: typeof raw.y === 'number' ? raw.y : null,
      };
    } catch {
      return { ...DEFAULT_STATE, enabled: true };
    }
  }

  private write(): void {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      /* 状态写入失败不影响精灵运行 */
    }
  }

  isVisible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  /** 启动时调用：按上次状态恢复；默认落在主屏右下角 */
  create(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      return;
    }
    const size = this.config().size;
    this.state.size = size;
    this.bindIpc();
    const win = new BrowserWindow({
      width: size,
      height: size,
      x: this.state.x ?? undefined,
      y: this.state.y ?? undefined,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      title: '全帧引擎 桌面精灵',
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.win = win;
    win.setAlwaysOnTop(this.config().alwaysOnTop, 'floating');
    win.setMenu(null);
    // Windows 上透明窗口在 show 之前调 setPosition 会被忽略（窗口停在系统默认位置），
    // 所以定位必须放到显示之后；否则换屏 / 拔掉副屏后精灵会留在看不见的地方
    win.loadFile(path.join(app.getAppPath(), 'src/desktop/renderer/pet.html'));
    win.once('ready-to-show', () => {
      win.showInactive();
      this.applyInitialPosition();
    });
    win.on('closed', () => {
      this.win = null;
    });
  }

  show(): void {
    if (!this.win || this.win.isDestroyed()) {
      this.state.enabled = true;
      this.write();
      this.create();
      return;
    }
    this.state.enabled = true;
    this.write();
    this.win.showInactive();
  }

  hide(): void {
    this.state.enabled = false;
    this.write();
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  toggle(): void {
    this.isVisible() ? this.hide() : this.show();
  }

  /** 托盘/设置页切换显隐：先写回配置再应用，避免配置与窗口状态双源 */
  setEnabled(on: boolean): void {
    this.host.updateConfig({ enabled: on });
    this.applySettings({ ...this.config(), enabled: on });
  }

  /** 设置保存后即时生效：显隐 / 尺寸 / 置顶 / 暂停策略，无需重启 */
  applySettings(next: PetSettings): void {
    const config: PetSettings = { ...DEFAULT_PET_SETTINGS, ...next };
    config.size = PET_SIZES.includes(config.size as never) ? config.size : DEFAULT_PET_SETTINGS.size;
    if (!config.enabled) {
      this.hide();
      return;
    }
    if (!this.win || this.win.isDestroyed()) {
      this.create();
    } else {
      if (this.state.size !== config.size) this.setSize(config.size);
      this.win.setAlwaysOnTop(config.alwaysOnTop, 'floating');
      if (!this.win.isVisible()) this.win.showInactive();
    }
    this.state.enabled = true;
    this.write();
    this.win?.webContents.send('pet:config', config);
  }

  /** 单击/双击的行为分发单点在主进程，渲染层只上报 kind */
  handleClick(kind: 'single' | 'double'): void {
    const config = this.config();
    if (kind === 'single') {
      if (config.clickAction === 'greet') {
        this.play('greet');
        this.say(config.greeting);
      } else if (config.clickAction === 'assistant') {
        this.host.openAssistant(config.greeting);
      }
      return;
    }
    if (config.dblclickAction === 'float') this.host.openAssistantWindow(config.greeting);
    else if (config.dblclickAction === 'main') this.host.openMain();
    else if (config.dblclickAction === 'assistant') this.host.openAssistant(config.greeting);
  }

  /** 头顶气泡：渲染层只负责显示与淡出 */
  private say(text: string): void {
    if (!text || !this.win || this.win.isDestroyed()) return;
    this.win.webContents.send('pet:say', text);
  }

  setSize(next: number): void {
    const size = PET_SIZES.includes(next as never) ? next : DEFAULT_PET_SETTINGS.size;
    // 配置已是该尺寸时不再回写，避免设置页保存与菜单切换互相触发
    if (this.config().size !== size) this.host.updateConfig({ size });
    this.applySize(size);
  }

  private applySize(size: number): void {
    this.state.size = size;
    this.write();
    if (this.win && !this.win.isDestroyed()) {
      const [x, y] = this.win.getPosition();
      // Windows 上不可调整大小的窗口 setSize 缩小时会被忽略，临时放开再收回
      this.win.setResizable(true);
      this.win.setSize(size, size, false);
      this.win.setResizable(false);
      this.moveTo(x, y);
      this.win.webContents.send('pet:size', size);
    }
  }

  destroy(): void {
    this.stopDrag();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  /** 放回主屏右下角，留 32px 边距 */
  private resetPosition(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const area = screen.getPrimaryDisplay().workArea;
    const [w, h] = this.win.getSize();
    this.moveTo(
      Math.round(area.x + area.width - w - 32),
      Math.round(area.y + area.height - h - 32),
    );
  }

  /** 恢复保存位置：坐标不在任何屏幕里时回主屏右下角，避免精灵跑到看不见的地方 */
  private applyInitialPosition(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const { x, y, size } = this.state;
    if (x !== null && y !== null) {
      const visible = screen.getAllDisplays().some((display) => {
        const area = display.workArea;
        const cx = x + size / 2;
        const cy = y + size / 2;
        return cx >= area.x && cx <= area.x + area.width && cy >= area.y && cy <= area.y + area.height;
      });
      if (visible) {
        this.moveTo(x, y);
        return;
      }
    }
    this.resetPosition();
  }

  /** 移动到指定坐标：先夹到所在屏幕工作区内，再以窗口真实位置回写状态 */
  private moveTo(x: number, y: number): void {
    if (!this.win || this.win.isDestroyed()) return;
    const [w, h] = this.win.getSize();
    const area = screen.getDisplayNearestPoint({ x, y }).workArea;
    const cx = Math.min(Math.max(x, area.x), area.x + area.width - w);
    const cy = Math.min(Math.max(y, area.y), area.y + area.height - h);
    this.win.setPosition(Math.round(cx), Math.round(cy), false);
    const [ax, ay] = this.win.getPosition();
    this.state.x = ax;
    this.state.y = ay;
    this.write();
  }

  private startDrag(): void {
    if (!this.win || this.win.isDestroyed() || this.dragTimer) return;
    const cursor = screen.getCursorScreenPoint();
    const [wx, wy] = this.win.getPosition();
    this.grabX = cursor.x - wx;
    this.grabY = cursor.y - wy;
    // 用主进程定时读取光标，比逐帧 IPC 更平滑，也不依赖鼠标是否还在窗口内
    this.dragTimer = setInterval(() => {
      if (!this.win || this.win.isDestroyed()) {
        this.stopDrag();
        return;
      }
      const point = screen.getCursorScreenPoint();
      this.win.setPosition(Math.round(point.x - this.grabX), Math.round(point.y - this.grabY), false);
    }, 16);
  }

  private stopDrag(): void {
    if (this.dragTimer) {
      clearInterval(this.dragTimer);
      this.dragTimer = null;
    }
    if (this.win && !this.win.isDestroyed()) {
      const [x, y] = this.win.getPosition();
      this.state.x = x;
      this.state.y = y;
      this.state.enabled = true;
      this.write();
    }  }

  private popupMenu(): void {
    if (!this.win || this.win.isDestroyed()) return;
    const config = this.config();
    // 是否弹菜单由主进程单点判定，渲染层只上报
    if (!config.contextMenu) return;
    const clickItems: { label: string; value: PetClickAction }[] = [
      { label: '打招呼', value: 'greet' },
      { label: '打开助手', value: 'assistant' },
      { label: '无动作', value: 'none' },
    ];
    const dblclickItems: { label: string; value: PetDblclickAction }[] = [
      { label: '小助手窗口', value: 'float' },
      { label: '打开主窗口', value: 'main' },
      { label: '主窗口助手', value: 'assistant' },
      { label: '无动作', value: 'none' },
    ];
    const menu = Menu.buildFromTemplate([
      { label: config.name, enabled: false },
      { type: 'separator' },
      {
        label: '动作',
        submenu: PET_ACTIONS.map((action) => ({
          label: action.label,
          click: () => this.play(action.key),
        })),
      },
      { type: 'separator' },
      {
        label: '尺寸',
        submenu: PET_SIZES.map((size) => ({
          label: `${size}px`,
          type: 'radio' as const,
          checked: config.size === size,
          click: () => this.setSize(size),
        })),
      },
      {
        label: '单击行为',
        submenu: clickItems.map((item) => ({
          label: item.label,
          type: 'radio' as const,
          checked: config.clickAction === item.value,
          click: () => this.host.updateConfig({ clickAction: item.value }),
        })),
      },
      {
        label: '双击行为',
        submenu: dblclickItems.map((item) => ({
          label: item.label,
          type: 'radio' as const,
          checked: config.dblclickAction === item.value,
          click: () => this.host.updateConfig({ dblclickAction: item.value }),
        })),
      },
      { type: 'separator' },
      { label: '回到右下角', click: () => this.resetPosition() },
      { label: '桌面精灵设置…', click: () => this.host.openSettings() },
      { label: '打开全帧引擎', click: () => this.host.openMain() },
      { label: '隐藏精灵', click: () => this.setEnabled(false) },
    ]);
    // 原生菜单弹出期间渲染进程消息被阻塞，先暂停帧播放，关闭后恢复
    this.win.webContents.send('pet:pause');
    menu.on('menu-will-close', () => {
      if (this.win && !this.win.isDestroyed()) this.win.webContents.send('pet:resume');
    });
    menu.popup({ window: this.win });
  }

  /** 播放指定状态动画；外部（主进程业务事件）也可直接调用 */
  play(action: string): void {
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send('pet:action', action);
  }

  private bindIpc(): void {
    if (this.ipcBound) return;
    this.ipcBound = true;
    ipcMain.on('pet:drag-start', () => this.startDrag());
    ipcMain.on('pet:drag-end', () => this.stopDrag());
    ipcMain.on('pet:menu', () => this.popupMenu());
    ipcMain.on('pet:open', () => this.host.openMain());
    ipcMain.on('pet:hide', () => this.hide());
    ipcMain.on('pet:resize', (_event, size: number) => this.setSize(size));
    ipcMain.handle('pet:state', () => ({ size: this.state.size, visible: this.isVisible() }));
    ipcMain.handle('pet:config', () => this.config());
    ipcMain.on('pet:click', (_event, kind: string) => this.handleClick(kind === 'double' ? 'double' : 'single'));
    ipcMain.on('pet:reset-position', () => this.resetPosition());
  }
}
