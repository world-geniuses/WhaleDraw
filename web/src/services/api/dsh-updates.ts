const appPath = "/plugins/dsh-infinite-canvas/app";

export type PluginUpdateInfo = {
    version: string;
    available: boolean;
    reason: string;
    token: string;
    installing: boolean;
    installed: boolean;
};

export type PluginUpdateProgress = {
    stage: "saving" | "checking" | "downloading" | "verifying" | "waiting" | "backing-up" | "preparing" | "installing" | "checking-files" | "rolling-back" | "completed" | "cancelled" | "failed";
    completedSteps?: number;
    totalSteps?: number;
    receivedBytes?: number;
    totalBytes?: number;
    disconnected?: boolean;
};

async function request<T>(action: string, version: string, options?: RequestInit): Promise<T> {
    const response = await fetch(`${appPath}/plugin-update-${action}?${new URLSearchParams({ version })}`, { cache: "no-store", ...options });
    if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("请先安装支持立即更新的 DSH 插件版本。");
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "插件更新失败，请重试。");
    return result;
}

export function fetchPluginUpdateInfo(version: string, signal: AbortSignal) {
    return request<PluginUpdateInfo>("info", version, { signal });
}

export function subscribePluginUpdateProgress(
    version: string,
    onProgress: (progress: PluginUpdateProgress) => void,
    initialStage: PluginUpdateProgress["stage"] = "checking",
    onOpen?: () => void,
) {
    const events = new EventSource(`${appPath}/plugin-update-progress?${new URLSearchParams({ version })}`);
    if (onOpen) events.onopen = onOpen;
    let latest: PluginUpdateProgress = { stage: initialStage };
    events.onmessage = (event) => {
        try {
            latest = JSON.parse(event.data);
            onProgress(latest);
        } catch {
            // 忽略单条损坏事件，不中断后续进度接收。
        }
    };
    events.onerror = () => {
        // 主动安装由 POST 返回最终结果。后台观察保留 EventSource 的原生重连。
        if (!onOpen) events.close();
        onProgress({ ...latest, disconnected: true });
    };
    return () => events.close();
}

export function watchPluginUpdate(
    version: string,
    onProgress: (progress: PluginUpdateProgress | null) => void,
    onInfo: (info: PluginUpdateInfo) => void,
    onError: (error: Error) => void,
) {
    let pending: AbortController | undefined;
    let stopped = false;
    const stop = () => {
        stopped = true;
        pending?.abort();
        unsubscribe();
    };
    const reconcile = async (terminal?: PluginUpdateProgress) => {
        if (stopped) return;
        pending?.abort();
        const controller = new AbortController();
        pending = controller;
        try {
            const info = await fetchPluginUpdateInfo(version, controller.signal);
            if (controller.signal.aborted || info.installing) return;
            stop();
            onProgress(info.installed ? { stage: "completed" } : terminal ?? null);
            onInfo(info);
        } catch (error) {
            if (controller.signal.aborted) return;
            if (terminal) stop();
            onError(error as Error);
        }
    };
    const unsubscribe = subscribePluginUpdateProgress(version, (progress) => {
        if (stopped) return;
        onProgress(progress);
        if (["completed", "cancelled", "failed"].includes(progress.stage)) void reconcile(progress);
        else if (progress.disconnected) void reconcile();
    }, "checking", () => void reconcile());
    return stop;
}

export async function installPluginUpdate(info: PluginUpdateInfo, onProgress: (progress: PluginUpdateProgress) => void) {
    const unsubscribe = subscribePluginUpdateProgress(info.version, onProgress);
    try {
        return await request<{ installed: true; version: string; restartRequired: boolean } | { cancelled: true; message: string }>("install", info.version, {
            method: "POST", headers: { "X-DSH-Update-Token": info.token },
        });
    } finally { unsubscribe(); }
}

export function cancelPluginUpdate(info: PluginUpdateInfo) {
    return request<{ cancelRequested: true }>("cancel", info.version, {
        method: "POST", headers: { "X-DSH-Update-Token": info.token },
    });
}
