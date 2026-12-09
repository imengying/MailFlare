/**
 * 邮件详情渲染。
 *
 * 这里负责组装 DOM 与交互，正文通过带 CSP 的 sandbox iframe 渲染。
 */

import type { AttachmentMeta, EmailDetail } from "./api-types.ts";
import { create, formatSize } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { buildSrcdoc } from "./mail-render.ts";
import type { AppState } from "./state.ts";
import { senderInitial, senderTone } from "./sender.ts";
import { copyText, emptyState, toast } from "./ui.ts";
import { buildZip, safeFileName } from "./zip.ts";

export interface DetailHandlers {
  onBack(): void;
  /** 重新拉取列表与当前邮件；传入按钮以便做转圈与禁用。 */
  onRefresh(button: HTMLButtonElement): void;
  /** 删除。 */
  onDelete(id: string): void;
  onRestore(id: string): void;
}

/** 详情加载中的骨架屏。 */
export function renderDetailLoading(): void {
  const pane = document.querySelector<HTMLElement>("#detail-pane");
  if (!pane) return;

  const head = create("div", { className: "detail-head" });
  head.append(
    create("div", { className: "skeleton", style: "height:23px;width:60%;margin-bottom:20px" }),
    create("div", { className: "skeleton", style: "height:12px;width:75%;margin-bottom:9px" }),
    create("div", { className: "skeleton", style: "height:12px;width:55%" }),
  );

  const body = create("div", { className: "body-wrap" });
  body.append(create("div", { className: "skeleton", style: "height:260px;margin-top:16px" }));

  pane.replaceChildren(head, body);
}

/** 详情加载失败。 */
export function renderDetailError(message: string): void {
  const pane = document.querySelector<HTMLElement>("#detail-pane");
  if (!pane) return;
  pane.replaceChildren(emptyState("邮件加载失败", message || "请稍后重试"));
}

/** 渲染详情头部（主题、元信息、操作按钮）。 */
export function renderDetail(state: AppState, handlers: DetailHandlers): void {
  const detail = state.detail;
  const pane = document.querySelector<HTMLElement>("#detail-pane");
  if (!detail || !pane) return;

  const head = create("div", { className: "detail-head" });
  head.append(create("h1", { className: "detail-subject", textContent: detail.subject || "(无主题)" }));
  if (detail.otp_code) {
    const hasListCode = state.items.some(item => item.id === detail.id && item.otp_code === detail.otp_code);
    head.append(buildOtp(detail.otp_code, !hasListCode));
  }

  const delivery = create("div", { className: "meta-delivery" });
  if (detail.recipient) {
    const address = create("dl", { className: "meta-line" });
    const recipient = create("dd", { className: "recipient-value" });
    recipient.append(create("span", { textContent: detail.recipient, title: detail.recipient }));
    const copy = create("button", { className: "btn ghost icon-btn sm copy-address", type: "button", title: "复制收件地址", ariaLabel: "复制收件地址" });
    copy.append(icon("copy"));
    copy.addEventListener("click", () => {
      void copyText(detail.recipient, "收件地址已复制");
    });
    recipient.append(copy);
    address.append(create("dt", { textContent: "收件人" }), recipient);
    delivery.append(address);
  }
  const received = new Date(detail.created_at);
  const time = create("time", {
    className: "meta-time",
    title: "接收时间",
    textContent: received.toLocaleString("zh-CN", { hour12: false }),
  });
  if (!Number.isNaN(received.getTime())) time.dateTime = received.toISOString();
  delivery.append(time);

  const metaWrap = create("div", { className: "detail-meta" });
  const info = create("div", { className: "detail-info" });
  metaWrap.append(
    create("span", { className: `mail-avatar detail-avatar tone-${senderTone(detail.sender)}`, textContent: senderInitial(detail.sender), ariaHidden: "true" }),
    info,
  );
  const senderRow = create("div", { className: "meta-sender" });
  if (detail.sender) {
    const sender = create("dl", { className: "meta-line" });
    sender.append(create("dt", { textContent: "发件人" }), create("dd", { textContent: detail.sender }));
    senderRow.append(sender);
  }
  if (detail.push_status) {
    const ok = detail.push_status === "ok";
    senderRow.append(
      create("span", {
        className: `push-badge ${ok ? "ok" : "failed"}`,
        textContent: ok ? "已推送" : detail.push_status === "pending" ? "等待推送重试" : "推送失败",
        title: ok ? "验证码已发送到通知渠道" : detail.push_status === "pending" ? "系统将限时重试失败的渠道" : "验证码推送未完成，可在设置页测试通知渠道",
      }),
    );
  }
  if (senderRow.childElementCount > 0) info.append(senderRow);
  info.append(delivery);
  head.append(metaWrap);
  if (detail.storage_status !== "complete") {
    const notice = create("div", { className: "notice", id: "storage-notice", role: "status" });
    let message = "彻底删除尚未完成，期间无法恢复；请再次点击「彻底删除」继续清理。";
    if (detail.storage_status === "pending") {
      message = "部分附件暂未保存，系统正在重试。";
      if (detail.deleted_at !== null) message += "等待附件恢复完成后，才能彻底删除。";
    }
    notice.append(icon("alert"), create("span", { textContent: message }));
    head.append(notice);
  }

  const body = create("div", { className: "body-wrap" });
  body.append(buildBody(detail), ...buildAttachments(detail));
  pane.replaceChildren(buildActions(detail, handlers), head, body);
}

