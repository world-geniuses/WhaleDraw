import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import localforage from "localforage";

test("冷启动等待来源配置，禁用自动刷新时首屏只读取已启用的自定义源", async (t) => {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
    });
    t.after(() => server.close());
    const previous = globalThis.localStorage;
    globalThis.localStorage = { getItem: () => null };
    t.after(() => { globalThis.localStorage = previous; });
    const { localForageStorage } = await server.ssrLoadModule("/src/lib/localforage-storage.ts");
    const disk = Promise.withResolvers();
    localForageStorage.getItem = () => disk.promise;
    const cache = new Map();
    t.mock.method(localforage, "createInstance", () => ({ getItem: (key) => cache.get(key), setItem: (key, value) => cache.set(key, value) }));
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url) => {
        requests.push(url);
        return Response.json([{ title: "测试", prompt: "测试内容" }]);
    });
    const { DEFAULT_PROMPT_SOURCES } = await server.ssrLoadModule("/src/services/api/prompt-source-presets.ts");
    const { usePromptSourceStore } = await server.ssrLoadModule("/src/stores/use-prompt-source-store.ts");
    const { fetchPrompts } = await server.ssrLoadModule("/src/services/api/prompts.ts");
    const pending = fetchPrompts();
    await new Promise(setImmediate);
    assert.equal(usePromptSourceStore.getState().schedule.intervalMinutes, 0);
    assert.deepEqual(requests, []);
    const custom = { id: "custom", name: "自定义", url: "https://example.test/source.json", enabled: true };
    const sources = [...DEFAULT_PROMPT_SOURCES.map((source) => ({ ...source, enabled: false })), custom];
    disk.resolve(JSON.stringify({ version: 0, state: { sources, schedule: { intervalMinutes: 0 } } }));
    const result = await pending;
    assert.equal(usePromptSourceStore.getState().schedule.intervalMinutes, 0);
    assert.deepEqual(result.categories, ["自定义"]);
    assert.equal(result.items[0].sourceId, "custom");
    assert.deepEqual(requests, [custom.url]);
    localForageStorage.getItem = async () => { throw new Error("IndexedDB unavailable"); };
    await usePromptSourceStore.persist.rehydrate();
    await assert.rejects(fetchPrompts());
    assert.deepEqual(requests, [custom.url]);
    localForageStorage.getItem = async () => null;
    await usePromptSourceStore.persist.rehydrate();
    assert.equal(usePromptSourceStore.getState().schedule.intervalMinutes, 30);
    assert.deepEqual(usePromptSourceStore.getState().sources, DEFAULT_PROMPT_SOURCES);
});

test("冷启动导出配置等待已保存的来源和刷新周期，读取失败时不下载", async (t) => {
    const server = await createServer({
        root: fileURLToPath(new URL("../", import.meta.url)),
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
        ssr: { noExternal: ["file-saver"] },
        plugins: [{
            name: "capture-config-download",
            enforce: "pre",
            resolveId(id) { if (id === "file-saver") return "\0config-download"; },
            load(id) { if (id === "\0config-download") return "export const downloads = []; export const saveAs = blob => downloads.push(blob);"; },
        }],
    });
    t.after(() => server.close());
    const previous = globalThis.localStorage;
    globalThis.localStorage = { getItem: () => null };
    t.after(() => { globalThis.localStorage = previous; });
    const disk = Promise.withResolvers();
    const { localForageStorage } = await server.ssrLoadModule("/src/lib/localforage-storage.ts");
    localForageStorage.getItem = () => disk.promise;
    const { exportAppConfig } = await server.ssrLoadModule("/src/services/config-file.ts");
    const { downloads } = await server.ssrLoadModule("file-saver");
    const pending = exportAppConfig();
    await new Promise(setImmediate);
    assert.equal(downloads.length, 0);
    const custom = { id: "custom", name: "自定义", url: "https://example.test/custom.json", enabled: true };
    disk.resolve(JSON.stringify({ version: 0, state: { sources: [custom], schedule: { intervalMinutes: 60 } } }));
    await pending;
    assert.equal(downloads.length, 1);
    const { promptSources } = JSON.parse(await downloads[0].text());
    assert.equal(promptSources.sources.find((source) => source.id === custom.id).url, custom.url);
    assert.equal(promptSources.schedule.intervalMinutes, 60);
    const { usePromptSourceStore } = await server.ssrLoadModule("/src/stores/use-prompt-source-store.ts");
    localForageStorage.getItem = async () => { throw new Error("IndexedDB unavailable"); };
    await usePromptSourceStore.persist.rehydrate();
    await assert.rejects(exportAppConfig(), /导出/);
    assert.equal(downloads.length, 1);
});
