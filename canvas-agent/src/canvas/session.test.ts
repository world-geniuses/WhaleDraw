import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";

import { CanvasSession } from "./session.js";

test("读取当前激活网页的画布", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");

    session.activateClient("first");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-first");

    session.activateClient("second");
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-second");
});

test("显式工具目标隔离并发读写，不受其他会话激活影响", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => { first.close(); second.close(); });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");
    const [a, b] = await Promise.all([
        session.callToolForClient("first", "canvas_get_state", {}),
        session.callToolForClient("second", "canvas_get_state", {}),
    ]);
    assert.equal(field(a, "projectId"), "canvas-first");
    assert.equal(field(b, "projectId"), "canvas-second");
    const writeA = session.callToolForClient("first", "canvas_create_text_node", { text: "A" });
    const writeB = session.callToolForClient("second", "canvas_create_text_node", { text: "B" });
    const requestA = first.event("tool_call");
    const requestB = second.event("tool_call");
    assert.ok(requestA);
    assert.ok(requestB);
    assert.equal(session.resolveResult("second", { requestId: String(field(requestA, "requestId")), result: "wrong" }), false);
    session.resolveResult("second", { requestId: String(field(requestB, "requestId")), result: "B" });
    session.resolveResult("first", { requestId: String(field(requestA, "requestId")), result: "A" });
    assert.deepEqual(await Promise.all([writeA, writeB]), ["A", "B"]);
    assert.equal(field(await session.callTool("canvas_get_state", {}), "projectId"), "canvas-second");
});

test("指定连接断开或无效时拒绝调用，不回退到其他画布，重连后恢复", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => { first.close(); second.close(); });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");
    first.close();
    for (const id of ["first", "missing", ""]) {
        await assert.rejects(session.callToolForClient(id, "canvas_get_state", {}), /目标画布连接已断开/);
        await assert.rejects(session.callToolForClient(id, "canvas_create_text_node", { text: "blocked" }), /目标画布连接已断开/);
    }
    assert.equal(second.event("tool_call"), undefined);
    const reconnected = connect(session, "first");
    t.after(() => reconnected.close());
    session.updateState(snapshot("canvas-first"), "first");
    assert.equal(field(await session.callToolForClient("first", "canvas_get_state", {}), "projectId"), "canvas-first");
});

test("按精确 clientId 读取画布快照，不受当前焦点影响", (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");

    assert.equal(field(session.canvasStateForClient("first"), "projectId"), "canvas-first");
    assert.equal(field(session.canvasStateForClient("second"), "projectId"), "canvas-second");
    assert.equal(session.canvasStateForClient("missing"), null);
    first.close();
    assert.equal(session.canvasStateForClient("first"), null);
});

test("画布写操作只发送给当前激活网页", async (t) => {
    const session = new CanvasSession();
    const first = connect(session, "first");
    const second = connect(session, "second");
    t.after(() => {
        first.close();
        second.close();
    });
    session.updateState(snapshot("canvas-first"), "first");
    session.updateState(snapshot("canvas-second"), "second");
    session.activateClient("second");

    const result = session.callTool("canvas_create_text_node", { text: "只写入第二个画布" });
    const call = second.event("tool_call");
    assert.equal(first.event("tool_call"), undefined);
    assert.equal(field(call, "name"), "canvas_apply_ops");
    session.resolveResult("second", { requestId: String(field(call, "requestId")), result: { ok: true } });
    assert.deepEqual(await result, { ok: true });
});

test("health 返回 Canvas Agent 身份与连接计数", (t) => {
    const session = new CanvasSession();
    const client = connect(session, "first");
    t.after(() => client.close());
    const health = session.health();
    assert.equal(health.ok, true);
    assert.equal(health.app, "canvas-agent");
    assert.equal(health.pid, process.pid);
    assert.equal(health.dshChannel, true);
    assert.equal(health.clients, 1);
});

function connect(session: CanvasSession, clientId: string) {
    const events: Array<{ type: string; payload: unknown }> = [];
    const emitter = new EventEmitter();
    const res = Object.assign(emitter, {
        destroyed: false,
        writableEnded: false,
        writeHead() { return this; },
        write(chunk: string) {
            const match = /^event: ([^\n]+)\ndata: (.+)\n\n$/s.exec(chunk);
            if (match) events.push({ type: match[1], payload: JSON.parse(match[2]) });
            return true;
        },
    });
    session.openEvents(new URL(`http://127.0.0.1/events?clientId=${clientId}`), res as unknown as ServerResponse);
    return {
        events: (type: string) => events.filter((item) => item.type === type).map((item) => item.payload),
        event: (type: string) => events.findLast((item) => item.type === type)?.payload,
        close: () => emitter.emit("close"),
    };
}

function snapshot(projectId: string) {
    return { projectId, title: projectId, nodes: [], connections: [], selectedNodeIds: [], viewport: { x: 0, y: 0, k: 1 } };
}

function field(value: unknown, key: string) {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}