function buildOtp(code: string, showCopy: boolean): HTMLElement {
  const bar = create("div", { className: "otp-bar", ariaLabel: "邮件验证码" });
  const value = create("span", { className: "otp-code", textContent: code });
  bar.append(create("span", { className: "otp-label", textContent: "验证码" }), value);
  if (!showCopy) return bar;

  const copy = create("button", { className: "btn sm", type: "button", ariaLabel: "复制验证码" });
  const label = create("span", { textContent: "复制" });
  copy.append(icon("copy"), label);
  let feedback: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener("click", () => {
    void copyText(code, "验证码已复制").then(ok => {
      if (!ok || !copy.isConnected) return;
      clearTimeout(feedback);
      copy.replaceChildren(icon("check"), label);
      feedback = setTimeout(() => copy.replaceChildren(icon("copy"), label), 1600);
    });
  });
  bar.append(copy);
  return bar;
}

/** 操作按钮组。 */
function buildActions(detail: EmailDetail, handlers: DetailHandlers): HTMLElement {
  const toolbar = create("div", { className: "detail-toolbar", role: "group", ariaLabel: "邮件操作" });
  const actions = create("div", { className: "detail-actions" });

  const back = create("button", { className: "btn sm ghost detail-back", type: "button", textContent: "返回" });
  back.prepend(icon("back"));
  back.addEventListener("click", handlers.onBack);
  toolbar.append(back, actions);

  // 手机上列表工具栏整条隐藏，刷新并到详情操作栏里。
  const refresh = create("button", { className: "btn sm ghost icon-btn detail-refresh", type: "button", ariaLabel: "刷新邮件", title: "刷新邮件" });
  refresh.append(icon("refresh"));
  refresh.addEventListener("click", () => handlers.onRefresh(refresh));
  actions.append(refresh);

  if (detail.deleted_at !== null) {
    const deleteBtn = create("button", { className: "btn sm ghost danger", type: "button", textContent: "彻底删除" });
    deleteBtn.prepend(icon("trash"));
    deleteBtn.addEventListener("click", () => handlers.onDelete(detail.id));
    const restore = create("button", { className: "btn sm ghost", type: "button", textContent: "恢复" });
    restore.prepend(icon("restore"));
    restore.disabled = detail.storage_status === "purging";
    if (restore.disabled) restore.setAttribute("aria-describedby", "storage-notice");
    deleteBtn.disabled = detail.storage_status === "pending";
    if (deleteBtn.disabled) deleteBtn.setAttribute("aria-describedby", "storage-notice");
    restore.addEventListener("click", () => handlers.onRestore(detail.id));
    actions.append(restore, create("span", { className: "action-divider", ariaHidden: "true" }), deleteBtn);
  }
  return toolbar;
}

/** 正文区域。 */
function buildBody(detail: EmailDetail): HTMLElement {
  const box = create("div", { className: "body-scroll" });

  if (detail.html_body) {
    const frame = create("div", { className: "mail-frame" });
    frame.append(buildIframe(detail.html_body));
    box.append(frame);
    return box;
  }

  if (detail.text_body) {
    box.append(create("pre", { className: "text-body", textContent: detail.text_body }));
    return box;
  }

  box.append(emptyState("没有正文", "这封邮件只包含附件或正文为空"));
  return box;
}

