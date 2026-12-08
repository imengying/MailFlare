/**
 * 生成 PWA 需要的静态图标与 manifest。
 *
 * 图标是纯色底 + 信封线条，和侧栏 Logo 同一套配色；
 * 用 `sharp` 把 SVG 栅格化成各尺寸 PNG，再写出 `manifest.webmanifest`。
 *
 * 用法：`bun run icons`
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";

const ROOT = resolve(import.meta.dir, "..");
const OUT = resolve(ROOT, "public");

/** 信封图标的线条，和 `web/src/icons.ts` 里的 mail 图标一致。 */
const MAIL_PATHS = [
  "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
  "m3 7 9 6 9-6",
];

/** 圆角底板上的信封；`padding` 是线条区域占画布的比例。 */
function iconSvg({ size, padding, radius }: { size: number; padding: number; radius: number }): string {
  const inner = size * (1 - padding * 2);
  const scale = inner / 24;
  const offset = size * padding;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0" stop-color="#536de8"/><stop offset="1" stop-color="#7458d7"/>`,
    `</linearGradient></defs>`,
    `<rect width="${size}" height="${size}" rx="${radius}" fill="url(#g)"/>`,
    `<g transform="translate(${offset} ${offset}) scale(${scale})" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">`,
    ...MAIL_PATHS.map((d) => `<path d="${d}"/>`),
    `</g></svg>`,
  ].join("");
}

await mkdir(OUT, { recursive: true });

const targets = [
  { file: "favicon.svg", svg: iconSvg({ size: 64, padding: 0.2, radius: 14 }) },
  { file: "icon-192.png", svg: iconSvg({ size: 192, padding: 0.2, radius: 42 }) },
  { file: "icon-512.png", svg: iconSvg({ size: 512, padding: 0.2, radius: 112 }) },
  // 主屏图标由系统自己裁圆角，所以底板铺满、不留透明边。
  { file: "apple-touch-icon.png", svg: iconSvg({ size: 180, padding: 0.24, radius: 0 }) },
];

for (const target of targets) {
  const path = resolve(OUT, target.file);
  if (target.file.endsWith(".svg")) {
    await writeFile(path, target.svg, "utf8");
  } else {
    await sharp(Buffer.from(target.svg)).png().toFile(path);
  }
  console.log(`✔ public/${target.file}`);
}

const manifest = {
  name: "MailFlare",
  short_name: "MailFlare",
  description: "极简的个人邮件系统",
  start_url: "/",
  scope: "/",
  display: "standalone",
  // 邮件是私人内容，图标不参与桌面快捷方式之外的系统级索引。
  orientation: "any",
  background_color: "#f3f5fa",
  theme_color: "#5268df",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
};
await writeFile(resolve(OUT, "manifest.webmanifest"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log("✔ public/manifest.webmanifest");
