/**
 * 设置工作区：在主区域中切换邮件视图与设置表单。
 */

import type { SettingsPatch, SettingsView } from "./api-types.ts";
import type { ApiClient } from "./api-client.ts";
import { el, isMobile, prefersReducedMotion } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { confirmDialog } from "./ui.ts";

export interface SettingsController {
  open(): Promise<void>;
  /** 返回 false 表示取消关闭或正在保存。 */
  close(): Promise<boolean>;
  /** 保存后停留在设置工作区。 */
  save(): Promise<void>;
  isOpen(): boolean;
  /** 登出时清除页面状态与未完成的打开请求。 */
  reset(): void;
}

/** 字节 → MB 的换算（表单用 MB 展示，后端用字节存储）。 */
const MB = 1024 * 1024;
const KB = 1024;

/**
 * 把多行文本解析成地址列表。
 *
 * 同时容忍逗号、分号和空白分隔 —— 用户常直接从别处粘贴
 * `a@b.com, c@d.com` 这种一行式的列表。去重由后端统一处理。
 */
function parseList(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function createSettingsController(
  api: ApiClient,
  afterOpen?: (settings: SettingsView) => void,
  onViewChange?: (open: boolean) => void,
): SettingsController {
  const view = (): HTMLElement => el<HTMLElement>("#settings-view");
  const form = (): HTMLFormElement => el<HTMLFormElement>("#settings-form");
  const errBox = (): HTMLElement => el<HTMLElement>("#settings-err");
  const text = (sel: string): HTMLInputElement => el<HTMLInputElement>(sel);
  const area = (sel: string): HTMLTextAreaElement => el<HTMLTextAreaElement>(sel);
  const num = (sel: string): HTMLInputElement => el<HTMLInputElement>(sel);
  const check = (sel: string): HTMLInputElement => el<HTMLInputElement>(sel);

  let opened = false;
  let dirty = false;
  let loading = false;
  let saving = false;
  let confirming = false;
  let requestVersion = 0;
  let saveVersion = 0;
  let baseline = "";
  let loaded = false;
  /** 最近一次从服务端读到的设置；状态徽标要靠它区分「已设置」与「未填」。 */
  let loadedSettings: SettingsView | null = null;

  const setDirty = (value: boolean): void => {
    dirty = value;
    el<HTMLElement>("#settings-dirty").hidden = !dirty;
    el<HTMLButtonElement>("#settings-save").disabled = !dirty || saving || loading || !loaded;
  };

  const show = (open: boolean): void => {
    opened = open;
    onViewChange?.(open);
    if (open) {
      el<HTMLElement>("#settings-title").focus({ preventScroll: true });
    } else {
      const target = isMobile() ? "#list-title" : "#open-settings";
      el<HTMLElement>(target).focus({ preventScroll: true });
    }
  };

  const close = async (): Promise<boolean> => {
    if (saving || confirming) return false;
    if (!opened) {
      requestVersion += 1;
      loading = false;
      return true;
    }
    if (dirty) {
      confirming = true;
      try {
        const discard = await confirmDialog(
          "放弃未保存的更改？",
          "当前设置尚未保存，返回邮件后将丢失这些修改。",
          "放弃更改",
        );
        if (!discard) return false;
      } finally {
        confirming = false;
      }
    }
    requestVersion += 1;
    setDirty(false);
    show(false);
    return true;
  };

  const updateDirty = (): void => {
    if (opened && loaded) setDirty(JSON.stringify(collect()) !== baseline);
  };
  form().addEventListener("input", updateDirty);
  form().addEventListener("change", updateDirty);

  // ---- 分区导航 ---------------------------------------------------------
  // 分区是模板里的静态结构，导航只建一次；滚动时同步高亮当前分区。
  const content = (): HTMLElement => el<HTMLElement>(".settings-content");
  const sections = (): HTMLElement[] => [...view().querySelectorAll<HTMLElement>(".settings-section[data-title]")];

  const setActiveChip = (id: string | null): void => {
    for (const chip of el<HTMLElement>("#settings-nav").querySelectorAll<HTMLButtonElement>(".settings-chip")) {
      const active = chip.dataset["target"] === id;
      chip.classList.toggle("active", active);
      if (active) chip.setAttribute("aria-current", "true");
      else chip.removeAttribute("aria-current");
    }
  };

  const buildNav = (): void => {
    const bar = el<HTMLElement>("#settings-nav");
    if (bar.childElementCount > 0) return;
    for (const section of sections()) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "settings-chip";
      chip.textContent = section.dataset["title"] ?? "";
      chip.dataset["target"] = section.id;
      chip.addEventListener("click", () => {
        // scroll-margin-top 负责留出顶部间距。
        section.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      });
      bar.append(chip);
    }
  };

  let scrollFrame = 0;
  content().addEventListener("scroll", () => {
    if (scrollFrame !== 0) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      const box = content();
      const all = sections();
      if (all.length === 0) return;
      // 滚到底时最后一段可能永远到不了顶部，单独处理。
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2) {
        setActiveChip(all[all.length - 1]!.id);
        return;
      }
      const top = box.getBoundingClientRect().top;
      let active = all[0]!.id;
      for (const section of all) {
        if (section.getBoundingClientRect().top - top <= 40) active = section.id;
      }
      setActiveChip(active);
    });
  }, { passive: true });

  // ---- 分区状态徽标 -----------------------------------------------------
  // 之前只能靠读 placeholder 判断「配了没有」，现在直接标在分区标题旁。
  type Badge = { text: string; tone: "ok" | "warn" | "off" };

  const setBadge = (name: string, badge: Badge | null): void => {
    const node = view().querySelector<HTMLElement>(`[data-badge="${name}"]`);
    if (!node) return;
    node.hidden = badge === null;
    node.className = `settings-badge${badge ? ` ${badge.tone}` : ""}`;
    node.textContent = badge?.text ?? "";
  };

  /** 密钥输入框留空表示不改；只要原来设过或现在填了内容就算「已设置」。 */
  const secretSet = (selector: string, flag: boolean): boolean =>
    flag || text(selector).value.trim() !== "";

  const updateBadges = (): void => {
    const saved = loadedSettings;
    if (!saved) return;

    const custom = text("#site-logo").value.trim() !== "" || text("#site-background").value.trim() !== "";
    setBadge("appearance", custom ? { text: "已自定义", tone: "ok" } : null);

    // 后端：secret 非空即视为启用；前端还需要 Site Key 才能渲染挂件。
    const siteKey = text("#ts-site-key").value.trim() !== "";
    const secret = secretSet("#ts-secret", saved.turnstile_secret_set);
    setBadge("security", secret && siteKey
      ? { text: "人机验证已启用", tone: "ok" }
      : secret || siteKey ? { text: "配置不完整", tone: "warn" } : { text: "未启用", tone: "off" });

    // 后端：启用 Telegram 需 Token + Chat ID；启用 Bark 需 Device Key。
    const telegram = check("#tg-enabled").checked
      && secretSet("#tg-token", saved.telegram_bot_token_set)
      && text("#tg-chat").value.trim() !== "";
    const bark = check("#bark-enabled").checked && secretSet("#bark-key", saved.bark_device_key_set);
    const channels = Number(telegram) + Number(bark);
    setBadge("notify", channels > 0 ? { text: `${channels} 个渠道已启用`, tone: "ok" } : { text: "未启用", tone: "off" });

    // 后端：R2 四项要么全空，要么全填。
    const filled = [
      text("#r2-account").value.trim() !== "",
      secretSet("#r2-access-key", saved.r2_access_key_id_set),
      secretSet("#r2-secret-key", saved.r2_secret_access_key_set),
      text("#r2-bucket").value.trim() !== "",
    ].filter(Boolean).length;
    setBadge("storage", filled === 4
      ? { text: "已配置", tone: "ok" }
      : filled === 0 ? { text: "未配置", tone: "off" } : { text: "配置不完整", tone: "warn" });

    const parts: string[] = [];
    const blocked = parseList(area("#blocked-senders").value).length;
    const allowed = parseList(area("#allowed-recipients").value).length;
    if (blocked > 0) parts.push(`黑名单 ${blocked} 条`);
    if (allowed > 0) parts.push(`白名单 ${allowed} 条`);
    setBadge("filter", parts.length > 0 ? { text: parts.join(" · "), tone: "ok" } : null);
  };

  // ---- Logo / 背景预览 --------------------------------------------------
  // 与后端 `safe_image_source` 同一套规则：https、站内单斜杠路径、data:image。
  const safeImageSource = (value: string): boolean => {
    const source = value.trim();
    if (!source || source.length > 2048) return false;
    if (/[\u0000-\u001f\u007f]/.test(source)) return false;
    const lower = source.toLowerCase();
    return lower.startsWith("data:image/")
      || lower.startsWith("https://")
      || (source.startsWith("/") && !source.startsWith("//"));
  };

  // 连续输入时旧的加载事件可能晚到，用版本号丢弃过期的结果。
  const previewVersion = new Map<HTMLElement, number>();

  const updatePreview = (selector: string, boxSelector: string, fallback: IconName): void => {
    const box = el<HTMLElement>(boxSelector);
    const value = text(selector).value.trim();
    const version = (previewVersion.get(box) ?? 0) + 1;
    previewVersion.set(box, version);
    box.classList.remove("invalid");
    if (!value) {
      box.replaceChildren(icon(fallback));
      return;
    }
    if (!safeImageSource(value)) {
      box.classList.add("invalid");
      box.replaceChildren(icon("alert"));
      return;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.addEventListener("error", () => {
      if (previewVersion.get(box) !== version) return;
      box.classList.add("invalid");
      box.replaceChildren(icon("alert"));
    });
    img.src = value;
    box.replaceChildren(img);
  };

  const refreshMeta = (): void => {
    updateBadges();
    updatePreview("#site-logo", "#site-logo-preview", "mail");
    updatePreview("#site-background", "#site-background-preview", "image");
  };
  form().addEventListener("input", refreshMeta);
  form().addEventListener("change", refreshMeta);

  // ---- 测试推送 ---------------------------------------------------------
  // 用独立按钮而不是表单提交：测试不应触发保存，也不该改动 dirty 状态。
  let testing = false;
  const testResult = (): HTMLElement => el<HTMLElement>("#test-push-result");

  type TestChannel = { name: string; status: string; message: string };
  type TestPayload = { channels: TestChannel[]; all_skipped: boolean };

  /** 一行结果：圆点 + 文案。 */
  const resultRow = (status: string, text: string): HTMLElement => {
    const row = document.createElement("div");
    row.className = `push-test-row ${status}`;
    row.append(
      Object.assign(document.createElement("span"), { className: "dot" }),
      Object.assign(document.createElement("span"), { className: "msg", textContent: text }),
    );
    return row;
  };

  /**
   * 只显示结论：全部成功就一行「测试成功」，否则只列失败项。
   *
   * 中间的「已发送」「已跳过」对使用者没有信息量，反倒是噪音。
   */
  const renderTestResult = (payload: TestPayload): void => {
    const box = testResult();
    box.replaceChildren();
    box.hidden = false;

    if (payload.all_skipped) {
      box.append(resultRow("skipped", "未启用通知渠道"));
      return;
    }

    const failed = payload.channels.filter((c) => c.status === "failed");
    if (failed.length === 0) {
      box.append(resultRow("ok", "测试成功"));
      return;
    }
    for (const channel of failed) {
      // 没有渠道名（网络层失败）时只显示原因，避免「请求失败：请求失败」这种重复。
      const text = channel.name ? `${channel.name}：${channel.message}` : channel.message;
      box.append(resultRow("failed", text));
    }
  };

  /** 展示最近一次真实推送的成功记录。 */
  const lastPushBox = (): HTMLElement => el<HTMLElement>("#last-push-result");
  const renderLastPush = (log: {
    at: number;
    subject: string;
    code: string;
    ok: boolean;
  } | null): void => {
    const box = lastPushBox();
    box.replaceChildren();
    box.hidden = !log?.ok;
    if (!log?.ok) return;
    const when = new Date(log.at * 1000).toLocaleString("zh-CN", { hour12: false });
    box.append(resultRow("ok", `${when} 收到验证码 ${log.code}`));
  };

  const loadLastPush = async (request: number): Promise<void> => {
    renderLastPush(null);
    try {
      const data = await api.request<{ last_push: Parameters<typeof renderLastPush>[0] }>(
        "/api/settings/last-push",
      );
      if (request === requestVersion) renderLastPush(data.last_push);
    } catch {
      // 读不到就不显示，不打扰用户。
    }
  };

  const testButton = (): HTMLButtonElement => el<HTMLButtonElement>("#test-push");
  testButton().addEventListener("click", () => {
    if (testing) return;
    testing = true;
    const button = testButton();
    button.disabled = true;
    button.textContent = "测试中…";
    testResult().hidden = true;

    void (async () => {
      try {
        const payload = await api.request<TestPayload>("/api/settings/test-push", {
          method: "POST",
        });
        renderTestResult(payload);
      } catch (error) {
        // 网络层就失败了，没有渠道可归因，直接给一条失败行。
        renderTestResult({
          channels: [
            { name: "", status: "failed", message: error instanceof Error ? error.message : "请求失败" },
          ],
          all_skipped: false,
        });
      } finally {
        testing = false;
        button.disabled = false;
        button.textContent = "测试";
      }
    })();
  });

  const setControlsDisabled = (disabled: boolean): void => {
    form().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea").forEach((control) => {
      control.disabled = disabled;
    });
    el<HTMLButtonElement>("#settings-save").disabled = disabled || !dirty || !loaded;
  };

  /**
   * 密钥输入框的统一处理：永不回填明文，只更新 placeholder。
   *
   * 留空提交时后端会当成 `None`（保持不变），所以用户可以放心
   * 只改其它字段而不动密钥。
   */
  const fillSecret = (sel: string, isSet: boolean, fallback: string): void => {
    const input = text(sel);
    input.value = "";
    input.placeholder = isSet ? "已设置，留空表示不修改" : fallback;
  };

  /** 把服务端配置填进表单。 */
  const fill = (settings: SettingsView): void => {
    text("#site-name").value = settings.site_name;
    text("#site-logo").value = settings.site_logo;
    text("#site-background").value = settings.site_background;

    text("#ts-site-key").value = settings.turnstile_site_key;
    fillSecret(
      "#ts-secret",
      settings.turnstile_secret_set,
      "0x4AAA...",
    );

    check("#tg-enabled").checked = settings.telegram_enabled;
    text("#tg-chat").value = settings.telegram_chat_id;
    fillSecret(
      "#tg-token",
      settings.telegram_bot_token_set,
      "123456:ABC-DEF...",
    );

    check("#bark-enabled").checked = settings.bark_enabled;
    text("#bark-server").value = settings.bark_server;
    fillSecret(
      "#bark-key",
      settings.bark_device_key_set,
      "设备 Key",
    );

    // R2：账号 ID 与桶名是明文，回填；两个密钥只更新 placeholder。
    text("#r2-account").value = settings.r2_account_id;
    text("#r2-bucket").value = settings.r2_bucket;
    fillSecret(
      "#r2-access-key",
      settings.r2_access_key_id_set,
      "R2 API 令牌的 Access Key ID",
    );
    fillSecret(
      "#r2-secret-key",
      settings.r2_secret_access_key_set,
      "R2 API 令牌的 Secret Access Key",
    );

    // 地址列表：一行一条，最直观也最容易从别处整段粘贴。
    area("#blocked-senders").value = settings.blocked_senders.join("\n");
    area("#allowed-recipients").value = settings.allowed_recipients.join("\n");

    num("#max-message").value = String(Math.round(settings.max_message_bytes / MB));
    num("#max-body").value = String(Math.round(settings.max_body_bytes / KB));
    num("#max-attachment").value = String(Math.round(settings.max_attachment_bytes / MB));
    num("#r2-concurrency").value = String(settings.r2_concurrency);

    num("#page-size").value = String(settings.page_size_default);
    num("#page-size-max").value = String(settings.page_size_max);
  };

  /**
   * 读一个数值输入框并换算成目标单位。
   *
   * 输入框可能被用户清空，`Number("")` 是 0 而不是 NaN，所以这里显式
   * 判空后再解析；非法值直接返回 `undefined`，让后端保留原值。
   */
  const readNumber = (sel: string, scale: number): number | undefined => {
    const raw = num(sel).value.trim();
    if (!raw) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return Math.round(parsed * scale);
  };

  /** 收集表单；密钥与无效数值留空时保持不变。 */
  const collect = (): SettingsPatch => {
    const patch: SettingsPatch = {
      site_name: text("#site-name").value.trim(),
      site_logo: text("#site-logo").value.trim(),
      site_background: text("#site-background").value.trim(),
      turnstile_site_key: text("#ts-site-key").value.trim(),
      telegram_enabled: check("#tg-enabled").checked,
      telegram_chat_id: text("#tg-chat").value.trim(),
      bark_enabled: check("#bark-enabled").checked,
      bark_server: text("#bark-server").value.trim(),
      r2_account_id: text("#r2-account").value.trim(),
      r2_bucket: text("#r2-bucket").value.trim(),
      blocked_senders: parseList(area("#blocked-senders").value),
      allowed_recipients: parseList(area("#allowed-recipients").value),
    };

    // 密钥：只在用户真的输入了内容时才提交（留空 = 不修改）。
    const tsSecret = text("#ts-secret").value.trim();
    if (tsSecret) patch.turnstile_secret = tsSecret;

    const tgToken = text("#tg-token").value.trim();
    if (tgToken) patch.telegram_bot_token = tgToken;

    const barkKey = text("#bark-key").value.trim();
    if (barkKey) patch.bark_device_key = barkKey;

    const r2AccessKey = text("#r2-access-key").value.trim();
    if (r2AccessKey) patch.r2_access_key_id = r2AccessKey;

    const r2SecretKey = text("#r2-secret-key").value.trim();
    if (r2SecretKey) patch.r2_secret_access_key = r2SecretKey;

    // 数值项：清空或非法时不提交，后端保留原值。
    const maxMessage = readNumber("#max-message", MB);
    if (maxMessage !== undefined) patch.max_message_bytes = maxMessage;

    const maxBody = readNumber("#max-body", KB);
    if (maxBody !== undefined) patch.max_body_bytes = maxBody;

    const maxAttachment = readNumber("#max-attachment", MB);
    if (maxAttachment !== undefined) patch.max_attachment_bytes = maxAttachment;

    const concurrency = readNumber("#r2-concurrency", 1);
    if (concurrency !== undefined) patch.r2_concurrency = concurrency;

    const pageSize = readNumber("#page-size", 1);
    if (pageSize !== undefined) patch.page_size_default = pageSize;

    const pageSizeMax = readNumber("#page-size-max", 1);
    if (pageSizeMax !== undefined) patch.page_size_max = pageSizeMax;

    return patch;
  };

  return {
    async open(): Promise<void> {
      if (loading || saving || opened) return;
      loading = true;
      loaded = false;
      setControlsDisabled(true);
      const request = ++requestVersion;
      errBox().textContent = "";
      try {
        const config = await api.request<SettingsView>("/api/settings");
        if (request !== requestVersion) return;
        fill(config);
        loadedSettings = config;
        loaded = true;
        baseline = JSON.stringify(collect());
        setDirty(false);
        buildNav();
        refreshMeta();
        content().scrollTop = 0;
        setActiveChip(sections()[0]?.id ?? null);
        show(true);
        afterOpen?.(config);
        void loadLastPush(request);
      } catch (error) {
        if (request === requestVersion) {
          errBox().textContent = error instanceof Error ? error.message : "设置加载失败";
          show(true);
        }
        throw error;
      } finally {
        if (request === requestVersion) {
          loading = false;
          setControlsDisabled(!loaded);
        }
      }
    },

    close,

    isOpen(): boolean {
      return opened || loading;
    },

    reset(): void {
      requestVersion += 1;
      saveVersion += 1;
      opened = false;
      loading = false;
      saving = false;
      confirming = false;
      loaded = false;
      baseline = "";
      loadedSettings = null;
      setDirty(false);
      setControlsDisabled(false);
      el<HTMLButtonElement>("#settings-save").removeAttribute("aria-busy");
      onViewChange?.(false);
    },

    async save(): Promise<void> {
      if (!opened || saving || loading || !loaded || !dirty || !form().reportValidity()) return;
      saving = true;
      const request = ++saveVersion;
      const patch = collect();
      const button = el<HTMLButtonElement>("#settings-save");
      errBox().textContent = "";
      setControlsDisabled(true);
      button.setAttribute("aria-busy", "true");
      try {
        const saved = await api.request<SettingsView>("/api/settings", {
          method: "PUT",
          body: patch,
        });
        if (request !== saveVersion) return;
        fill(saved);
        loadedSettings = saved;
        baseline = JSON.stringify(collect());
        setDirty(false);
        refreshMeta();
        view().dispatchEvent(new CustomEvent("settings-saved", { bubbles: true }));
      } catch (error) {
        if (request !== saveVersion) return;
        errBox().textContent = error instanceof Error ? error.message : "保存失败";
        content().scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      } finally {
        if (request === saveVersion) {
          saving = false;
          setControlsDisabled(false);
          button.removeAttribute("aria-busy");
        }
      }
    },
  };
}