/** iframe 最大高度；超过这个高度就放开内部滚动，避免生成几万像素高的元素。 */
const MAX_IFRAME_HEIGHT = 12000;

/** 沙箱 iframe。 */
function buildIframe(html: string): HTMLIFrameElement {
  const iframe = create("iframe", { className: "mail-html", title: "邮件正文" });
  // sandbox 取值说明（每一项都是必需的）：
  // - allow-same-origin：只用于读 documentElement.scrollHeight 做自适应高度。
  //   单独存在时**不会**授予脚本能力（无 allow-scripts），也无法访问父页面。
  // - allow-popups + allow-popups-to-escape-sandbox：邮件里的 <a target="_blank">
  //   才能在新标签页打开。缺了这两个，链接点了没反应——这是邮件客户端的基本预期。
  // - **不含 allow-scripts**：脚本一律不执行。这是防 XSS 的核心。
  // - **不含 allow-top-navigation**：防止邮件把整个页面导航走。
  // - **不含 allow-forms**：防止钓鱼表单提交（另有 CSP 的 form-action 'none' 兜底）。
  iframe.setAttribute(
    "sandbox",
    "allow-same-origin allow-popups allow-popups-to-escape-sandbox",
  );
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.srcdoc = buildSrcdoc(html);

  iframe.addEventListener("load", () => {
    fitIframe(iframe);

    // 图片是异步加载的，加载完正文会变高；只在 load 时算一次会把底部截断。
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;
      for (const img of doc.querySelectorAll("img")) {
        if (img.complete) continue;
        img.addEventListener("load", () => fitIframe(iframe));
        img.addEventListener("error", () => fitIframe(iframe));
      }
    } catch {
      // 读不到文档就退化成固定高度。
    }

    // 字体替换等布局变化没有事件可听，补两次延迟重算。
    setTimeout(() => fitIframe(iframe), 400);
    setTimeout(() => fitIframe(iframe), 1200);
  });

  return iframe;
}

/**
 * 按正文实际高度调整 iframe，避免「外层 + iframe 内部」两条滚动条。
 *
 * - 正文不超高：iframe 撑到完整高度并关掉内部滚动，只留 `.detail-pane` 一条。
 * - 正文超长：iframe 定高，此时必须放开内部滚动，否则尾部内容永远读不到；
 *   这是超长邮件的无奈之选，普通邮件走不到这个分支。
 */
function fitIframe(iframe: HTMLIFrameElement): void {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return;
    const full = Math.max(doc.documentElement.scrollHeight, 320);
    if (full > MAX_IFRAME_HEIGHT) {
      iframe.style.height = `${MAX_IFRAME_HEIGHT}px`;
      iframe.setAttribute("scrolling", "yes");
    } else {
      iframe.style.height = `${full}px`;
      iframe.setAttribute("scrolling", "no");
    }
  } catch {
    // 跨域文档读不到 scrollHeight，保持默认高度。
  }
}

/** 附件类型归类：决定图标与配色。 */
type AttachmentKind = "image" | "archive" | "text" | "media" | "file";

