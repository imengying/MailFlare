/**
 * 邮件列表渲染。
 *
 * 纯渲染函数：只读 `AppState`，不改它。所有交互通过回调注入，
 * 这样渲染逻辑可以独立测试，也不会和网络层纠缠。
 */

import type { EmailSummary } from "./api-types.ts";
import { create, el, formatTime } from "./dom.ts";
import { icon } from "./icons.ts";
import type { AppState } from "./state.ts";
import { senderInitial, senderLabel, senderTone } from "./sender.ts";
import { emptyState, skeletonRows } from "./ui.ts";
import { setUnreadTitle } from "./site-theme.ts";

export interface ListHandlers {
  /** 点击某封邮件。 */
  onOpen(id: string): void;
  /** 加载下一页。 */
  onLoadMore(): void;
  /** 加载失败后重试。 */
  onRetry(): void;
  /** 列表行的快捷操作；回收站里不提供。 */
  onMarkRead(id: string): void;
  onDelete(id: string): void;
}

/** 更新侧边栏「未读邮件」角标。 */
function renderUnreadBadge(state: AppState): void {
  setUnreadTitle(state.unread);
  const badge = el<HTMLElement>("#count-unread-nav");
  if (state.unread > 0) {
    badge.hidden = false;
    badge.textContent = state.unread > 99 ? "99+" : String(state.unread);
  } else {
    badge.hidden = true;
    badge.textContent = "";
  }
}

/** 渲染整个列表。 */
export function renderList(state: AppState, handlers: ListHandlers): void {
  const pane = el<HTMLElement>("#list-pane");
  const focusedId = pane.contains(document.activeElement)
    ? (document.activeElement as HTMLElement).dataset["mailId"] : undefined;
  renderUnreadBadge(state);
  const count = el<HTMLElement>("#list-count");
  count.hidden = state.items.length === 0;
  // 搜索已由后端过滤，显示当前已加载的邮件数量；后面还有分页时加「+」，
  // 免得把「已加载数」误读成总数。
  count.textContent = `${state.items.length} 封${state.nextCursor !== null ? "+" : ""}`;
  count.title = state.nextCursor !== null
    ? `已加载 ${state.items.length} 封，还有更多`
    : `共 ${state.items.length} 封`;
  const allRead = el<HTMLButtonElement>("#mark-all-read");
  allRead.disabled = state.unread === 0 || state.filter === "trash";
  allRead.title = state.filter === "trash" ? "回收站不参与全部已读操作" : state.unread === 0 ? "没有未读邮件" : `将 ${state.unread} 封未读邮件标为已读`;

  if (state.loadingList) {
    pane.replaceChildren(...skeletonRows(6));
    return;
  }

  // 切换筛选时保留旧列表，只降低透明度表示「正在换」。
  // 直接清空再填会闪一下骨架屏，观感像整页刷新。
  pane.classList.toggle("is-switching", state.switching);

  const items = state.items;
  if (items.length === 0) {
    // 加载失败必须和「收件箱是空的」区分开，否则会让人以为邮件丢了。
    pane.replaceChildren(
      state.listError
        ? emptyState("邮件列表加载失败", state.listError, "alert", { label: "重试", onClick: handlers.onRetry })
        : state.search
        ? emptyState("没有匹配的邮件", "换个关键词，或清空搜索查看全部邮件", "search")
        : state.filter === "trash" ? emptyState("回收站是空的", "删除的邮件会保留在这里，可恢复或彻底删除", "trash")
        : state.filter === "unread" ? emptyState("没有未读邮件", "所有邮件都已读完", "unread")
        : emptyState("收件箱是空的", "新邮件到达后会显示在这里", "inbox"),
    );
    return;
  }

  const frag = document.createDocumentFragment();
  // 回收站里不提供行内快捷操作：那里的删除是「彻底删除」，不能一点就走。
  const quick = state.filter === "trash" ? undefined : { onMarkRead: handlers.onMarkRead, onDelete: handlers.onDelete };
  for (const item of items) {
    frag.append(buildRow(item, state.selectedId === item.id, handlers.onOpen, quick));
  }

  // 「加载更多」而不是无限滚动：行为可预测，也便于整页可见性判断。
  if (state.nextCursor !== null) {
    const more = create("button", {
      className: "btn ghost load-more",
      textContent: state.loadingMore ? "加载中…" : "加载更多",
    });
    more.disabled = state.loadingMore;
    more.type = "button";
    more.addEventListener("click", () => handlers.onLoadMore());
    frag.append(more);
  }

  pane.replaceChildren(frag);
  if (focusedId) {
    [...pane.querySelectorAll<HTMLButtonElement>(".mail-item")]
      .find(row => row.dataset["mailId"] === focusedId)?.focus({ preventScroll: true });
  }
}

