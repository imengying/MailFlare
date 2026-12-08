/**
 * 应用主入口。
 *
 * 单向数据流：DOM 事件 → 改 state → render。无框架，
 * 每个 render 函数都用当前 state 重建 DOM。
 */

import type { AuthConfig, EmailDetail, LoginResult, SessionResult } from "./api-types.ts";
import { ListLoader } from "./list-loader.ts";
import { ApiError, createApi } from "./api-client.ts";
import { MailNavigation, type MailRoute } from "./navigation.ts";
import { renderDetail, renderDetailBody, renderDetailError, renderDetailLoading } from "./detail-view.ts";
import { icon, mountIcons } from "./icons.ts";
import { el, isMobile, prefersDark } from "./dom.ts";
import { renderList } from "./list-view.ts";
import { createSettingsController } from "./settings-view.ts";
import { applyLoginBackground, applySiteIdentity, setUnreadTitle } from "./site-theme.ts";
import { applyDensity, applyTheme, densityPreference, setDensity, setThemePreference, themePreference, watchSystemTheme } from "./prefs.ts";
import { createState, type Filter } from "./state.ts";
import { mountTurnstile, noopWidget, type TurnstileWidget } from "./turnstile.ts";
import { confirmDialog, dismissToast, renderDetailEmpty, toast } from "./ui.ts";

const state = createState();
// 启动阶段的 401 交给 boot()：登录页要等外观配置回来再显示，
// 否则自定义站点名 / Logo 会先闪一下默认值。
let booting = true;
const api = createApi(() => { if (!booting) showLogin(); });

let turnstile: TurnstileWidget = noopWidget();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let detailRequest = 0;
let listRequest = 0;
const listLoader = new ListLoader();
const mailMutations = new Set<string>();
let routeRequest = 0;
const navigation = new MailNavigation(
  async () => !settings.isOpen() || await settings.close(),
  applyMailRoute,
  error => toast(errorMessage(error)),
);
function invalidateList(): void {
  listRequest += 1;
  listLoader.invalidate();
  state.loadingList = state.loadingMore = state.switching = false;
  state.listError = null;
}
function listTitle(): string { return state.filter === "trash" ? "回收站" : state.filter === "unread" ? "未读邮件" : "全部邮件"; }
let settingsReturn: { filter: Filter; mobileShowing: boolean } = {
  filter: "all",
  mobileShowing: false,
};

// ===========================================================================
// 视图切换
// ===========================================================================

function setSidebarOpen(open: boolean): void {
  const sidebar = el<HTMLElement>("#sidebar");
  const wasOpen = sidebar.classList.contains("open");
  const visible = open && isMobile();
  const main = el<HTMLElement>("main");
  // 即使焦点仍在主区域，也先释放，再把主区域设为 inert。
  if (visible && main.contains(document.activeElement)) {
    (document.activeElement as HTMLElement).blur();
  }
  sidebar.classList.toggle("open", visible);
  main.inert = visible;
  el<HTMLButtonElement>("#toggle-sidebar").setAttribute("aria-label", visible ? "关闭导航" : "打开导航");
  // 侧栏在手机上只是移出屏幕，inert 防止 Tab 聚焦到不可见按钮。
  sidebar.inert = isMobile() && !visible;
  el<HTMLButtonElement>("#sidebar-backdrop").hidden = !visible;
  el<HTMLButtonElement>("#toggle-sidebar").setAttribute("aria-expanded", String(visible));
  if (visible) {
    sidebar.querySelector<HTMLButtonElement>(".nav-item.active")?.focus({ preventScroll: true });
  } else if (wasOpen && isMobile()) {
    // 设置页没有列表工具栏，焦点还给设置页自己的菜单键。
    const target = settings.isOpen() ? "#settings-menu" : "#toggle-sidebar";
    el<HTMLButtonElement>(target).focus({ preventScroll: true });
  }
}

function closeDetail(updateHistory = true): void {
  detailRequest += 1;
  state.selectedId = null;
  state.detail = null;
  el<HTMLElement>("#app-view").classList.remove("showing");
  el<HTMLElement>("#detail-pane").scrollTop = 0;
  renderDetailEmpty();
  renderList(state, listHandlers);
  if (updateHistory) navigation.replace({ filter: state.filter, id: null, search: state.search });
}

