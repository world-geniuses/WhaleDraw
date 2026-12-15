import assert from "node:assert/strict";
import test from "node:test";
import { installPluginUpdate, watchPluginUpdate } from "../src/services/api/dsh-updates.ts";

const info = { version: "1.0.1", token: "local-test" };
const installed = { installed: true, version: info.version, restartRequired: true };

function mockEvents(t) {
    const original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
    class Events {
        static current;
        constructor(url) { this.url = url; this.closed = false; Events.current = this; }
        close() { this.closed = true; }
    }
    Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Events });
    t.after(() => { if (original) Object.defineProperty(globalThis, "EventSource", original); else delete globalThis.EventSource; });
    return Events;
}

test("安装请求转发进度并在完成后关闭事件流", async (t) => {
    const Events = mockEvents(t);
    let finish;
    t.mock.method(globalThis, "fetch", () => new Promise((resolve) => { finish = resolve; }));
    const progress = [];
    const pending = installPluginUpdate(info, (event) => progress.push(event));
    const event = { stage: "downloading", completedSteps: 1, totalSteps: 7, receivedBytes: 75, totalBytes: 100 };
    Events.current.onmessage({ data: JSON.stringify(event) });
    assert.deepEqual(progress, [event]);
    assert.equal(Events.current.closed, false);
    finish(Response.json(installed));
    assert.deepEqual(await pending, installed);
    assert.equal(Events.current.closed, true);
});

test("进度连接断开提示中断，不取消正在执行的安装或自动重连", async (t) => {
    const Events = mockEvents(t);
    let finish, completed = false;
    t.mock.method(globalThis, "fetch", () => new Promise((resolve) => { finish = resolve; }));
    const progress = [];
    const pending = installPluginUpdate(info, (event) => progress.push(event)).then((result) => { completed = true; return result; });
    const event = { stage: "installing", completedSteps: 5, totalSteps: 7 };
    Events.current.onmessage({ data: JSON.stringify(event) });
    Events.current.onerror();
    assert.equal(Events.current.closed, true);
    assert.deepEqual(progress.at(-1), { ...event, disconnected: true });
    assert.equal(completed, false);
    finish(Response.json(installed));
    assert.deepEqual(await pending, installed);
});

test("安装失败也关闭进度订阅并保留错误信息", async (t) => {
    const Events = mockEvents(t);
    t.mock.method(globalThis, "fetch", async () => Response.json({ error: "模拟安装失败" }, { status: 502 }));
    await assert.rejects(installPluginUpdate(info, () => {}), /模拟安装失败/);
    assert.equal(Events.current.closed, true);
});

for (const trigger of ["onopen", "onerror"]) test(`后台更新在 ${trigger} 时已完成，未收到终态也能结束订阅`, async (t) => {
    const Events = mockEvents(t);
    const current = { ...info, installing: false, installed: true };
    t.mock.method(globalThis, "fetch", async () => Response.json(current));
    const progress = [];
    const results = [];
    const stop = watchPluginUpdate(info.version, (event) => progress.push(event), (value) => results.push(value), assert.fail);
    t.after(stop);
    Events.current[trigger]();
    await new Promise(setImmediate);
    assert.deepEqual(results, [current]);
    assert.equal(progress.at(-1).stage, "completed");
    assert.ok(Events.current.closed);
});

test("后台断线时仍在安装，重连后清除已取消的进度，迟到响应不覆盖新状态", async (t) => {
    const Events = mockEvents(t);
    const first = Promise.withResolvers();
    const responses = [first.promise, Response.json({ installing: true }), Response.json({ installing: false, installed: false })];
    t.mock.method(globalThis, "fetch", () => responses.shift());
    const results = [], progress = [];
    const stop = watchPluginUpdate(info.version, (event) => progress.push(event), (value) => results.push(value), assert.fail);
    t.after(stop);
    Events.current.onopen();
    Events.current.onerror();
    await new Promise(setImmediate);
    assert.equal(Events.current.closed, false);
    assert.equal(results.length, 0);
    Events.current.onopen();
    await new Promise(setImmediate);
    first.resolve(Response.json({ installing: false, installed: true }));
    await new Promise(setImmediate);
    assert.deepEqual(results, [{ installing: false, installed: false }]);
    assert.equal(progress.at(-1), null);
    assert.ok(Events.current.closed);
});

test("关闭弹窗后忽略未完成的终态查询", async (t) => {
    const Events = mockEvents(t);
    const pending = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", () => pending.promise);
    const results = [];
    const stop = watchPluginUpdate(info.version, () => {}, (value) => results.push(value), assert.fail);
    Events.current.onmessage({ data: JSON.stringify({ stage: "failed" }) });
    stop();
    pending.resolve(Response.json({ installing: false, installed: false }));
    await new Promise(setImmediate);
    assert.deepEqual(results, []);
    assert.ok(Events.current.closed);
});

test("后台安装失败后同步最新信息，保留失败进度并关闭订阅", async (t) => {
    const Events = mockEvents(t);
    const current = { ...info, installing: false, installed: false, available: true };
    t.mock.method(globalThis, "fetch", async () => Response.json(current));
    const results = [], progress = [];
    const stop = watchPluginUpdate(info.version, (event) => progress.push(event), (value) => results.push(value), assert.fail);
    t.after(stop);
    Events.current.onmessage({ data: JSON.stringify({ stage: "failed" }) });
    await new Promise(setImmediate);
    assert.deepEqual(results, [current]);
    assert.equal(progress.at(-1).stage, "failed");
    assert.ok(Events.current.closed);
});
