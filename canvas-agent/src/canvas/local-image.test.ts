import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { hydrateLocalImages, sanitizeToolResult } from "./local-image.js";

/** 写一张最小的 PNG，用于断言 dataURL 前缀。 */
function writeTempImage() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-local-image-"));
    const file = path.join(dir, "ref.png");
    // 1x1 透明 PNG
    fs.writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64"));
    return { dir, file };
}

test("metadata.localPath 会被读成 dataURL 并清掉一次性字段", () => {
    const { dir, file } = writeTempImage();
    try {
        const input: Record<string, unknown> = {
            ops: [{ type: "add_node", nodeType: "image", metadata: { localPath: file } }],
        };
        hydrateLocalImages(input);
        const metadata = ((input.ops as Array<Record<string, any>>)[0] ?? {}).metadata as Record<string, unknown>;
        assert.equal(metadata.status, "success");
        assert.equal(metadata.localPath, undefined);
        assert.ok(String(metadata.content).startsWith("data:image/png;base64,"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("metadata.content 为 file:// 时同样会被替换成 dataURL", () => {
    const { dir, file } = writeTempImage();
    try {
        const input: Record<string, unknown> = { metadata: { content: `file://${file.replace(/\\/g, "/")}` } };
        hydrateLocalImages(input);
        const metadata = input.metadata as Record<string, unknown>;
        assert.ok(String(metadata.content).startsWith("data:image/png;base64,"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("参考图不存在时抛出可读错误", () => {
    const input: Record<string, unknown> = { metadata: { localPath: path.join(os.tmpdir(), "not-exists-0000.png") } };
    assert.throws(() => hydrateLocalImages(input), /参考图不存在或无法读取/);
});

test("普通 dataURL 与网络图片原样保留", () => {
    const input: Record<string, unknown> = {
        ops: [
            { type: "add_node", nodeType: "image", metadata: { content: "data:image/png;base64,AAA" } },
            { type: "add_node", nodeType: "image", metadata: { content: "https://example.com/a.png" } },
        ],
    };
    hydrateLocalImages(input);
    const ops = input.ops as Array<Record<string, any>>;
    assert.equal(ops[0]!.metadata.content, "data:image/png;base64,AAA");
    assert.equal(ops[1]!.metadata.content, "https://example.com/a.png");
});

test("结果里的超长字符串会被截断，避免回传 base64", () => {
    const long = "data:image/png;base64,".padEnd(9000, "A");
    const sanitized = sanitizeToolResult({ nodes: [{ metadata: { content: long } }], ok: true }) as Record<string, any>;
    const content = String(sanitized.nodes[0].metadata.content);
    assert.ok(content.length < 260);
    assert.ok(content.endsWith("字符]"));
    assert.equal(sanitized.ok, true);
});
