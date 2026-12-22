import { safeStorage } from "electron";
import log from "electron-log/main.js";
import { SseChangeStream } from "./sync/sse-change-stream.mjs";
import { ImageTransfer } from "./images/transfer.mjs";
import { initialCursor } from "./sync/history.mjs";

const NORMAL_INTERVAL_MS = 5_000;
const CHANGE_DELAY_MS = 3_000;
const MAX_CHANGE_DELAY_MS = 30_000;
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 40_000, 60_000];

export class SyncService {
  constructor(store, windows, images) {
    this.store = store;
    this.windows = windows;
    this.transfer = new ImageTransfer(images);
    this.token = "";
    this.timer = null;
    this.pendingTimer = null;
    this.running = null;
    this.controller = null;
    this.stopped = false;
    this.retryIndex = 0;
    this.status = { state: "idle", message: "同步未启用" };
    this.events = new SseChangeStream(() => this.automaticSync());
  }

  initialize() {
    this.stopped = false;
    const encrypted = this.store.state.sync.encryptedToken;
    if (encrypted) {
      try {
        this.token = safeStorage.decryptString(Buffer.from(encrypted, "base64"));
      } catch (error) {
        log.error("读取同步令牌失败", error);
      }
    }
    if (this.isConfigured()) {
      this.events.start(this.store.state.sync.url, this.token);
      void this.syncNow().catch(() => {});
    } else {
      this.scheduleNext(NORMAL_INTERVAL_MS);
    }
  }

  async stop() {
    if (this.stopped) {
      await this.running?.catch(() => {});
      return;
    }
    this.stopped = true;
    this.clearScheduled();
    this.controller?.abort();
    await Promise.all([
      this.events.stop(),
      this.running?.catch((error) => {
        log.warn("等待同步停止时发生错误", { message: error instanceof Error ? error.message : "未知错误" });
      }),
    ]);
  }

  clearScheduled() {
    clearTimeout(this.timer);
    clearTimeout(this.pendingTimer);
    this.timer = null;
    this.pendingTimer = null;
    this.firstChange = null;
  }

  getSettings() {
    return {
      url: this.store.state.sync.url,
      configured: this.isConfigured(),
      tokenPersistent: Boolean(this.store.state.sync.encryptedToken),
    };
  }

  getStatus() {
    return this.status;
  }

  async configure(settings) {
    if (this.stopped) throw new Error("同步服务正在停止");
    const url = normalizeUrl(settings?.url);
    const nextToken = typeof settings?.token === "string" ? settings.token.trim() : "";
    if (url && !nextToken && !this.token) throw new Error("首次连接需要填写令牌");
    this.controller?.abort();
    await this.running?.catch(() => {});
    this.transfer.reset();
    if (nextToken) this.token = nextToken;
    if (!url) this.token = "";

    let encryptedToken = "";
    if (this.token && canPersistToken()) {
      encryptedToken = safeStorage.encryptString(this.token).toString("base64");
    } else if (this.token) {
      log.warn("系统安全存储不可用, 同步令牌仅保留到本次退出");
    }

    this.store.setSyncSettings(url, encryptedToken);
    this.retryIndex = 0;
    if (!url) {
      this.clearScheduled();
      this.controller?.abort();
      await this.events.stop();
      this.broadcast({ state: "idle", message: "同步未启用" });
      return this.getSettings();
    }
    this.events.start(url, this.token);
    await this.syncNow();
    return this.getSettings();
  }

  isConfigured() {
    return Boolean(this.store.state.sync.url && this.token);
  }

  async reconnect() {
    if (this.running || !this.diverged || !this.isConfigured()) throw new Error("请重新检查同步状态");
    this.store.transaction(() => {
      this.store.state.anchor = initialCursor();
      this.store.history.resetRemote();
    });
    this.transfer.reset();
    this.diverged = false;
    return this.syncNow();
  }

