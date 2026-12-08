/**
 * 最小 ZIP 打包：只存储、不压缩。
 *
 * 邮件附件（PDF、图片、Office 文档）大多已经压缩过，再 deflate 一遍收益很小，
 * 却要引入一个压缩库；这里手写 ZIP 的结构就够用。
 * 结构：每个文件的 local header + 数据 → central directory → EOCD。
 */

/** ZIP 使用的 CRC-32（多项式 0xEDB88320），查表实现。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  /** 文件名：不能带路径分隔符，用 `safeFileName` 处理过。 */
  name: string;
  /** 必须是基于 ArrayBuffer 的视图，才能直接作为 Blob 的内容。 */
  data: Uint8Array<ArrayBuffer>;
}

/**
 * 把文件名里的路径分隔符、控制字符和开头的点去掉。
 *
 * 附件名来自邮件，可以是 `../../.ssh/authorized_keys` 这种东西；
 * 解压工具会照着写路径，所以必须在打包前清洗。
 */
export function safeFileName(name: string, fallback = "附件"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.slice(0, 120) || fallback;
}

/** 同名文件加 ` (2)`、` (3)` 后缀，避免解压时互相覆盖。 */
function uniqueName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

export function buildZip(entries: ZipEntry[]): Blob {
  const encoder = new TextEncoder();
  const now = new Date();
  // MS-DOS 时间格式：秒只有 2 秒精度，年份从 1980 起算。
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  const parts: BlobPart[] = [];
  const central: BlobPart[] = [];
  const used = new Set<string>();
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(uniqueName(entry.name, used));
    const size = entry.data.length;
    const crc = crc32(entry.data);

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header
    local.setUint16(4, 20, true); // 解压所需版本 2.0
    local.setUint16(6, 0x0800, true); // 通用标志：文件名是 UTF-8
    local.setUint16(8, 0, true); // 压缩方法：存储
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true); // 扩展字段长度

    const directory = new DataView(new ArrayBuffer(46));
    directory.setUint32(0, 0x02014b50, true); // central directory header
    directory.setUint16(4, 20, true); // 生成版本
    directory.setUint16(6, 20, true); // 解压所需版本
    directory.setUint16(8, 0x0800, true);
    directory.setUint16(10, 0, true);
    directory.setUint16(12, dosTime, true);
    directory.setUint16(14, dosDate, true);
    directory.setUint32(16, crc, true);
    directory.setUint32(20, size, true);
    directory.setUint32(24, size, true);
    directory.setUint16(28, name.length, true);
    directory.setUint16(30, 0, true); // 扩展字段
    directory.setUint16(32, 0, true); // 注释
    directory.setUint16(34, 0, true); // 所在磁盘
    directory.setUint16(36, 0, true); // 内部属性
    directory.setUint32(38, 0, true); // 外部属性
    directory.setUint32(42, offset, true); // local header 的偏移

    parts.push(local.buffer, name, entry.data);
    central.push(directory.buffer, name);
    offset += 30 + name.length + size;
  }

  let centralSize = 0;
  for (const part of central) centralSize += (part as ArrayBuffer | Uint8Array).byteLength;

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); // end of central directory
  end.setUint16(4, 0, true);
  end.setUint16(6, 0, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  end.setUint16(20, 0, true);

  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}