async function applyMailRoute(route: MailRoute): Promise<void> {
  if (!api.getToken()) return;
  const request = ++routeRequest;
  state.filter = route.filter;
  state.search = route.search;
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = null;
  el<HTMLInputElement>("#search").value = route.search;
  el<HTMLElement>("#list-title").textContent = listTitle();
  syncMailNavigation();
  setSidebarOpen(false);
  closeDetail(false);
  try { await loadList({ reset: true }); }
  catch (error) { if (request === routeRequest) toast(errorMessage(error)); }
  if (!api.getToken() || request !== routeRequest || !navigation.matches(route)) return;
  if (route.id) await openEmail(route.id, false, false);
  else el<HTMLElement>("#list-pane").scrollTop = navigation.scroll;
}

function syncMailNavigation(): void {
  document.querySelectorAll<HTMLElement>(".nav-item[data-filter]").forEach((node) => {
    const active = !settings.isOpen() && node.dataset["filter"] === state.filter;
    node.classList.toggle("active", active);
    if (active) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
}

function setSettingsView(open: boolean): void {
  const app = el<HTMLElement>("#app-view");
  el<HTMLElement>("#settings-view").hidden = !open;
  el<HTMLElement>("#detail-pane").hidden = open;
  app.classList.toggle("settings-open", open);
  el<HTMLElement>("#open-settings").classList.toggle("active", open);
  if (open) {
    settingsReturn = {
      filter: state.filter,
      mobileShowing: app.classList.contains("showing"),
    };
    app.classList.add("showing");
    el<HTMLElement>("#open-settings").setAttribute("aria-current", "page");
  } else {
    state.filter = settingsReturn.filter;
    el<HTMLElement>("#list-title").textContent = listTitle();
    app.classList.toggle("showing", settingsReturn.mobileShowing);
    el<HTMLElement>("#open-settings").removeAttribute("aria-current");
  }
  syncMailNavigation();
}

function setLoginBusy(busy: boolean): void {
  const button = el<HTMLButtonElement>("#login-btn");
  button.disabled = busy;
  button.setAttribute("aria-busy", String(busy));
  const label = button.querySelector("span");
  if (label) label.textContent = busy ? "登录中…" : "登录";
}

function showLogin(): void {
  routeRequest += 1;
  dismissToast();
  stopPolling();
  if (searchTimer !== null) clearTimeout(searchTimer);
  searchTimer = null;
  invalidateList();
  detailRequest += 1;
  setSidebarOpen(false);
  settings.reset();
  el<HTMLElement>("#app-view").hidden = true;
  el<HTMLElement>("#app-view").classList.remove("showing");
  el<HTMLElement>("#login-view").hidden = false;
  state.detail = null;
  state.selectedId = null;
  state.items = [];
  state.unread = 0;
  setUnreadTitle(0);
}

async function enterApp(): Promise<void> {
  el<HTMLElement>("#login-view").hidden = true;
  el<HTMLElement>("#app-view").hidden = false;
  setSidebarOpen(false);
  await applyMailRoute(navigation.route);
  startPolling();
  void refreshAppearance();
}

// ===========================================================================
// 列表
// ===========================================================================

async function loadList(
  options: { reset?: boolean; cursor?: string; silent?: boolean } = {},
): Promise<void> {
  const { reset = false, cursor, silent = false } = options;
  const request = ++listRequest;

  if (silent) {
    // 切换筛选时保留旧列表，等新数据到了再整体替换。
    // 否则会先闪一下六行骨架屏，看起来像「刷新了一次」。
    state.switching = true;
    renderList(state, listHandlers);
  } else if (reset) {
    state.loadingList = true;
    renderList(state, listHandlers);
  } else {
    state.loadingMore = true;
  }

  try {
    const data = await listLoader.load(api, state.filter, state.search, undefined, cursor);
    if (!data || request !== listRequest) return;
    state.items = reset ? data.items : [...state.items, ...data.items];
    state.nextCursor = data.next_cursor;
    state.unread = data.unread ?? state.unread;
    state.listError = null;
    state.listKey = `${state.filter}|${state.search}`;
  } catch (error) {
    // 加载失败不能显示成「收件箱是空的」，要给出错误态和重试入口。
    // 屏幕上残留的旧列表若属于别的筛选/搜索，同样不能留着误导人。
    // 加载更多失败则保留已有列表，只用 toast 提示。
    const stale = state.listKey !== `${state.filter}|${state.search}`;
    if (request === listRequest && reset && (state.items.length === 0 || stale)) {
      state.items = [];
      state.nextCursor = null;
      state.listError = errorMessage(error);
      return;
    }
    throw error;
  } finally {
    if (request === listRequest) {
      state.loadingList = false;
      state.loadingMore = false;
      state.switching = false;
      renderList(state, listHandlers);
    }
  }
}

const listHandlers = {
  onOpen: (id: string): void => {
    void openEmail(id);
  },
  onLoadMore: (): void => {
    // 先取到局部常量：闭包里访问 `state.nextCursor` 时 TS 无法保留收窄结果。
    const cursor = state.nextCursor;
    if (cursor !== null && !state.loadingMore && !state.loadingList && !state.switching) {
      void loadList({ cursor }).catch((error: unknown) => toast(errorMessage(error)));
    }
  },
  onRetry: (): void => {
    if (state.loadingList || state.switching) return;
    void loadList({ reset: true }).catch((error: unknown) => toast(errorMessage(error)));
  },
  onMarkRead: (id: string): void => {
    void markRead(id);
  },
  onDelete: (id: string): void => {
    void deleteEmail(id);
  },
};

// ===========================================================================
// 详情
// ===========================================================================

function focusSelectedMail(): void {
  const row = [...document.querySelectorAll<HTMLButtonElement>(".mail-item")]
    .find(node => node.dataset["mailId"] === state.selectedId);
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "nearest" });
}

