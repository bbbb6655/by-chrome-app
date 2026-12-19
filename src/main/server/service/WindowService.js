import { WindowDB } from "../db/WindowDB";
import { ConfigDB } from "../db/ConfigDB";
import { app } from "electron";
import WSService from "./WSService";
import WindowBadge from "./WindowBadge";
import fs from "fs";
import os from "node:os";
import path from "path";
import { execSync, spawn } from "child_process";
import logger from "../../logger/logger";


import SocksServer from "./SocksServer";
import * as ProxyChain from "proxy-chain";
import { ProxyService } from "./ProxyService";
import { ProxyDB } from "../db/ProxyDB";

import { setTimeout as delay } from "node:timers/promises";
import { EventType, uIOhook, UiohookKey } from "uiohook-napi";
import { Mutex, Semaphore } from "async-mutex";
import { dbDao } from "../db/DbDao";


let windowApi;
if (app.isPackaged) {

  windowApi = require("../../window-api/build/Release/window_api.node");
} else {
  // 开发环境路径（精确计算）
  const devPath = path.resolve(
    __dirname, // 当前文件所在目录：src/main/server/service/
    "../../", // 退到项目根目录
    "window-api/build/Release/window_api.node"
  );
  windowApi = require(devPath);
}
import { linuxToWindowsMap } from "../constants/index";
import generateFingerprint from "../utlis/getFingerprint";
import getPort, { portNumbers, clearLockedPorts } from "../utlis/getPort";

// Windows API 常量
const WM_LBUTTONDOWN = 513;
const WM_LBUTTONUP = 514;
const WM_RBUTTONDOWN = 516;
const WM_RBUTTONUP = 517;
const WM_KEYDOWN = 256;
const WM_KEYUP = 257;
const VK_CONTROL = 17;
const SW_RESTORE = 9;
const SM_CXFULLSCREEN = 16;
const SM_CYFULLSCREEN = 17;
const VK_UP = 38;
const VK_DOWN = 40;
const WM_CHAR = 258; // 用于字符输入
class WindowService {

  constructor() {
    this.windows = new Map();
    this.powerFile = path.join(app.getPath("userData"), "background-power-saving");
    this.powerSaving = fs.existsSync(this.powerFile);
    this.badge = new WindowBadge(this.windows, windowApi, pid => this._updatePriority(pid));
    app.on("before-quit", () => this.badge.stop());
    this.opening = new Map();
    this.masterHwnd = null; //主句柄
    this.masterDipWindow = null; //DIP屏幕大小
    this.syncWindows = []; //从属
    this.isSyncing = false;
    this.lastMasterId = 0;
    this.lastMouseClick = { x: 0, y: 0 };
    this.lastChromePort = 9222;
    this.lastProxyPort = 30000;
    this.windowRects = new Map();


    this.winDB = new WindowDB(); //环境数据库
    this.configDB = new ConfigDB(); //配置数据库
    this.proxyDB = new ProxyDB(); //代理数据库

    this.proxyService = new ProxyService();
    //自定义窗口大小
    this.lastDiyWH = null;
    // 所有批次共享启动名额，同一环境的打开、关闭和退出回调按顺序执行。
    this.launchSlots = new Semaphore(3);
    this.windowLocks = new Map();
    this.portLock = new Mutex();

    // 开发环境: 返回项目根目录（如 src/）
    // 生产环境: 返回应用安装目录（如 /Applications/ 或 C:\Program Files\）
    this.appPath = app.getAppPath();
    //默认浏览器
    this.chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

    this.HOST = "127.0.0.1";

    // 定义功能键列表（Linux 键码）
    this.linuxFunctionKeys = {
      14: UiohookKey.Backspace,
      28: UiohookKey.Enter,
      1: UiohookKey.Escape,    // Escape
      15: UiohookKey.Tab,      // Tab
      57: UiohookKey.Space,    // Space
      3657: UiohookKey.PageUp,  // Page Up
      3665: UiohookKey.PageDown,   // Page Down
      3663: UiohookKey.End,    // End
      3655: UiohookKey.Home,   // Home
      57419: UiohookKey.ArrowLeft,  // ArrowLeft
      57416: UiohookKey.ArrowUp,    // ArrowUp
      57421: UiohookKey.ArrowRight, // ArrowRight
      57424: UiohookKey.ArrowDown,  // ArrowDown
      3666: UiohookKey.Insert, // Insert
      3667: UiohookKey.Delete  // Delete
    };
    //组合键， 复制 /粘贴 全选
    this.combination = {
      30: UiohookKey.A,
      46: UiohookKey.C,
      47: UiohookKey.V,
      45: UiohookKey.X
    };

  }

  /**
   *批量打开
   * @param ids
   * @returns {Promise<void>}
   */
  async batchOpen(ids) {
    // 先登记整批排队的环境，避免重复点击时再次启动。
    const queue = [...new Set(ids.map(Number))].filter(id => !this.opening.has(id));
    queue.sort((a, b) => b - a);
    await Promise.all(queue.map(async id => {
      const task = { cancelled: false };
      this.opening.set(id, task);
      try {
        await this.launchSlots.runExclusive(() => {
          if (!task.cancelled) return this._withWindowLock(id, () => this._openWindow(id, task));
        });
      } finally {
        if (this.opening.get(id) === task) this.opening.delete(id);
      }
    }));
  }

