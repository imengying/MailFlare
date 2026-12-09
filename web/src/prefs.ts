/** 主题偏好保存在当前浏览器，首屏主题由模板中的内联脚本应用。 */

/** 主题偏好：`system` 表示跟随系统。 */
export type ThemePreference = "system" | "light" | "dark";

const THEME_KEY = "mf_theme";

/** 隐私模式等场景下 localStorage 可能抛异常，偏好退化成默认值即可。 */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // 写不进去只影响下次打开时的记忆，不影响当前会话。
  }
}

export function themePreference(): ThemePreference {
  const value = read(THEME_KEY);
  return value === "light" || value === "dark" ? value : "system";
}

/**
 * 把主题写进 `<html data-theme>`。
 *
 * CSS 只认 `light` / `dark` 两个具体值，「跟随系统」在这里解析，
 * 所以样式表里不需要再写 `@media (prefers-color-scheme)`。
 */
export function applyTheme(preference: ThemePreference = themePreference()): void {
  const dark = preference === "dark"
    || (preference === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset["theme"] = dark ? "dark" : "light";
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = dark ? "#101218" : "#f3f5fa";
}

export function setThemePreference(preference: ThemePreference): void {
  write(THEME_KEY, preference === "system" ? null : preference);
  applyTheme(preference);
}

/** 跟随系统时，系统主题在运行中切换要同步到界面。 */
export function watchSystemTheme(): void {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (themePreference() === "system") applyTheme();
  });
}
