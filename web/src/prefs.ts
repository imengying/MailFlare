/**
 * 界面偏好：主题与列表密度。
 *
 * 这两项只影响当前设备上的显示，和站点设置（存在 D1、跨设备同步）不是一回事，
 * 所以放 localStorage，不进 `/api/settings`。
 *
 * `<head>` 里有一小段内联脚本在首屏之前把同样的值写进 `<html>` 的
 * `data-theme` / `data-density`，避免刷新时闪一下默认主题；这里负责之后的切换。
 */

/** 主题偏好：`system` 表示跟随系统。 */
export type ThemePreference = "system" | "light" | "dark";
/** 列表密度：`compact` 会隐藏摘要行。 */
export type Density = "comfortable" | "compact";

const THEME_KEY = "mf_theme";
const DENSITY_KEY = "mf_density";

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

export function densityPreference(): Density {
  return read(DENSITY_KEY) === "compact" ? "compact" : "comfortable";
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

export function applyDensity(density: Density = densityPreference()): void {
  document.documentElement.dataset["density"] = density;
}

export function setDensity(density: Density): void {
  write(DENSITY_KEY, density);
  applyDensity(density);
}

/** 跟随系统时，系统主题在运行中切换要同步到界面。 */
export function watchSystemTheme(): void {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (themePreference() === "system") applyTheme();
  });
}
