import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

const inputs = [
  ...new Bun.Glob("{src,web}/**/*").scanSync({ dot: true }),
  "scripts/build.sh", "scripts/build.ts", "scripts/build-cache.ts", "scripts/generate-icons.ts",
  "Cargo.toml", "Cargo.lock", ".cargo/config.toml", "rust-toolchain.toml",
  "package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "wrangler.toml",
];
const outputs = () => [
  "build/index.js", "build/index_bg.js", "build/index_bg.wasm",
  ...new Bun.Glob("build/snippets/**/*").scanSync(),
  "public/index.html", "public/manifest.webmanifest", "public/favicon.svg",
  "public/icon-192.png", "public/icon-512.png", "public/apple-touch-icon.png",
];
const stamp = ".cache/build-fingerprint";

async function fingerprint(paths: string[]): Promise<string> {
  const hash = createHash("sha256");
  for (const path of paths.sort()) {
    const contents = await readFile(path);
    hash.update(JSON.stringify([path, contents.length]));
    hash.update(contents);
  }
  return hash.digest("hex");
}

const mode = process.argv[2];
const input = await fingerprint(inputs);
if (mode === "inputs") {
  console.log(input);
} else if (mode === "record") {
  // 构建期间发生的源码修改需要触发下一次构建。
  if (input === process.argv[3]) {
    const output = await fingerprint(outputs());
    await mkdir(".cache", { recursive: true });
    const temporary = `${stamp}.${process.pid}`;
    await writeFile(temporary, `${input}\n${output}\n`);
    await rename(temporary, stamp);
  }
} else if (mode === "check") {
  try {
    const recorded = await readFile(stamp, "utf8");
    const output = await fingerprint(outputs());
    if (recorded !== `${input}\n${output}\n`) process.exitCode = 1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    process.exitCode = 1;
  }
}