interface QuickActions {
  onMarkRead(id: string): void;
  onDelete(id: string): void;
}

/** 单行邮件。 */
function buildRow(
  item: EmailSummary,
  selected: boolean,
  onOpen: (id: string) => void,
  quick?: QuickActions,
): HTMLElement {
  const row = create("button", {
    className: `mail-item${item.is_read ? "" : " unread"}${selected ? " selected" : ""}`,
    type: "button",
    ariaLabel: `${item.is_read ? "" : "未读，"}${item.sender || "未知发件人"}，${item.subject || "无主题"}${item.recipient ? `，收件地址：${item.recipient}` : ""}`,
  });
  if (selected) row.setAttribute("aria-current", "true");
  row.dataset["mailId"] = item.id;

  const name = senderLabel(item.sender);
  row.append(create("span", {
    className: `mail-avatar tone-${senderTone(item.sender)}`,
    textContent: senderInitial(item.sender),
    ariaHidden: "true",
  }));
  // 整行是 <button>，里面只能放短语内容，所以结构层全部用 span，
  // 由 CSS 决定各自的块级/弹性布局。
  const content = create("span", { className: "mail-content" });
  const head = create("span", { className: "row1" });
  head.append(
    create("span", { className: "unread-dot" }),
    create("span", {
      className: "from",
      textContent: name,
      title: item.sender,
    }),
    create("span", { className: "when", textContent: formatTime(item.created_at), title: new Date(item.created_at).toLocaleString("zh-CN", { hour12: false }) }),
  );
  content.append(head);

  const subjectLine = create("span", { className: "mail-subject-line" });
  subjectLine.append(create("span", { className: "subj", textContent: item.subject || "(无主题)", title: item.subject }));
  if (item.otp_code) {
    subjectLine.append(create("span", {
      className: "mail-otp",
      textContent: item.otp_code,
      title: `验证码：${item.otp_code}`,
    }));
    row.setAttribute("aria-label", `${row.getAttribute("aria-label")}，验证码：${item.otp_code}`);
  }
  content.append(subjectLine);

  // 压缩空白后截断；`textContent` 赋值保证不会把预览当 HTML 解析。
  content.append(create("span", {
    className: "snippet",
    textContent: item.preview.replace(/\s+/g, " ").trim().slice(0, 120) || "暂无正文预览",
  }));
  // 收件地址独占元信息行，避免被长摘要挤到只剩标签；域名也保留以区分多域邮箱。
  const footer = create("span", { className: "mail-footer" });
  if (item.recipient) {
    const to = create("span", { className: "mail-recipient", title: `收件地址：${item.recipient}` });
    to.append(
      create("span", { className: "recipient-label", textContent: "收件" }),
      create("span", { className: "recipient-address", textContent: item.recipient }),
    );
    footer.append(to);
  }
  if (item.attachment_count > 0) {
    const tag = create("span", { className: "attachment-tag", title: `${item.attachment_count} 个附件` });
    tag.append(icon("paperclip"), document.createTextNode(String(item.attachment_count)));
    footer.append(tag);
  }
  if (footer.childElementCount > 0) content.append(footer);
  row.append(content);
  row.addEventListener("click", () => onOpen(item.id));
  if (!quick) return row;

  // 快捷操作是行按钮的兄弟节点（button 不能嵌套），所以外面包一层。
  const wrap = create("div", { className: "mail-row" });
  const actions = create("div", { className: "mail-row-actions" });
  if (!item.is_read) {
    const read = create("button", { className: "row-action", type: "button", ariaLabel: "标为已读", title: "标为已读" });
    read.append(icon("checks"));
    read.addEventListener("click", () => quick.onMarkRead(item.id));
    actions.append(read);
  }
  const remove = create("button", { className: "row-action danger", type: "button", ariaLabel: "删除", title: "删除" });
  remove.append(icon("trash"));
  remove.addEventListener("click", () => quick.onDelete(item.id));
  actions.append(remove);
  wrap.append(row, actions);
  return wrap;
}