  async _withWindowLock(id, action) {
    const lock = this.windowLocks.get(id) || new Mutex();
    this.windowLocks.set(id, lock);
    try {
      return await lock.runExclusive(action);
    } finally {
      if (!lock.isLocked() && this.windowLocks.get(id) === lock) this.windowLocks.delete(id);
    }
  }

  getWindowStatus() {
    return { opening: [...this.opening.keys()], running: [...this.windows.keys()] };
  }

  setPowerSaving(enabled) {
    if (enabled) fs.writeFileSync(this.powerFile, "1");
    else fs.rmSync(this.powerFile, { force: true });
    this.powerSaving = enabled;
    const hwnd = windowApi.getForegroundWindow();
    this._updatePriority(hwnd ? windowApi.getHwndInfo(hwnd).pid : null, true);
  }

  // 只调整助手启动的 Chrome 主进程。切回前台、启用同步或关闭节能时恢复原优先级。
  _updatePriority(pid, force = false) {
    const active = this.powerSaving && !this.isSyncing;
    if (!force && (!active || this.foregroundPid === pid)) return;
    this.foregroundPid = pid;
    for (const item of this.windows.values()) {
      if (item.child.exitCode !== null || item.child.signalCode !== null) continue;
      try {
        if (active && item.pid !== pid) {
          if (item.originalPriority !== undefined) continue;
          const priority = os.getPriority(item.pid);
          const lower = os.constants.priority.PRIORITY_BELOW_NORMAL;
          if (priority >= lower) continue;
          os.setPriority(item.pid, lower);
          item.originalPriority = priority;
        } else if (item.originalPriority !== undefined) {
          os.setPriority(item.pid, item.originalPriority);
          delete item.originalPriority;
        }
      } catch (err) {
        logger.warn(`调整环境 ${item.id} 的进程优先级失败: ${err.message}`);
      }
    }
  }

  // 以保存后的实际值为准，兼容单条编辑、批量追加和批量覆盖。
  async refreshWindowLabels(ids) {
    const active = ids.map(Number).filter(id => this.windows.has(id) || this.opening.has(id));
    if (!active.length) return;
    try {
      await Promise.all(active.filter(id => this.windowLocks.has(id))
        .map(id => this.windowLocks.get(id).waitForUnlock()));
      const rows = await dbDao("window").select("id", "name", "remark").whereIn("id", active);
      for (const row of rows) {
        const item = this.windows.get(row.id);
        if (item) Object.assign(item, { name: row.name, remark: row.remark });
      }
    } catch (err) {
      logger.error(`刷新环境标识失败: ${err.message}`);
    }
  }

  async focusWindow(id) {
    const item = this.windows.get(id);
    if (!item || item.child.exitCode !== null || item.child.signalCode !== null) return false;
    // 同一环境可能开了多个窗口，原窗口关掉后重新按进程查找。
    const hwnd = await this._getWindowHandleFromPid(item.pid);
    if (!hwnd || this.windows.get(id) !== item) return false;
    const info = windowApi.getHwndInfo(hwnd);
    if (info.pid !== item.pid || !info.isVisible) return false;
    // 仅还原最小化窗口，保留原来的最大化状态。
    if (info.style & 0x20000000) windowApi.showWindow(hwnd, SW_RESTORE);
    return windowApi.setForegroundWindow(hwnd) || windowApi.getForegroundWindow() === hwnd;
  }

  async batchClose(ids) {
    return this.closeAll(ids);
  }