async function openEmail(id: string, focusList = false, updateHistory = true): Promise<void> {
  if (settings.isOpen() && !(await settings.close())) return;
  if (updateHistory) navigation.select({ filter: state.filter, id, search: state.search });
  const request = ++detailRequest;
  if (state.selectedId !== id) el<HTMLElement>("#detail-pane").scrollTop = 0;
  state.selectedId = id;
  state.detail = null;
  state.allowRemoteImages = false;
  state.plainText = false;
  el<HTMLElement>("#app-view").classList.add("showing");
  renderList(state, listHandlers);
  if (focusList && !isMobile()) focusSelectedMail();
  renderDetailLoading();

  try {
    const detail = await api.request<EmailDetail>(`/api/emails/${encodeURIComponent(id)}`);
    if (request !== detailRequest || state.selectedId !== id) return;
    state.detail = detail;
    renderDetail(state, detailHandlers);

    // 后端已在 GET 详情时标为已读，这里同步本地状态，避免重拉整个列表。
    const item = state.items.find((it) => it.id === id);
    if (item && !item.is_read && detail.deleted_at === null) {
      if (!state.loadingList && !state.switching && !state.loadingMore) invalidateList();
      item.is_read = true;
      state.unread = Math.max(0, state.unread - 1);
      renderList(state, listHandlers);
    }
    if (focusList && !isMobile()) focusSelectedMail();
  } catch (error) {
    if (request !== detailRequest) return;
    toast(errorMessage(error));
    if (error instanceof ApiError && error.status === 404) closeDetail();
    else renderDetailError(errorMessage(error));
  }
}

const detailHandlers = {
  onBack(): void { navigation.back(); },
  onAllowImages(): void {
    state.allowRemoteImages = true;
    renderDetailBody(state, detailHandlers);
  },
  onTogglePlainText(): void {
    state.plainText = !state.plainText;
    renderDetailBody(state, detailHandlers);
  },
  onRefresh(button: HTMLButtonElement): void {
    void refreshAll(button);
  },
  onMarkUnread(id: string): void {
    void markUnread(id);
  },
  onRestore(id: string): void { void restoreEmail(id); },
  onDelete(id: string): void {
    void deleteEmail(id);
  },
};

