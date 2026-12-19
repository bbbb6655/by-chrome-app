import { BrowserWindow, screen } from "electron";
import logger from "../../logger/logger";

// 全部环境共用一个只读标识，不修改网页、标签标题或浏览器配置。
const badgeHtml = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
  body { margin:0; display:flex; justify-content:flex-end; font:600 12px/18px "Microsoft YaHei UI",sans-serif; }
  div { display:flex; align-items:center; gap:8px; min-width:0; padding:3px 10px;
    background:#162c46; color:#fff; border:1px solid #ffffff66; border-radius:8px; }
  b, span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  b { color:#85e1db; }
  span { border-left:1px solid #ffffff55; padding-left:8px; }
  span:empty { display:none; }
</style><div><b></b><span></span></div></html>`;

export default class WindowBadge {
  constructor(windows, api, onForeground) {
    this.windows = windows;
    this.api = api;
    this.onForeground = onForeground;
  }

  start() {
    if (this.timer) return;
    const tick = async () => {
      const timer = this.timer;
      try {
        const changed = await this.refresh();
        if (timer !== this.timer) return;
        // 切换或移动时快速跟随，静止后减少原生窗口查询和跨进程通信。
        this.interval = changed ? 150 : Math.min(750, this.interval + 150);
        this.timer = setTimeout(tick, this.interval);
      } catch (err) {
        if (timer !== this.timer) return;
        this.stop();
        logger.error(`显示环境标识失败: ${err.message}`);
      }
    };
    this.interval = 150;
    this.timer = setTimeout(tick, this.interval);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.badge?.destroy();
    this.badge = null;
    this.label = null;
    this.position = null;
  }

  async refresh() {
    if (this.busy) return;
    const hwnd = this.api.getForegroundWindow();
    const info = hwnd && this.api.getHwndInfo(hwnd);
    this.onForeground(info?.pid);
    const item = info?.className === "Chrome_WidgetWin_1" && !info.parentHwnd &&
      this.findWindow(info.pid);
    if (!item || !info.isVisible || !Number.isFinite(info.left) || info.style & 0x20000000) {
      if (this.position) {
        this.badge?.hide();
        this.position = null;
        return true;
      }
      return;
    }

    const position = [hwnd, info.left, info.top, info.right, info.bottom].join(",");
    if (this.position === position && this.name === item.name && this.remark === item.remark) return;
    // Chrome 句柄给出物理像素，Electron 窗口按屏幕缩放后的坐标定位。
    const rect = screen.screenToDipRect(null, {
      x: info.left, y: info.top, width: info.right - info.left, height: info.bottom - info.top
    });
    const width = Math.max(80, Math.min(720, rect.width - 180));
    const x = rect.x + rect.width - width - 148;
    const y = rect.y + 10;
    this.busy = true;
    try {
      if (!this.badge) {
        this.badge = new BrowserWindow({
          width, height: 26, x, y, frame: false, transparent: true, show: false,
          focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
          webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
        });
        this.badge.setIgnoreMouseEvents(true);
        await this.badge.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(badgeHtml));
      }
      const badge = this.badge;
      if (!badge) return;
      const label = JSON.stringify([item.name || "未命名", item.remark?.trim() || ""]);
      if (this.label !== label) {
        badge.hide();
        this.position = null;
        await badge.webContents.executeJavaScript(`
          [document.querySelector("b").textContent, document.querySelector("span").textContent] = ${label};
        `);
        if (badge.isDestroyed()) return;
        this.label = label;
      }
      if (this.api.getForegroundWindow() !== hwnd || this.windows.get(item.id) !== item) return;
      const bounds = badge.getBounds();
      if (bounds.x !== x || bounds.y !== y || bounds.width !== width) {
        badge.setBounds({ x, y, width, height: 26 });
      }
      if (!badge.isVisible()) badge.showInactive();
      this.position = position;
      this.name = item.name;
      this.remark = item.remark;
      return true;
    } finally {
      this.busy = false;
    }
  }

  findWindow(pid) {
    for (const win of this.windows.values()) {
      if (win.pid === pid && win.child.exitCode === null && win.child.signalCode === null) return win;
    }
  }
}