function attachmentKind(file: AttachmentMeta): AttachmentKind {
  const type = file.content_type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/") || type.startsWith("video/")) return "media";
  const ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1]?.toLowerCase() ?? "";
  if (["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "tgz"].includes(ext)) return "archive";
  if (type.startsWith("text/") || ["txt", "md", "csv", "log", "json", "xml", "yml", "yaml"].includes(ext)) return "text";
  return "file";
}

const KIND_ICON: Record<AttachmentKind, IconName> = {
  image: "image",
  archive: "archive",
  text: "file-text",
  media: "media",
  file: "file",
};

/** 图片附件在页面内直接展开预览。 */
function buildPreview(file: AttachmentMeta, url: string): HTMLElement {
  const box = create("div", { className: "att-preview" });
  const img = create("img", { alt: `附件预览：${file.filename || "图片"}`, src: url, loading: "lazy" });
  // 下载票据可能已过期，或图片本身损坏：收起预览，不留一块破图。
  img.addEventListener("error", () => {
    box.replaceChildren(create("span", { className: "att-preview-note", textContent: "预览加载失败，可下载后查看" }));
  });
  box.append(img);
  return box;
}

/** 把全部可下载附件打成一个 ZIP。 */
async function downloadAll(detail: EmailDetail, button: HTMLButtonElement): Promise<void> {
  const urlByIndex = new Map(detail.attachment_urls.map((entry) => [entry.index, entry.url]));
  const files = detail.attachments.filter((att) => !att.inline && urlByIndex.has(att.index));
  if (files.length === 0) return;

  const label = create("span", { textContent: "打包下载" });
  button.disabled = true;
  button.replaceChildren(icon("refresh"), create("span", { textContent: "打包中…" }));

  try {
    const entries = [];
    for (const file of files) {
      const response = await fetch(urlByIndex.get(file.index)!);
      if (!response.ok) throw new Error(`「${file.filename || "附件"}」下载失败（HTTP ${response.status}）`);
      entries.push({ name: safeFileName(file.filename, `附件-${file.index}`), data: new Uint8Array(await response.arrayBuffer()) });
    }
    const link = create("a", { href: URL.createObjectURL(buildZip(entries)) });
    link.download = `${safeFileName(detail.subject || "邮件", "邮件")}-附件.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    // 立即 revoke 会让部分浏览器来不及开始下载，延后释放。
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    toast(`已打包 ${entries.length} 个附件`);
  } catch (error) {
    toast(error instanceof Error ? error.message : "打包失败，请逐个下载");
  } finally {
    button.disabled = false;
    button.replaceChildren(icon("archive"), label);
  }
}

/** 附件列表（不含内联资源）。 */
function buildAttachments(detail: EmailDetail): HTMLElement[] {
  const files = detail.attachments.filter((att) => !att.inline);
  if (files.length === 0) return [];

  const urlByIndex = new Map(detail.attachment_urls.map((entry) => [entry.index, entry.url]));
  const section = create("section", { className: "attachments", ariaLabel: "邮件附件" });
  const head = create("div", { className: "attachments-head" });
  const heading = create("h2", { className: "section-label", textContent: `附件 · ${files.length}` });
  heading.prepend(icon("paperclip"));
  head.append(heading);
  const downloadable = files.filter((file) => urlByIndex.has(file.index)).length;
  if (downloadable > 1) {
    const all = create("button", { className: "btn sm ghost", type: "button" });
    all.append(icon("archive"), create("span", { textContent: "打包下载" }));
    all.addEventListener("click", () => {
      void downloadAll(detail, all);
    });
    head.append(all);
  }
  const list = create("div", { className: "attachment-list" });
  section.append(head, list);

  for (const file of files) {
    const url = urlByIndex.get(file.index);
    const kind = attachmentKind(file);
    const node = create("div", { className: `att${url ? "" : " missing"}` });
    const main = create("div", { className: "att-main" });
    const name = file.filename || "附件";
    const info = create("div", { className: "att-info" });
    info.append(
      create("span", { className: "name", textContent: name, title: name }),
      create("span", { className: "size", textContent: formatSize(file.size) }),
    );
    main.append(icon(KIND_ICON[kind], `icon tone-${kind}`));
    if (url) {
      const link = create("a", { href: url, title: `下载 ${name}` });
      link.setAttribute("download", name);
      link.append(info);
      main.append(link);
      if (kind === "image") {
        const toggle = create("button", { className: "btn ghost att-action", type: "button", ariaLabel: `预览 ${name}`, title: "预览", ariaExpanded: "false" });
        toggle.append(icon("eye"));
        const preview = buildPreview(file, url);
        preview.hidden = true;
        toggle.addEventListener("click", () => {
          preview.hidden = !preview.hidden;
          toggle.setAttribute("aria-expanded", String(!preview.hidden));
        });
        main.append(toggle);
        node.append(main, preview);
      } else {
        node.append(main);
      }
    } else {
      const explanation = "暂无可下载文件。";
      info.append(
        create("span", { className: "attachment-status", textContent: "未保存", title: explanation }),
        create("span", { className: "attachment-help", textContent: explanation }),
      );
      main.append(info);
      node.append(main);
    }
    list.append(node);
  }
  return [section];
}