async function refreshAll(button: HTMLButtonElement): Promise<void> {
  if (settings.isOpen() && !(await settings.close())) return;
  button.disabled = true;
  button.classList.add("is-spinning");
  try {
    await loadList({ reset: true });
    toast("已刷新");
    if (state.selectedId !== null) await openEmail(state.selectedId);
  } catch (error) {
    toast(errorMessage(error));
  } finally {
    button.disabled = false;
    button.classList.remove("is-spinning");
  }
}

/** 列表行里的「标为已读」；详情页只提供反向的「标为未读」。 */
async function markRead(id: string): Promise<void> {
  const item = state.items.find((it) => it.id === id);
  if (!item || item.is_read) return;
  try {
    await api.request(`/api/emails/${encodeURIComponent(id)}/read`, { method: "POST" });
    if (!api.getToken()) return;
    invalidateList();
    item.is_read = true;
    state.unread = Math.max(0, state.unread - 1);
    renderList(state, listHandlers);
  } catch (error) {
    toast(errorMessage(error));
  }
}

async function markUnread(id: string): Promise<void> {
  try {
    await api.request(`/api/emails/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: { is_read: false },
    });
    const item = state.items.find((it) => it.id === id);
    if (item && item.is_read) {
      invalidateList();
      item.is_read = false;
      state.unread += 1;
      renderList(state, listHandlers);
      toast("已标为未读");
    }
    if (isMobile()) {
      closeDetail();
    }
  } catch (error) {
    toast(errorMessage(error));
  }
}

async function deleteEmail(id: string): Promise<void> {
  // 详情页正开着这封邮件时以详情为准（是否在回收站、附件是否恢复完）；
  // 从列表行直接删的邮件不在回收站，固定走「移入回收站」。
  const open = state.detail?.id === id ? state.detail : null;
  const trashed = open !== null && open.deleted_at !== null;
  const restoring = trashed && open.storage_status === "pending";
  if (restoring || mailMutations.has(id)) return;
  mailMutations.add(id);
  const request = detailRequest;

  try {
    if (trashed) {
      const confirmed = await confirmDialog("彻底删除这封邮件？", `「${open?.subject || "无主题"}」的正文、原文与附件将永久删除，无法恢复。`, "彻底删除");
      if (!confirmed || state.detail?.id !== id || request !== detailRequest) return;
    }

    const index = state.items.findIndex((item) => item.id === id);
    await api.request(`/api/emails/${encodeURIComponent(id)}${trashed ? "/purge" : ""}`, { method: "DELETE" });
    if (!api.getToken()) return;
    invalidateList();
    // 只有详情页正开着这封邮件时才动详情区；从列表行直接删的，保持当前阅读位置。
    if (request === detailRequest && state.detail?.id === id) {
      detailRequest += 1;
      state.items = state.items.filter((it) => it.id !== id);
      state.detail = null;
      state.selectedId = null;
      renderList(state, listHandlers);
      const next = state.items[Math.min(Math.max(index, 0), state.items.length - 1)];
      if (!isMobile() && next) {
        await openEmail(next.id, true);
      } else {
        closeDetail();
      }
    }
    // 从列表行删的邮件没有被打开过，撤销时不该把详情区切走。
    toast(trashed ? "已彻底删除" : "已移入回收站", 2400,
      trashed ? undefined : { label: "撤销", onClick: () => restoreEmail(id, open !== null, open === null) });
    await loadList({ reset: true, silent: true });
  } catch (error) {
    toast(errorMessage(error));
  } finally { mailMutations.delete(id); }
}

async function restoreEmail(id: string, reopen = false, keepDetail = false): Promise<void> {
  const request = detailRequest;
  try {
    await api.request(`/api/emails/${encodeURIComponent(id)}/restore`, { method: "POST" });
    if (!api.getToken()) return;
    const sameView = request === detailRequest && !settings.isOpen();
    // 详情页的「恢复」回到列表；列表行删除后的撤销保持正在读的那封不动。
    if (sameView && !reopen && !keepDetail) {
      closeDetail();
    }
    await loadList({ reset: true, silent: true });
    if (reopen && sameView && request === detailRequest && !settings.isOpen() && !isMobile() && state.items.some(item => item.id === id)) {
      await openEmail(id);
    }
    toast("已恢复到收件箱");
  } catch (error) { toast(errorMessage(error)); }
}

async function markAllRead(): Promise<void> {
  if (state.filter === "trash") return;
  if (settings.isOpen() && !(await settings.close())) return;
  if (state.unread === 0) {
    toast("没有未读邮件");
    return;
  }
  try {
    await api.request("/api/emails/read-all", { method: "POST" });
    invalidateList();
    state.items.forEach((item) => {
      item.is_read = true;
    });
    state.unread = 0;
    renderList(state, listHandlers);
    toast("已全部标为已读");
  } catch (error) {
    toast(errorMessage(error));
  }
}

// ===========================================================================
// 登录
// ===========================================================================

async function handleLogin(event: Event): Promise<void> {
  event.preventDefault();

  const errBox = el<HTMLElement>("#login-err");
  errBox.textContent = "";

  const username = el<HTMLInputElement>("#username").value.trim();
  const password = el<HTMLInputElement>("#password").value;
  if (!username) {
    errBox.textContent = "请输入用户名";
    return;
  }
  if (!password) {
    errBox.textContent = "请输入密码";
    return;
  }

  setLoginBusy(true);

  try {
    const result = await api.request<LoginResult>("/api/auth/login", {
      method: "POST",
      body: {
        username,
        password,
        turnstile_token: turnstile.getToken(),
      },
    });
    api.setToken(result.token);
    // 只清密码：用户名留在框里，下次登录少打一遍。
    el<HTMLInputElement>("#password").value = "";
    await enterApp();
  } catch (error) {
    errBox.textContent = errorMessage(error);
    // token 是一次性的，失败后重新显示挂件并验证。
    turnstile.reset();
  } finally {
    setLoginBusy(false);
  }
}

/**
 * 读取登录前的公开配置：应用站点外观 + 按需初始化 Turnstile。
 *
 * 站点外观必须在登录前生效，所以和 Turnstile 共用这个不需要鉴权的接口。
 */
async function initLoginPage(): Promise<void> {
  try {
    const config = await api.request<AuthConfig>("/api/auth/config");
    applySiteIdentity(config);
    applyLoginBackground(config.site_background);

    if (!config.turnstile_required || !config.turnstile_site_key) return;

    el<HTMLElement>("#turnstile-field").hidden = false;
    turnstile = await mountTurnstile(
      config.turnstile_site_key,
      "#turnstile-container",
      prefersDark() ? "dark" : "light",
      () => {
        toast("人机验证加载失败，请检查网络");
      },
      // 验证通过后收起；过期、失败或重置后恢复显示。
      (token) => {
        el<HTMLElement>("#turnstile-field").hidden = Boolean(token);
      },
    );
  } catch {
    // 拿不到配置就用默认外观，隐藏验证框；登录接口会给出明确错误。
  }
}

/** 重新拉取公开配置并应用外观（保存后或登录后调用）。 */
async function refreshAppearance(): Promise<void> {
  try {
    const config = await api.request<AuthConfig>("/api/auth/config");
    applySiteIdentity(config);
    applyLoginBackground(config.site_background);
  } catch {
    // 外观刷新失败不影响主流程。
  }
}

// ===========================================================================
// 轮询
// ===========================================================================

/**
 * 页面可见时每 60 秒静默刷新。
 *
 * 静默 = 不替换整个列表，只更新数据并重绘，保留选中项与滚动位置。
 * `document.hidden` 时跳过，避免后台标签页无谓消耗 D1 配额。
 */
function startPolling(): void {
  stopPolling();
  pollTimer = setInterval(() => {
    void pollOnce();
  }, 60_000);
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce(): Promise<void> {
  if (document.hidden || !api.getToken() || state.loadingList || state.loadingMore || state.switching || searchTimer !== null) return;
  const request = ++listRequest;
  try {
    // 按服务端分页上限取回已加载数量，避免滚动多页后被轮询截断。
    const data = await listLoader.load(api, state.filter, state.search, Math.max(state.items.length, 20));
    if (!data || request !== listRequest) return;
    // 先比较再赋值：整表重绘会吞掉「按下」和「抬起」之间的一次点击，
    // 数据没变就不碰 DOM。
    const previous = state.items;
    const unchanged = state.nextCursor === data.next_cursor
      && state.unread === data.unread
      && previous.length === data.items.length
      && previous.every((item, index) => {
        const next = data.items[index];
        return next !== undefined && next.id === item.id && next.is_read === item.is_read;
      });
    state.items = data.items;
    state.nextCursor = data.next_cursor;
    state.unread = data.unread ?? state.unread;
    state.listError = null;
    if (!unchanged) renderList(state, listHandlers);
  } catch { /* 短暂网络错误不打断阅读。 */ }
}

// ===========================================================================
// 工具
// ===========================================================================

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "未知错误";
}

// ===========================================================================
// 事件绑定
// ===========================================================================

const settings = createSettingsController(
  api,
  (loaded) => {
    applySiteIdentity(loaded);
  },
  setSettingsView,
);

async function changeFilter(button: HTMLElement): Promise<void> {
  if (settings.isOpen() && !(await settings.close())) return;
  const filter = button.dataset["filter"];
  state.filter = filter === "trash" ? "trash" : filter === "unread" ? "unread" : "all";
  el<HTMLElement>("#list-title").textContent = listTitle();
  syncMailNavigation();
  setSidebarOpen(false);
  closeDetail();
  await loadList({ reset: true, silent: true });
}

function bindEvents(): void {
  el<HTMLFormElement>("#login-form").addEventListener("submit", (event) => {
    void handleLogin(event);
  });

  // 显示 / 隐藏密码：只切换 type，不改值，也不影响表单校验。
  el<HTMLButtonElement>("#password-toggle").addEventListener("click", () => {
    const input = el<HTMLInputElement>("#password");
    const shown = input.type === "text";
    input.type = shown ? "password" : "text";
    const button = el<HTMLButtonElement>("#password-toggle");
    button.setAttribute("aria-pressed", String(!shown));
    button.setAttribute("aria-label", shown ? "显示密码" : "隐藏密码");
    button.replaceChildren(icon(shown ? "eye" : "eye-off"));
  });

  // 主题与密度只影响本机显示，循环切换后立即生效。
  el<HTMLButtonElement>("#toggle-theme").addEventListener("click", () => {
    const order = ["system", "light", "dark"] as const;
    const next = order[(order.indexOf(themePreference()) + 1) % order.length]!;
    setThemePreference(next);
    syncPrefLabels();
    toast(`主题：${{ system: "跟随系统", light: "浅色", dark: "深色" }[next]}`);
  });
  el<HTMLButtonElement>("#toggle-density").addEventListener("click", () => {
    const next = densityPreference() === "compact" ? "comfortable" : "compact";
    setDensity(next);
    syncPrefLabels();
    toast(`列表密度：${next === "compact" ? "紧凑" : "标准"}`);
  });

  el<HTMLFormElement>("#settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void settings.save();
  });

  // 保存成功后重新应用外观，停留在右侧设置工作区。
  el<HTMLElement>("#settings-view").addEventListener("settings-saved", () => {
    toast("设置已保存");
    void refreshAppearance();
  });

  // 手机端设置页会隐藏邮件工具栏，保留一个菜单键打开侧栏，
  // 否则无法在设置与其他视图之间切换。
  el<HTMLElement>("#settings-menu").addEventListener("click", () => {
    setSidebarOpen(true);
  });

  el<HTMLElement>("#open-settings").addEventListener("click", () => {
    setSidebarOpen(false);
    if (settings.isOpen()) {
      void settings.close();
      return;
    }
    if (api.getToken()) {
      void settings.open().catch((error: unknown) => toast(errorMessage(error)));
    }
  });

  el<HTMLElement>("#logout").addEventListener("click", () => {
    void (async () => {
      try {
        await api.request("/api/auth/logout", { method: "POST" });
      } catch {
        // 无状态 JWT，服务端无需处理，失败也继续登出。
      }
      api.setToken("");
      navigation.replace({ filter: "all", id: null, search: "" });
      showLogin();
    })();
  });

  document.querySelectorAll<HTMLElement>(".nav-item[data-filter]").forEach((button) => {
    button.addEventListener("click", () => {
      void changeFilter(button).catch((error: unknown) => toast(errorMessage(error)));
    });
  });

  el<HTMLElement>("#mark-all-read").addEventListener("click", () => {
    void markAllRead();
  });

  el<HTMLButtonElement>("#refresh").addEventListener("click", (event) => {
    void refreshAll(event.currentTarget as HTMLButtonElement);
  });

  el<HTMLInputElement>("#search").addEventListener("input", (event) => {
    const value = (event.target as HTMLInputElement).value.trim();
    if (searchTimer !== null) clearTimeout(searchTimer);
    invalidateList();
    state.search = value;
    navigation.replace({ filter: state.filter, id: state.selectedId, search: value });
    // 防抖：连续输入时不要每敲一个字就重排整个列表。
    searchTimer = setTimeout(() => {
      searchTimer = null;
      // 关键词变了就得重新取第一页，不能只在本地列表里筛。
      void loadList({ reset: true }).catch((error: unknown) => toast(errorMessage(error)));
    }, 220);
  });

  el<HTMLElement>("#toggle-sidebar").addEventListener("click", () => {
    setSidebarOpen(!el<HTMLElement>("#sidebar").classList.contains("open"));
  });
  el<HTMLElement>("#sidebar-close").addEventListener("click", () => setSidebarOpen(false));
  el<HTMLElement>("#sidebar-backdrop").addEventListener("click", () => setSidebarOpen(false));
  window.matchMedia("(max-width: 860px)").addEventListener("change", () => setSidebarOpen(false));

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || document.querySelector("dialog[open]")) return;
    if (event.key !== "Escape") {
      if (!api.getToken() || isMobile() || settings.isOpen() || el<HTMLElement>("#sidebar").classList.contains("open") || state.loadingList || state.switching || state.loadingMore) return;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
      const direction = event.key === "ArrowDown" || event.key === "j" ? 1 : event.key === "ArrowUp" || event.key === "k" ? -1 : 0;
      if (direction && state.items.length > 0) {
        event.preventDefault();
        const index = state.items.findIndex(item => item.id === state.selectedId);
        const next = index < 0 ? (direction > 0 ? 0 : state.items.length - 1) : Math.max(0, Math.min(state.items.length - 1, index + direction));
        const id = state.items[next]!.id;
        if (id !== state.selectedId) void openEmail(id, true);
      } else if (event.key === "Delete" && state.selectedId && state.detail?.id === state.selectedId && !event.repeat) {
        event.preventDefault();
        void deleteEmail(state.selectedId);
      }
      return;
    }
    if (settings.isOpen()) {
      void settings.close();
      return;
    }
    if (el<HTMLElement>("#sidebar").classList.contains("open")) {
      setSidebarOpen(false);
      return;
    }
    navigation.back();
  });

  // 从后台切回来时立刻刷新，而不是等下一个 60 秒周期。
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && api.getToken()) {
      void pollOnce();
    }
  });
}

// ===========================================================================
// 启动
// ===========================================================================

async function boot(): Promise<void> {
  applyTheme();
  applyDensity();
  watchSystemTheme();
  mountIcons();
  renderDetailEmpty();
  bindEvents();
  syncPrefLabels();

  if (api.getToken()) {
    try {
      await api.request<SessionResult>("/api/auth/session");
      booting = false;
      await enterApp();
      return;
    } catch {
      // token 过期，落到登录页。
    }
  }

  // 先拿外观配置再显示登录页：品牌在配置回来之前是隐藏的，不会闪默认名。
  await initLoginPage();
  booting = false;
  showLogin();
}

/** 把当前主题与密度写进侧栏按钮的提示与名称。 */
function syncPrefLabels(): void {
  const theme = { system: "跟随系统", light: "浅色", dark: "深色" }[themePreference()];
  const density = densityPreference() === "compact" ? "紧凑" : "标准";
  const themeButton = el<HTMLButtonElement>("#toggle-theme");
  themeButton.title = `主题：${theme}（点击切换）`;
  themeButton.setAttribute("aria-label", `切换主题，当前：${theme}`);
  const densityButton = el<HTMLButtonElement>("#toggle-density");
  densityButton.title = `列表密度：${density}（点击切换）`;
  densityButton.setAttribute("aria-label", `切换列表密度，当前：${density}`);
}

void boot();