  // 只终止助手持有的子进程，避免根据旧 PID 误关其他窗口。
  async _terminate(child) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (!child.kill("SIGKILL")) throw new Error("无法结束 Chrome 进程");
    await new Promise((resolve, reject) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        reject(new Error("等待 Chrome 退出超时"));
      }, 5000);
      child.once("exit", onExit);
    });
  }

  async _onClosed(item) {
    // 手动关闭、批量关闭、旧进程延迟退出共用一次清理。
    const { id, hwnd } = item;
    if (this.windows.get(id) !== item) return;
    this.windows.delete(id);
    this.windowRects.delete(hwnd);
    this.syncWindows = this.syncWindows.filter(h => h !== hwnd);
    if (this.masterHwnd === hwnd || !this.windows.size) {
      this.lastMasterId = 0;
      await this._stopSync();
    }
    if (!this.windows.size) {
      this.badge.stop();
      if (!this.opening.size) clearLockedPorts();
    }
    await this.winDB.update(id, {
      status: 0,
      closedAt: dbDao.raw("(strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime'))")
    }).catch(err => logger.error(`保存关闭状态失败 id=${id}: ${err.message}`));
    WSService.broadcast({ type: "windowCloseResult", data: { id, code: 200, status: 0 } });
  }

  /**
   * 窗口排列
   * @param ids
   * @param screen
   * @returns {Promise<void>}
   */
  async sortWindow(ids = null, screen = null) {
    if (this.windows.size < 1) {
      return;
    }

    let winHwnds = [];
    //指定窗口排列
    if (ids) {
      ids.sort((a, b) => b - a);
      for (const id of ids) {
        const item = this.windows.get(id);
        if (item)
          winHwnds.push(item.hwnd);
      }
    } else {
      //全部窗口排列
      const keys = Array.from(this.windows.keys());
      // 步骤 2: 对键进行降序排序（假设键为数字）
      keys.sort((a, b) => b - a);
      keys.forEach(key => {
        winHwnds.push(this.windows.get(key).hwnd);
      });
    }
    //进行窗口排列
    await this._autoArrangeWindows(winHwnds, screen);
  }

  /**
   *启动同步器
   * @param data
   * @returns {Promise<void>}
   */
  async startWinSync(data) {
    if (this.windows.size < 1 || this.isSyncing) {
      return;
    }
    let masterHwnd = null;
    let salveHwnds = [];
    //设置主控
    if (data && data.masterId) {
      const master = this.windows.get(data.masterId);
      if (master) {
        masterHwnd = master.hwnd;
        this.lastMasterId = master.id;
      }
    }
    if (data && data.ids) {
      //指定的从属
      data.ids.sort((a, b) => b - a);
      for (const id of data.ids) {
        const item = this.windows.get(id);
        if (item) {
          //找不到主控，那就使用第一个为主
          if (!masterHwnd) {
            masterHwnd = item.hwnd;
            this.lastMasterId = id;
          }
          salveHwnds.push(item.hwnd);
        }
      }
    } else {
      // 步骤 1: 提取键并转为数组
      const keys = Array.from(this.windows.keys());
      // 步骤 2: 对键进行降序排序（假设键为数字）
      keys.sort((a, b) => b - a);
      for (const id of keys) {
        const item = this.windows.get(id);
        if (!masterHwnd) {
          masterHwnd = item.hwnd;
          this.lastMasterId = id;
        }
        salveHwnds.push(item.hwnd);
      }
    }

    logger.info(`进行同步的窗口, ${salveHwnds}, 主控, ${masterHwnd}`);
    if (salveHwnds.length < 1) {
      return;
    }


    //进行窗口排列
    await this._autoArrangeWindows(salveHwnds, this.lastDiyWH);
    //等待等待
    new Promise(resolve => setTimeout(resolve, 3000));
    //发送同步信息
    WSService.broadcast({
      type: "syncResult", data: {
        id: this.lastMasterId,
        status: true
      }
    });
    await this._startSync(masterHwnd, salveHwnds);
  }

  /**
   * 停止同步器
   * @returns {Promise<boolean>}
   */
  async stopWinSync() {
    await this._stopSync();
    return this.isSyncing;
  }

  /**
   * 获取同步器状态
   * @returns {boolean}
   */
  getSyncStatus() {
    return this.isSyncing;
  }

  /**
   * 获取已打开的实例
   * @returns {Promise<*[]>}
   */
  async getOpenList() {
    if (this.windows.size > 0) {

      let data = [];
      // 步骤 1: 提取键并转为数组
      const keys = Array.from(this.windows.keys());

      // 步骤 2: 对键进行降序排序（假设键为数字）
      keys.sort((a, b) => b - a);
      for (const id of keys) {
        const item = this.windows.get(id);
        data.push({
          id: id,
          hwnd: item.hwnd,
          name: item.name,
          chromePort: item.chromePort,
          master: id === this.lastMasterId
        });
      }
      return data;
    } else {
      return [];
    }
  }


  /**
   * 全部关闭
   * @returns {Promise<void>}
   */
  async closeAll(ids) {
    const targets = new Set(ids ? ids.map(Number) : [...this.windows.keys(), ...this.opening.keys()]);
    await Promise.all([...targets].map(id => {
      const task = this.opening.get(id);
      if (task) {
        task.cancelled = true;
        this.opening.delete(id);
      }
      return this._withWindowLock(id, () => this._closeWindow(id, task));
    }));
  }

  async _closeWindow(id, task) {
    const item = this.windows.get(id);
    if (!item) {
      if (task) WSService.broadcast({ type: "windowCloseResult", data: { id, code: 200, status: 0 } });
      return;
    }
    try {
      await this._terminate(item.child);
      await this._onClosed(item);
    } catch (err) {
      logger.error(`关闭窗口失败 id=${id}: ${err.message}`);
      WSService.broadcast({
        type: "windowCloseResult", data: { id, code: 400, status: 1, msg: err.message }
      });
    }
  }

  _notifyOpened({ id, hwnd, pid, name, chromePort }) {
    WSService.broadcast({
      type: "windowOpenResult",
      data: { id, hwnd, pid, name, chromePort, code: 200, status: 1, master: id === this.lastMasterId }
    });
  }

  /**
   * 打开窗口，启动前校验
   * @param id
   * @returns {Promise<null>}
   * @private
   */
  async _openWindow(id, task) {
    if (task.cancelled) return;
    try {
      const current = this.windows.get(id);
      if (current) {
        if (current.child.exitCode === null && current.child.signalCode === null) {
          this._notifyOpened(current);
          return;
        }
        await this._onClosed(current);
      }
      const winData = await this.winDB.getById(id);
      if (!winData) throw new Error("环境ID不存在");
      const config = await this.configDB.getConfig();
      //缓存基础路径
      const cachePathDir = config.cachePath ? config.cachePath : this.appPath;
      if (!fs.existsSync(cachePathDir)) {
        const status = fs.mkdirSync(cachePathDir, { recursive: true });
        if (!status) {
          throw new Error("缓存目录不可用");
        }
      }

      //缓存路径
      let profileDir;
      if (!winData.dir || winData.dir === "") {
        profileDir = path.join(cachePathDir, "chrome_data", winData.profile);
      } else {
        profileDir = winData.dir;
      }
      //判断缓存路径是否存在
      if (!fs.existsSync(profileDir)) {
        const status = fs.mkdirSync(profileDir, { recursive: true });
        if (status) {
          await this.winDB.update(id, { dir: profileDir });
        } else {
          throw new Error("创建窗口缓存目录失败");
        }
      }


      // 确保目录有正确的权限
      const isMac = process.platform === "darwin";
      if (isMac) {
        try {
          execSync(`chmod -R 755 "${cachePathDir}"`);
        } catch (error) {
          throw new Error(`缓存目录权限设置失败: ${error.message}`);
        }
      }

      const chromeEXE = config.chromePath ? config.chromePath : this.chromePath;
      if (!fs.existsSync(chromeEXE)) throw new Error("Chrome 浏览器不存在");
      await this.winDB.update(id, { status: 100 });
      await this._startChrome(winData, chromeEXE, profileDir, task);
    } catch (err) {
      await this.winDB.update(id, { status: 0 })
        .catch(error => logger.error(`恢复窗口状态失败 id=${id}: ${error.message}`));
      if (task.cancelled) return;
      logger.error(`打开窗口失败 id=${id}: ${err.message}`);
      WSService.broadcast({
        type: "windowOpenResult", data: { id, code: 400, status: 0, msg: err.message }
      });
    }

  }

  /**
   * 启动chrome
   * @param winData
   * @param chromeEXE
   * @param profileDir
   * @returns {Promise<void>}
   * @private
   */
  async _startChrome(winData, chromeEXE, profileDir, task) {

    const chromePort = await this.portLock.runExclusive(() => this.getAvailablePort());
    const wid = winData.id;
    let fingerprint = JSON.parse(winData.fingerprint);

    if (!fingerprint || !fingerprint.screen) {
      fingerprint = generateFingerprint("window", "");
      await this.winDB.update(wid, { fingerprint: fingerprint });
    }

    // `--user-data-dir=${profileDir}`,
    const launchParamter = [
      `--remote-debugging-port=${chromePort}`, //端口号
      `--user-data-dir=${profileDir}`, //缓存文件
      "--no-default-browser-check", //禁用默认浏览器
      "--disable-background-mode", // 关闭最后一个窗口后退出进程
      // 单独恢复标签页仍会在关窗时清理会话 Cookie，让 Chrome 默认续接会话。
      "--enable-features=SessionRestoreInfobar:continue_session/true",
      "--no-first-run",  //不是首次运行
      "--restore-last-session" //恢复上次关闭页面
    ];


    let proxy;
    let child;
    try {
      if (winData.proxyId && winData.ip) {
        const ipInfo = await this.proxyService.getIpInfo(winData.ip);
        if (ipInfo) await this.proxyDB.update(winData.proxyId, ipInfo);
        const type = winData.type.toLowerCase();
        if (type === "socks5") proxy = await this.createSocksProxy(winData);
        if (type === "http") proxy = await this.createHttpProxy(winData);
        if (proxy) {
          launchParamter.push(`--proxy-server=${proxy.proxyUrl}`);
          if (ipInfo) {
            launchParamter.push(`--lang=${ipInfo.language}`, `--accept-lang=${ipInfo.language}`,
              `--timezone=${ipInfo.timezone}`);
          }
        }
      }

      if (task.cancelled) throw new Error("已取消启动");
      child = spawn(chromeEXE, launchParamter, { stdio: "ignore" });
      const item = { id: wid, child, pid: child.pid, name: winData.name, remark: winData.remark, chromePort };
      let startError;
      child.on("error", err => {
        startError = err;
        logger.error(`Chrome 进程异常 id=${wid}: ${err.message}`);
      });
      child.once("exit", () => {
        this._withWindowLock(wid, () => this._onClosed(item))
          .catch(err => logger.error(`清理窗口失败 id=${wid}: ${err.message}`));
      });

      // 启动时就监听退出，避免快速关窗错过事件。限制等待时间，防止阻塞后续环境。
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        await delay(200);
        if (task.cancelled) throw new Error("已取消启动");
        if (startError) throw startError;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error("Chrome 在窗口就绪前已退出，请重新打开");
        }
        item.hwnd = await this._getWindowHandleFromPid(child.pid);
        if (item.hwnd) break;
      }
      if (!item.hwnd) throw new Error("等待 Chrome 窗口超时，请重新打开");
      await this.winDB.update(wid, {
        status: 1, openedAt: dbDao.raw("(strftime('%Y-%m-%d %H:%M:%S', 'now', 'localtime'))")
      });
      this.windows.set(wid, item);
      this.foregroundPid = null;
      this.badge.start();
      this._notifyOpened(item);
    } catch (err) {
      await this._terminate(child).catch(error => logger.error(error.message));
      throw err;
    } finally {
      if (proxy) {
        const closeProxy = () => {
          if (proxy.proxyServer) proxy.proxyServer.close();
          else ProxyChain.closeAnonymizedProxy(proxy.proxyUrl, true).catch(err => logger.error(err.message));
        };
        if (child?.pid && child.exitCode === null && child.signalCode === null) child.once("exit", closeProxy);
        else closeProxy();
      }
    }
  }

  /**
   * 获取主窗口的句柄，只针对Chrome有效
   * @param pid
   * @returns {Promise<*|null>}
   * @private
   */
  async _getWindowHandleFromPid(pid) {
    const win = windowApi.enumMainWindows(pid);
    if (win?.pid === pid && win.className === "Chrome_WidgetWin_1") {
      return win.hwnd;
    }
    return null;
  }

  /**
   * 获取句柄尺寸大小
   * @param hwnd
   * @returns {*|null}
   * @private
   */
  _getWindowRect(hwnd) {
    try {
      return windowApi.getWindowRect(hwnd);
    } catch (err) {
      logger.error(`Failed to get window rect for hwnd ${hwnd}`);
      return null;
    }
  }

  /**
   * 窗口排列
   * @param windowHandles
   * @param screen 自定义窗口大小
   * @returns {Promise<void>}
   * @private
   */
  async _autoArrangeWindows(windowHandles, screen = null) {
    const workArea = this._getWorkArea();

    const screenWidth = workArea.width;
    const screenHeight = workArea.height + 20;
    const count = windowHandles.length;
    let cols = Math.ceil(Math.sqrt(count));
    let rows = Math.ceil(count / cols);
    let width = Math.floor(screenWidth / cols);
    let height = Math.floor(screenHeight / rows);
    //自定义窗口大小
    if (screen != null && screen !== "") {
      this.lastDiyWH = screen;

      width = Math.max(516, screen.width);
      height = Math.max(516, screen.height);
      cols = Math.floor(screenWidth / width);
      rows = Math.floor(workArea.height / height);
    } else {
      this.lastDiyWH = null;
    }

    logger.info(`屏幕信息=${JSON.stringify(workArea)} rows=${rows} cols=${cols} width=${width} height=${height}`);
    for (const [i, hwnd] of windowHandles.entries()) {
      if (!hwnd) continue;
      const row = Math.floor(i / cols);
      const col = i % cols;
      const x = workArea.left + col * width;
      const y = workArea.top + row * height;
      windowApi.showWindow(hwnd, SW_RESTORE);
      windowApi.moveWindow(hwnd, x, y, width, height, true);
      const rect = this._getWindowRect(hwnd);

      logger.info(`窗口信息 hwnd=${hwnd},rect=${JSON.stringify(rect)}`);
      if (rect) {
        this.windowRects.set(hwnd, {
          x: rect.left,
          y: rect.top,
          width: rect.right - rect.left,
          height: rect.bottom - rect.top,
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom
        });
      } else {
        logger.error(`获取本地窗口信息失败 ${hwnd}`);
        this.windowRects.set(hwnd, {
          x: x,
          y: y,
          width: width,
          height: height,
          left: x,
          top: y,
          right: x + width,
          bottom: y + height
        });
      }
    }
  }

  /**
   * 获取屏幕可用分辨率
   * @returns {{top: number, left: number, width: *, height: *}}
   * @private
   */
  _getWorkArea() {
    //SM_CXFULLSCREEN
    const width = windowApi.getSystemMetrics(SM_CXFULLSCREEN);
    const height = windowApi.getSystemMetrics(SM_CYFULLSCREEN);
    return { width, height, left: 0, top: 0 };
  }

  /**
   * 停止同步
   * @returns {Promise<void>}
   * @private
   */
  async _stopSync() {
    if (!this.isSyncing) return;
    try {
      this.isSyncing = false;
      this.foregroundPid = null;
      uIOhook.stop();
      this.syncWindows = [];
      this.windowRects.clear();
      this.masterHwnd = null;
      logger.info("Synchronization stopped 成功");
    } catch (error) {
      logger.error(`停止同步器失败, ${error.message}`);
    }

  }

  /**
   * 开始同步
   * @param masterHwnd
   * @param syncHwnds
   * @returns {Promise<void>}
   * @private
   */
  async _startSync(masterHwnd, syncHwnds) {
    if (this.isSyncing) return;
    this.masterHwnd = masterHwnd;

    // await this.autoArrangeWindows([masterHwnd, ...syncHwnds])

    const dipScale = 1;
    // const masterDpi = windowApi.getWindowDpi(masterHwnd) || 96 // 默认标准 DPI
    // const dipScale = masterDpi / 96.0

    const m = this.windowRects.get(masterHwnd);
    this.masterDipWindow = {
      left: Math.floor(m.left * dipScale),
      top: Math.floor(m.top * dipScale),
      right: Math.floor(m.right * dipScale),
      bottom: Math.floor(m.bottom * dipScale)
    };

    this.syncWindows = syncHwnds.filter(hwnd => hwnd !== masterHwnd && hwnd !== null);
    this.isSyncing = true;
    if (this.powerSaving) this._updatePriority(null, true);
    logger.info(`Starting sync: Master HWND: ${this.masterHwnd}, Sync HWNDs: ${this.syncWindows}`);
    this._startEventListeners();
  }

  /**
   * 监听系统键盘与鼠标事件
   * @private
   */
  _startEventListeners() {
    uIOhook.on("input", (event) => {
      if (event.type === EventType.EVENT_MOUSE_WHEEL || event.type === EventType.EVENT_MOUSE_CLICKED) {
        this._handleMouseEvent(event);
      } else if (event.type === EventType.EVENT_KEY_PRESSED || event.type === EventType.EVENT_KEY_RELEASED) { //键盘按下事件
        this._handleKeyBoardEvent(event);
      }
    });
    uIOhook.start();
    logger.info("uIOhook event listeners started");
  }

  /**
   * 构建win 16进制参数
   * @param low
   * @param high
   * @returns {number}
   * @private
   */
  _makeLong(low, high) {
    low = low & 0xFFFF;
    high = high & 0xFFFF;
    return low | (high << 16);
  }

  /**
   * 鼠标事件回调
   * @param event
   * @returns {Promise<void>}
   * @private
   */
  async _handleMouseEvent(event) {
    if (!this.isSyncing) return;

    const x = event.x;
    const y = event.y;

    // 在DIP计算过的主控主窗口界面内
    if (!this.masterDipWindow || (
      x < this.masterDipWindow.left ||
      x > this.masterDipWindow.right ||
      y < this.masterDipWindow.top ||
      y > this.masterDipWindow.bottom)) {
      return;
    }

    if (x <= this.lastMouseClick.x - 5 && y <= this.lastMouseClick.y - 5) {
      return;
    }
    // const masterDpi = windowApi.getWindowDpi(this.masterHwnd) || 96 // 默认标准 DPI
    // const dipScale = masterDpi / 96.0
    const dipScale = 1;
    let currentInfo = windowApi.getForegroundInfo();
    if (currentInfo.hwnd !== this.masterHwnd && currentInfo.parentHwnd !== this.masterHwnd) {
      return;
    }

    const isMaster = currentInfo.hwnd === this.masterHwnd;
    //触发控件与主窗口计算 定位相对位置
    const masterPos = this.windowRects.get(this.masterHwnd);
    //更新DIP缩放值
    // if (Math.floor(masterPos.bottom * dipScale) !== this.masterDipWindow.bottom) {
    //   this.masterDipWindow = {
    //     left: Math.floor(masterPos.left * dipScale),
    //     top: Math.floor(masterPos.top * dipScale),
    //     right: Math.floor(masterPos.right * dipScale),
    //     bottom: Math.floor(masterPos.bottom * dipScale)
    //   }
    // }


    //DIP计算方式
    let relX = (x - currentInfo.left * dipScale) / (currentInfo.right * dipScale - currentInfo.left * dipScale);
    let relY = (y - currentInfo.top * dipScale) / (currentInfo.bottom * dipScale - currentInfo.top * dipScale);


    let posX = currentInfo.left - masterPos.left;
    let posY = currentInfo.top - masterPos.top;


    for (const hwnd of this.syncWindows) {
      let lparam;
      let targetHwnd;
      if (isMaster) {//是主句柄窗口
        const salvePos = this.windowRects.get(hwnd);
        // 映射到从属窗口的客户区坐标（基于标准 DPI）
        const clientX = Math.floor((salvePos.right - salvePos.left) * relX);
        const clientY = Math.floor((salvePos.bottom - salvePos.top) * relY);
        lparam = this._makeLong(clientX, clientY);
        targetHwnd = hwnd;
      } else {//子窗口句柄
        const targetResult = windowApi.findTargetWindow(hwnd, posX, posY, dipScale);
        if (!targetResult) continue;
        // 映射到从属窗口的客户区坐标（基于标准 DPI）
        const clientX = Math.floor((targetResult.right - targetResult.left) * relX);
        const clientY = Math.floor((targetResult.bottom - targetResult.top) * relY);
        lparam = this._makeLong(clientX, clientY);
        targetHwnd = targetResult.hwnd;

      }

      // 确保从属窗口为前台窗口（包括弹窗）
      switch (event.type) {
        case EventType.EVENT_MOUSE_CLICKED:
          if (event.button === 1) {
            this.lastMouseClick = { x: x, y: y };
            windowApi.postMessage(targetHwnd, WM_LBUTTONDOWN, 1, lparam);
            windowApi.postMessage(targetHwnd, WM_LBUTTONUP, 0, lparam);
          } else if (event.button === 2) {
            windowApi.postMessage(targetHwnd, WM_RBUTTONDOWN, 2, lparam);
            windowApi.postMessage(targetHwnd, WM_RBUTTONUP, 0, lparam);
          }
          break;
        case EventType.EVENT_MOUSE_WHEEL:
          if (event.ctrlKey) {
            if (event.rotation > 0) {
              windowApi.postMessage(targetHwnd, WM_KEYDOWN, VK_CONTROL, 0);
              windowApi.postMessage(targetHwnd, WM_KEYDOWN, 0xBD, 0);
              windowApi.postMessage(targetHwnd, WM_KEYUP, 0xBD, 0);
              windowApi.postMessage(targetHwnd, WM_KEYUP, VK_CONTROL, 0);
            } else {
              windowApi.postMessage(targetHwnd, WM_KEYDOWN, VK_CONTROL, 0);
              windowApi.postMessage(targetHwnd, WM_KEYDOWN, 0xBB, 0);
              windowApi.postMessage(targetHwnd, WM_KEYUP, 0xBB, 0);
              windowApi.postMessage(targetHwnd, WM_KEYUP, VK_CONTROL, 0);
            }
          } else {
            const vkCode = event.rotation > 0 ? VK_DOWN : VK_UP;
            const repeatCount = Math.min(event.amount, 6);
            for (let i = 0; i < repeatCount; i++) {
              windowApi.postMessage(targetHwnd, WM_KEYDOWN, vkCode, 0);
              windowApi.postMessage(targetHwnd, WM_KEYUP, vkCode, 0);
            }
          }
          break;
      }

    }
  }

  /**
   * 键盘事件回调
   * @param event
   * @returns {Promise<void>}
   * @private
   */
  async _handleKeyBoardEvent(event) {
    if (!this.isSyncing) return;

    if (event.type !== EventType.EVENT_KEY_PRESSED) {
      return;
    }
    const winCode = this._convertLinuxToWindowsKeycode(event.keycode);
    if (!winCode) {
      return;
    }
    // 在DIP计算过的主控主窗口界面内
    if (
      this.lastMouseClick.x < this.masterDipWindow.left ||
      this.lastMouseClick.x > this.masterDipWindow.right ||
      this.lastMouseClick.y < this.masterDipWindow.top ||
      this.lastMouseClick.y > this.masterDipWindow.bottom) {
      return;
    }

    const currentInfo = windowApi.getForegroundInfo();

    if (currentInfo.hwnd !== this.masterHwnd && currentInfo.parentHwnd !== this.masterHwnd) {
      return;
    }

    const isMaster = currentInfo.hwnd === this.masterHwnd;

    //触发控件与主窗口计算 定位相对位置
    const masterPos = this.windowRects.get(this.masterHwnd);
    let posX = currentInfo.left - masterPos.left;
    let posY = currentInfo.top - masterPos.top;

    // const masterDpi = windowApi.getWindowDpi(this.masterHwnd) || 96 // 默认标准 DPI
    // const dipScale = masterDpi / 96.0

    const dipScale = 1;
    //功能键/快捷键
    const isFastKey = this.linuxFunctionKeys[event.keycode];

    let charCode = -1;
    if (!isFastKey) { //不是功能键/快捷键
      let finalChar = this._getCharFromKeycode(winCode, event.shiftKey);
      if (finalChar) {
        // 验证字符是否为有效 Unicode（0-65535）
        charCode = finalChar.charCodeAt(0);
      }

    }


    for (const hwnd of this.syncWindows) {
      let targetHwnd;
      if (isMaster) {//是主句柄窗口
        targetHwnd = hwnd;
      } else {//子窗口句柄
        const targetResult = windowApi.findTargetWindow(hwnd, posX, posY, dipScale);
        if (!targetResult) continue;
        targetHwnd = targetResult.hwnd;
      }

      //处理 Ctrl 组合键
      if (event.ctrlKey) {
        // 发送 Ctrl 按下
        windowApi.postKeyMessage(targetHwnd, WM_KEYDOWN, VK_CONTROL, 0, event.shiftKey);
        if (event.type === EventType.EVENT_KEY_PRESSED) {
          if (this.combination[event.keycode]) {
            //处理常用组合键
            windowApi.postKeyMessage(targetHwnd, WM_KEYDOWN, winCode, 0, event.shiftKey);
            windowApi.postKeyMessage(targetHwnd, WM_KEYUP, winCode, 0, event.shiftKey);
          }
        }
        windowApi.postKeyMessage(targetHwnd, WM_KEYUP, VK_CONTROL, 0, event.shiftKey);
        continue;
      }

      //处理普通按键
      if (isFastKey) {
        windowApi.postKeyMessage(targetHwnd, WM_KEYDOWN, winCode, 0, event.shiftKey);
        // 发送按键消息
        if (event.type === EventType.EVENT_KEY_PRESSED) {
          windowApi.postKeyMessage(targetHwnd, WM_CHAR, winCode, 0, event.shiftKey);
        }
        // else if (event.type === EventType.EVENT_KEY_RELEASED) {
        //   windowApi.postKeyMessage(targetHwnd, WM_KEYUP, winCode, 0, event.shiftKey);
        // }
      } else { // 处理普通字符（数字、字母、符号等）
        if (event.type === EventType.EVENT_KEY_PRESSED) {
          if (charCode >= 0 && charCode <= 0xFFFF) {


            windowApi.postKeyMessage(targetHwnd, WM_CHAR, charCode, 0, event.shiftKey);
          }
        }
      }


    }
  }


  /**
   * 辅助方法：从 Linux 键码转换为 Windows 虚拟键码
   * @param linuxKeycode
   * @returns {*|null}
   * @private
   */
  _convertLinuxToWindowsKeycode(linuxKeycode) {
    return linuxToWindowsMap[linuxKeycode] || null; // 返回 null 表示未映射的键
  }


  /**
   * 辅助方法：从 Windows 虚拟键码和 shift 状态获取字符
   * @param winVkCode
   * @param isShift
   * @returns {*|null|string}
   * @private
   */
  _getCharFromKeycode(winVkCode, isShift) {
    // 数字键
    if (winVkCode >= 0x30 && winVkCode <= 0x39) { // 0-9
      const baseChars = "0123456789";
      const shiftChars = ")!@#$%^&*(";
      return isShift ? shiftChars[winVkCode - 0x30] : baseChars[winVkCode - 0x30];
    }
    // 字母键
    else if (winVkCode >= 0x41 && winVkCode <= 0x5A) { // A-Z
      const char = String.fromCharCode(winVkCode);
      return isShift ? char : char.toLowerCase();
    }
    // 符号键（如 ;, =, ,, -, .）
    else if (winVkCode >= 0xBA && winVkCode <= 0xC0) { // OEM 符号键
      const baseChars = ";=,-./`";
      const shiftChars = ":+<>_?~";
      return isShift ? shiftChars[winVkCode - 0xBA] : baseChars[winVkCode - 0xBA];
    }
    // 符号键（如 [, ], ', \）
    else if (winVkCode >= 0xDB && winVkCode <= 0xDE) { // OEM 符号键
      const baseChars = "[\\],`";
      const shiftChars = "{|}\"~";
      return isShift ? shiftChars[winVkCode - 0xDB] : baseChars[winVkCode - 0xDB];
    }
    return null; // 未识别的键返回 null
  }

  /**
   * 创建HTTP代理
   * @param winData
   * @returns {Promise<{proxyUrl: string}>}
   */
  async createHttpProxy(winData) {
    const listenPort = await getPort({ port: portNumbers(this.lastProxyPort, 40000) });
    const oldProxyUrl = `http://${winData.account}:${winData.password}@${winData.ip}:${winData.port}`;
    const newProxyUrl = await ProxyChain.anonymizeProxy({
      url: oldProxyUrl,
      port: listenPort
    });

    this.lastProxyPort = listenPort + 1;
    return { proxyUrl: newProxyUrl };
  }

  /**
   * 创建Socks代理
   * @param winData
   * @returns {Promise<{proxyServer, proxyUrl: string}>}
   */
  async createSocksProxy(winData) {
    // const listenPort = await getPort({ port: getPort.makeRange(30000, 40000) });
    const listenPort = await getPort({ port: portNumbers(this.lastProxyPort, 40000) });
    const listenHost = this.HOST;
    const proxyServer = SocksServer({
      listenHost: listenHost,
      listenPort: listenPort,
      socksHost: winData.ip,
      socksPort: +winData.port,
      socksUsername: winData.account,
      socksPassword: winData.password
    });

    //监听回调
    proxyServer.on("connect:error", err => {
      logger.error(`Socks连接出错  e: ${err.message}`);
    });

    this.lastProxyPort = listenPort + 1;

    return {
      proxyServer,
      proxyUrl: `http://${listenHost}:${listenPort}`
    };

  }


  /**
   * 获取可用端口号
   * @returns {Promise<number>}
   */
  async getAvailablePort() {
    for (let attempts = 0; attempts < 10; attempts++) {
      try {
        const p = await getPort({ port: portNumbers(this.lastChromePort, 20000) }); // 成功绑定后返回
        this.lastChromePort = p + 1;
        return p;
      } catch (error) {
        logger.error(`端口已占用:${error.message}`);
      }
    }
    logger.error(`使用本地端口`);
    this.lastChromePort = this.lastChromePort + 1;
    return this.lastChromePort;
  };

}

// 导出单例实例
export default new WindowService();
