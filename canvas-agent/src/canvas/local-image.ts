import fs from "node:fs";
import path from "node:path";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
};

/** 单张参考图上限，避免把超大 base64 推给网页。 */
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;

/** 回传给 Agent 的单个字符串上限，超出部分截断。 */
const MAX_RESULT_STRING = 4000;

/**
 * 把工具入参中的本机图片引用解析成 dataURL。
 *
 * 支持两种写法：`metadata.localPath` 或 `metadata.content = "file:///..."`。
 * 网页端只接受 data/blob 形式的图片，Agent 又无法直接内联大文件，
 * 因此由 Agent 侧读取本机文件后补齐 `metadata.content`。
 */
export function hydrateLocalImages(input: unknown): void {
    if (!input || typeof input !== "object") return;
    if (Array.isArray(input)) {
        for (const item of input) hydrateLocalImages(item);
        return;
    }
    const value = input as Record<string, unknown>;
    const metadata = value.metadata;
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
        const meta = metadata as Record<string, unknown>;
        const localPath = resolveLocalPath(meta);
        if (localPath) applyLocalImage(meta, localPath);
    }
    for (const [key, item] of Object.entries(value)) {
        if (key !== "metadata") hydrateLocalImages(item);
    }
}

/** 裁掉结果中的超长字符串（例如 dataURL），避免把 base64 回传给 Agent。 */
export function sanitizeToolResult(value: unknown): unknown {
    if (typeof value === "string") return value.length > MAX_RESULT_STRING ? `${value.slice(0, 200)}...[已省略 ${value.length} 字符]` : value;
    if (Array.isArray(value)) return value.map(sanitizeToolResult);
    if (value && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) out[key] = sanitizeToolResult(item);
        return out;
    }
    return value;
}

/** 读取 metadata 中声明的本机图片路径。 */
function resolveLocalPath(metadata: Record<string, unknown>) {
    const declared = typeof metadata.localPath === "string" ? metadata.localPath.trim() : "";
    if (declared) return declared;
    const content = typeof metadata.content === "string" ? metadata.content.trim() : "";
    if (!content.toLowerCase().startsWith("file://")) return "";
    return decodePath(content.slice("file://".length));
}

/** 读取本机图片并写入 dataURL，同时清掉一次性字段。 */
function applyLocalImage(metadata: Record<string, unknown>, localPath: string) {
    const mime = IMAGE_MIME_BY_EXT[path.extname(localPath).toLowerCase()] ?? "image/png";
    let stat: fs.Stats;
    try {
        stat = fs.statSync(localPath);
    } catch {
        throw new Error(`参考图不存在或无法读取：${localPath}`);
    }
    if (stat.size > MAX_IMAGE_BYTES) throw new Error(`参考图超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB，请先压缩：${localPath}`);
    metadata.content = `data:${mime};base64,${fs.readFileSync(localPath).toString("base64")}`;
    if (metadata.status === undefined) metadata.status = "success";
    delete metadata.localPath;
}

/** 兼容 file:///D:/a%20b.png 这类转义路径。 */
function decodePath(value: string) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}
