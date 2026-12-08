import type { EmailList } from "./api-types.ts";
import type { ApiClient } from "./api-client.ts";
import type { Filter } from "./state.ts";

/** 所有列表请求共享序号；较旧的响应永远不能覆盖较新的筛选。 */
export class ListLoader {
  private generation = 0;
  private controller: AbortController | undefined;

  invalidate(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = undefined;
  }
  async load(api: ApiClient, filter: Filter, search: string, count?: number, cursor?: string): Promise<EmailList | null> {
    this.invalidate();
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    const items: EmailList["items"][number][] = [];
    let next = cursor;
    let unread: number | undefined;
    for (;;) {
      const params = new URLSearchParams({ filter, q: search });
      if (count !== undefined) params.set("limit", String(Math.min(100, Math.max(1, count - items.length))));
      if (next) {
        params.set("cursor", next);
        params.set("include_unread", "0");
      }
      let data: EmailList;
      try { data = await api.request<EmailList>(`/api/emails?${params}`, { signal: controller.signal }); }
      catch (error) { if (generation !== this.generation) return null; throw error; }
      if (generation !== this.generation) return null;
      unread ??= data.unread;
      items.push(...data.items);
      if (count === undefined || !data.next_cursor || items.length >= count || data.items.length === 0 || data.next_cursor === next) {
        return { items, next_cursor: data.next_cursor, ...(unread === undefined ? {} : { unread }) };
      }
      next = data.next_cursor;
    }
  }
}