  schedule() {
    if (this.stopped || !this.isConfigured()) return;
    const now = Date.now();
    this.firstChange ??= now;
    clearTimeout(this.pendingTimer);
    const delay = Math.min(CHANGE_DELAY_MS, Math.max(0, this.firstChange + MAX_CHANGE_DELAY_MS - now));
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      this.automaticSync();
    }, delay);
  }

  automaticSync() {
    if (!this.pendingTimer && !this.diverged) void this.syncNow(false).catch(() => {});
  }

  syncNow(manual = true) {
    if (this.stopped) return Promise.resolve(this.status);
    if (!this.isConfigured()) return Promise.resolve({ state: "idle", message: "同步未启用" });
    if (this.running) return this.running;
    const forceCheckpoint = manual || (this.firstChange != null && Date.now() >= this.firstChange + MAX_CHANGE_DELAY_MS);
    this.clearScheduled();
    this.running = this.performSync(forceCheckpoint).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async performSync(forceCheckpoint) {
    if (this.stopped) return this.status;
    this.broadcast({ state: "syncing", message: "正在同步" });
    const startedAt = Date.now();
    const controller = new AbortController();
    const connection = { url: this.store.state.sync.url, token: this.token, signal: controller.signal };
    this.controller = controller;
    try {
      const { store } = this;
      const flush = async () => {
        if (!await this.windows.flushPendingNotes()) throw new Error("等待本地便签保存超时");
        controller.signal.throwIfAborted();
      };
      await flush();
      // 轮询或事件可能恰好刷出了编辑器积累的输入, 不能因此绕过编辑防抖.
      if (forceCheckpoint || !this.pendingTimer) store.transaction(() => store.checkpoint());
      let changes = 0;
      let conflicts = [];
      // 先核对历史锚点再发送本机正文和图片, 避免空库或错误地址接收数据.
      let pull = true;
      let pending = true;
      for (let round = 0; round < 64 && pending; round++) {
        const objects = pull ? [] : store.history.prepareUpload(128, store.excluded());
        const response = await fetch(`${connection.url}/v2/sync`, {
          method: "POST", redirect: "error",
          headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json" },
          body: JSON.stringify({ ...store.state.anchor, objects }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        });
        if (response.status === 409) {
          this.diverged = true;
          throw new Error("服务端已更换或回滚, 请在同步设置中确认后重新合并");
        }
        if (!response.ok) throw new Error(`服务器返回 ${response.status}, 请检查同步服务版本`);
        const page = await response.json();
        await flush();
        conflicts = store.applyPage(page, !this.pendingTimer);
        changes += objects.length;
        pull = page.more;
        pending = pull || store.history.objects(1, store.excluded()).length > 0;
        if (!pull) this.windows.reconcileRemoteState();
      }
      // 正文先确认. 已提交引用保护图片, 单张传输失败不会阻止其他便签或丢掉重试记录.
      if (!pending) await this.syncAttachments(connection);
      controller.signal.throwIfAborted();
      pending ||= store.state.notes.some((n) => n.dirty && !store.isLocalOnly(n.id) && !store.isDraft(n.id))
        || store.history.objects(1, store.excluded()).length > 0;
      this.diverged = false;
      this.retryIndex = 0;
      this.scheduleNext(pending && !this.pendingTimer ? 750 : NORMAL_INTERVAL_MS);
      const status = {
        state: pending ? "syncing" : "synced",
        message: pending ? "正在同步历史版本" : conflicts.length ? `${conflicts.length} 张便签有分叉, 请在同步设置中查看` : "同步完成",
        syncedAt: Date.now(),
      };
      this.broadcast(status);
      log.info("同步完成", {
        durationMs: Date.now() - startedAt,
        changes,
        conflicts: conflicts.length,
      });
      return status;
    } catch (error) {
      if (this.stopped || (!this.isConfigured() && isAbortError(error))) {
        log.info("同步请求已停止", { durationMs: Date.now() - startedAt });
        return this.status;
      }
      const message = error?.name === "TimeoutError" ? "请求超时" : error instanceof Error ? error.message : "未知错误";
      const backoff = RETRY_DELAYS_MS[Math.min(this.retryIndex, RETRY_DELAYS_MS.length - 1)];
      const delay = Math.round(backoff * (0.8 + Math.random() * 0.2));
      this.retryIndex += 1;
      if (!this.diverged) this.scheduleNext(delay);
      const status = { state: "error", message: `同步失败: ${message}`, diverged: this.diverged };
      this.broadcast(status);
      log.error("同步失败", { message, retryInMs: delay });
      throw error;
    } finally {
      if (this.controller === controller) this.controller = null;
    }
  }

  async syncAttachments(connection) {
    const { history } = this.store;
    const uploads = new Set(history.uploads().filter(({ id }) => !this.store.excluded().includes(id)).map(({ name }) => name));
    const seen = new Set();
    const { images } = this.transfer;
    let failure;
    for (const { name, id } of history.images(true)) {
      if (seen.has(name) || this.store.excluded().includes(id)) continue;
      seen.add(name);
      try {
        if (uploads.has(name)) {
          await this.transfer.upload(connection, name);
          if (this.transfer.confirmed.has(name)) history.uploaded(name);
        }
        await this.transfer.download(connection, name);
        if (images.expired.has(name) || images.skipped[name]) {
          if (uploads.has(name)) history.uploaded(name);
        } else if (!await images.has(name)) {
          throw new Error("图片暂不可用");
        }
      } catch (error) {
        connection.signal.throwIfAborted();
        failure ??= error;
        if (error.name === "TimeoutError" || error instanceof TypeError) break;
      }
    }
    if (failure) throw new Error(`正文已保存, 附件待重试: ${failure.message}`);
  }

  scheduleNext(delay) {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.isConfigured()) this.automaticSync();
      else this.scheduleNext(NORMAL_INTERVAL_MS);
    }, delay);
  }

  broadcast(status) {
    this.status = status;
    this.windows.broadcast("sync:status", status);
  }
}

function normalizeUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("服务地址必须使用 HTTP 或 HTTPS");
  return url.toString().replace(/\/$/, "");
}

function canPersistToken() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (process.platform !== "linux") return true;
  return safeStorage.getSelectedStorageBackend() !== "basic_text";
}

function isAbortError(error) {
  return Boolean(error && typeof error === "object" && error.name === "AbortError");
}
