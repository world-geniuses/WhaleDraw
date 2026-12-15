import { createHash } from "node:crypto";
import fs, { createReadStream } from "node:fs";
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { c as pack, t as list, x as extract } from "tar";

const packageName = "dsh-infinite-canvas";
export const KEEP_SUCCESSFUL_BACKUPS = 2;
const failedGuardByProfile = new Map();
const backupOptions = {
    gzip: true, follow: false, strict: true, sync: true,
    // Windows 文件编号超出 Number 精度时会被误判为硬链接，备份改为逐文件保存。
    filter(_path, stat) { if (process.platform === "win32") stat.nlink = 1; return true; },
};

async function streamHash(stream) {
    const hash = createHash("sha256");
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest("hex");
}

const serialize = (files) => JSON.stringify(Object.keys(files).sort().map((key) => [key, files[key]]));
const linkName = (name) => process.platform === "win32" ? name.replaceAll("\\", "/") : name;

async function inventory(directory, skipDependencies = false) {
    const files = Object.create(null);
    const walk = async (dir, prefix = "") => {
        for (const name of (await readdir(dir)).sort()) {
            if (!prefix && skipDependencies && name === "node_modules") continue;
            const key = prefix + name;
            const path = join(dir, name);
            const stat = await lstat(path);
            if (stat.isSymbolicLink()) files[key] = ["link", linkName(await readlink(path))];
            else if (stat.isDirectory()) { files[key] = ["directory"]; await walk(path, key + "/"); }
            else if (stat.isFile()) files[key] = ["file", await streamHash(createReadStream(path))];
            else throw new Error(`无法备份特殊文件：${key}`);
        }
    };
    await walk(directory);
    return serialize(files);
}

async function archiveInventory(file) {
    const files = Object.create(null);
    const links = new Map();
    const checks = [];
    await list({ file, strict: true, noResume: true, onReadEntry(entry) {
        const key = posix.normalize(entry.path).replace(/\/$/, "");
        if (key === ".") { entry.resume(); return; }
        if (entry.type === "File") {
            const check = streamHash(entry).then((hash) => { files[key] = ["file", hash]; });
            checks.push(check);
            void check.catch(() => {});
        } else {
            if (entry.type === "Directory") files[key] = ["directory"];
            else if (entry.type === "SymbolicLink") files[key] = ["link", linkName(entry.linkpath)];
            else if (entry.type === "Link") links.set(key, posix.normalize(entry.linkpath));
            entry.resume();
        }
    } });
    await Promise.all(checks);
    while (links.size) {
        const count = links.size;
        for (const [key, target] of links) if (files[target]?.[0] === "file") { files[key] = files[target]; links.delete(key); }
        if (links.size === count) throw new Error("源码备份包含无法复查的硬链接，已停止更新。");
    }
    return serialize(files);
}

async function exists(path) {
    try { return await lstat(path); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function inside(root, path) {
    const part = relative(root, path);
    return part && !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

async function resolvePath(file) {
    try { return await realpath(file); }
    catch (error) {
        if (error.code !== "ENOENT") throw error;
        return join(await realpath(dirname(file)), basename(file));
    }
}

async function assertNoInterruptedUpdate(downloads) {
    for (const entry of await readdir(downloads, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = join(downloads, entry.name);
        const file = join(directory, "recovery.json");
        if (!await exists(file)) continue;
        let status;
        try {
            const record = JSON.parse(await readFile(file, "utf8"));
            if (record.formatVersion !== 1) throw new Error("未知恢复记录格式");
            status = record.status;
        }
        catch { throw new Error(`更新恢复记录损坏，已停止更新。请检查备份：${directory}`); }
        if (status === "applied-unrecorded") {
            throw new Error(`上次更新已生效但成功记录写入失败，已停止更新。请退出 DSH 并人工核对安装与备份：${directory}`);
        }
        if (!["prepared", "installing", "installed", "rolled-back", "rollback-incomplete"].includes(status)
            || ["installing", "rollback-incomplete"].includes(status)
            || (status === "prepared" && await exists(join(directory, "previous-node_modules")))) {
            throw new Error(`上次更新未完整结束，已停止更新。请先退出 DSH 并从备份恢复：${directory}`);
        }
    }
}

async function readPackage(file, version, directory) {
    const expected = join(directory, "expected");
    await mkdir(expected);
    let invalid = false;
    await extract({ file, cwd: expected, strict: true, filter(path, entry) {
        const parts = path.replace(/\/$/, "").split("/");
        const valid = parts[0] === "package" && parts.every((part) => part && part !== "." && part !== ".." && !/[\\:]/.test(part))
            && ["File", "Directory"].includes(entry.type);
        if (!valid) invalid = true;
        return valid;
    } });
    if (invalid) throw new Error("安装包包含非法路径或链接，尚未执行安装。");
    const root = join(expected, "package");
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const build = JSON.parse(await readFile(join(root, "dist/app/version.json"), "utf8"));
    if (manifest.name !== packageName || manifest.version !== version || typeof build.version !== "string" || build.version.replace(/^v/, "") !== version) {
        throw new Error("安装包名称、包版本与前端版本不一致，尚未执行安装。");
    }
    if (!(await exists(join(root, "dist/app/index.html")))?.isFile()) throw new Error("安装包缺少前端入口，尚未执行安装。");
    return inventory(root);
}

async function pruneSuccessfulBackups(downloads, currentDirectory, profile) {
    const manifest = await readFile(join(profile, "package.json"), "utf8");
    const references = [manifest];
    const installed = [];
    const retired = [];
    for (const entry of await readdir(downloads, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(downloads, entry.name);
        if (!inside(downloads, dir) || (await lstat(dir)).isSymbolicLink()) continue;
        const journal = join(dir, "recovery.json");
        const journalStat = await exists(journal);
        const marker = join(dir, "retired.json");
        if (!journalStat) {
            if ((await exists(marker))?.isFile()) {
                const record = JSON.parse(await readFile(marker, "utf8"));
                if (record.formatVersion === 1 && record.status === "installed" && record.profile === profile) retired.push(dir);
            }
            continue;
        }
        if (!journalStat.isFile()) return;
        const record = JSON.parse(await readFile(journal, "utf8"));
        if (record.formatVersion !== 1 || record.profile !== profile || !Array.isArray(record.files)) return;
        if (record.status !== "installed") {
            references.push(...record.files.map(([, text]) => text));
            continue;
        }
        installed.push({ dir, journal, marker, files: record.files, mtimeMs: journalStat.mtimeMs });
    }
    installed.sort((a, b) => Number(b.dir === currentDirectory) - Number(a.dir === currentDirectory) || b.mtimeMs - a.mtimeMs);
    // 先选出完整快照，再计算它们引用的本地包，避免沿历史依赖链无限保留备份。
    for (const [index, item] of installed.entries()) {
        if (index < KEEP_SUCCESSFUL_BACKUPS || manifest.includes(basename(item.dir))) {
            references.push(...item.files.map(([, text]) => text));
        } else {
            await rename(item.journal, item.marker);
            retired.push(item.dir);
        }
    }
    for (const dir of retired) {
        if (references.some((text) => text?.includes(basename(dir)))) {
            for (const name of ["previous-node_modules", "dependencies-backup.tgz", "source-backup.tgz", "expected"]) {
                await rm(join(dir, name), { recursive: true, force: true });
            }
        } else {
            await rm(dir, { recursive: true, force: true });
        }
    }
}

// 使用原生 change 的写锁包住备份、pnpm、文件复查和回滚，不另外启动安装器。
export async function installVerifiedBundle(manager, file, version, directory, signal, onProgress = () => {}) {
    signal?.throwIfAborted();
    if (!["change", "installBundle", "readRestoredFiles", "restoreFiles"].every((key) => typeof manager[key] === "function")) {
        throw new Error("当前 DSH 不支持安全更新事务，尚未执行安装。请升级 DSH 后重试。");
    }
    const profile = await realpath(manager.profile.dir);
    if (failedGuardByProfile.has(profile)) {
        throw new Error(failedGuardByProfile.get(profile));
    }
    directory = await realpath(directory);
    const downloads = join(profile, ".plugin-manager", "downloads");
    if (!inside(downloads, directory)) throw new Error("更新工作目录无效，尚未执行安装。");
    const expected = await readPackage(file, version, directory);
    signal?.throwIfAborted();
    const modules = join(profile, "node_modules");
    const target = join(modules, packageName);
    const previous = join(directory, "previous-node_modules");
    // 从 link: 升级时显式指定包名，避免 pnpm 继续解析旧源码链接。
    const spec = `${packageName}@file:${file}`;
    const change = manager.change;
    let intercepted = false;
    let restored = false;
    const restoreChange = () => {
        if (restored) return;
        restored = true;
        manager.change = change;
    };
    onProgress("waiting");
    manager.change = function (operation, request, reason) {
        if (request.stage !== "install" || request.target !== spec) return change.call(this, operation, request, reason);
        intercepted = true;
        restoreChange();
        return change.call(this, async (result) => {
            if (signal?.aborted) return "cancelled";
            onProgress("backing-up");
            await assertNoInterruptedUpdate(downloads);
            const runRecord = join(profile, ".plugin-manager", "run.json");
            // 原生运行检查发生在 runPnpm 内，不能等移动依赖后才发现遗留进程。
            if (await exists(runRecord)) throw new Error(`DSH 安装运行记录尚未清理，已停止更新。请确认该 profile 的所有安装进程已结束，再由 DSH 处理或人工核对记录：${runRecord}`);
            const original = await exists(target);
            if (!original || (!original.isDirectory() && !original.isSymbolicLink())) throw new Error("旧插件目录异常，已停止更新。");
            const moduleStat = await lstat(modules);
            if (!moduleStat.isDirectory() || moduleStat.isSymbolicLink()) throw new Error("DSH 依赖目录是外部链接，已停止更新。");
            const source = await realpath(target);
            if (source === directory || inside(source, directory)) throw new Error("备份目录位于源码内，已停止更新。");
            const externalSource = original.isSymbolicLink() && !inside(modules, source);
            const before = await inventory(modules);
            const sourceBefore = externalSource ? await inventory(source) : null;
            if (signal?.aborted) return "cancelled";
            const dependencyArchive = join(directory, "dependencies-backup.tgz");
            await pack({ ...backupOptions, file: dependencyArchive, cwd: modules }, ["."]);
            if (await archiveInventory(dependencyArchive) !== before || await inventory(modules) !== before) throw new Error("旧依赖归档复查不一致，已停止更新。");
            const dependencyArchiveSHA = await streamHash(createReadStream(dependencyArchive));
            const files = await this.readRestoredFiles();
            const workspace = join(profile, "pnpm-workspace.yaml");
            files.set(workspace, (await exists(workspace)) ? await readFile(workspace, "utf8") : undefined);
            if (this.profile.patchPath) files.set(this.profile.patchPath, (await exists(this.profile.patchPath)) ? await readFile(this.profile.patchPath, "utf8") : undefined);
            for (const path of files.keys()) if (!inside(profile, await resolvePath(path))) throw new Error("配置备份路径超出当前 profile，已停止更新。");
            let sourceArchiveSHA = null;
            const journalFile = join(directory, "recovery.json");
            const buildJournal = (status) => JSON.stringify({
                formatVersion: 1, status, profile, version, files: [...files].map(([path, text]) => [path, text ?? null]),
                previousInventory: createHash("sha256").update(before).digest("hex"),
                source: externalSource ? source : null, sourceArchiveSHA, dependencyArchiveSHA,
            }, null, 2);
            const saveJournal = async (status) => this.restoreFiles(new Map([[journalFile, buildJournal(status)]]));
            const saveGuard = async (status, message) => {
                try {
                    await saveJournal(status);
                } catch {
                    try {
                        await saveJournal(status).catch(() => fs.writeFileSync(journalFile, buildJournal(status), "utf8"));
                    } catch (guardError) {
                        failedGuardByProfile.set(profile, `${message}，已停止更新。请人工检查备份：${directory}`);
                        console.error(`无法写入更新恢复标记 ${journalFile}：${status}`, guardError);
                    }
                }
            };
            if (externalSource) {
                const copy = join(directory, "source-backup.tgz");
                await pack({ ...backupOptions, file: copy, cwd: source }, ["."]);
                if (await archiveInventory(copy) !== sourceBefore || await inventory(source) !== sourceBefore) throw new Error("源码备份复查不一致，已停止更新。");
                sourceArchiveSHA = await streamHash(createReadStream(copy));
            }
            await saveJournal("prepared");
            if (signal?.aborted) return "cancelled";
            // 保留旧树后重建独立副本，原生兼容性检查仍需读取安装前的依赖。
            try { await rename(modules, previous); }
            catch (error) { throw new Error(`无法保留旧依赖目录，可能被运行任务占用；尚未执行安装。${error.message}`); }
            let verifiedApplied = false;
            try {
                await saveJournal("installing");
                signal?.throwIfAborted();
                onProgress("preparing");
                await mkdir(modules);
                // tar 无法在普通 Windows 权限下重建 junction，链接按已校验清单单独恢复。
                await extract({ file: dependencyArchive, cwd: modules, strict: true, filter: (_path, entry) => entry.type !== "SymbolicLink" });
                for (const [path, [type, link]] of JSON.parse(before)) if (type === "link") {
                    let kind;
                    if (process.platform === "win32") {
                        try { kind = (await stat(join(previous, path))).isDirectory() ? "junction" : "file"; }
                        catch (error) { if (error.code === "ENOENT") kind = "file"; else throw error; }
                    }
                    await symlink(link, join(modules, path), kind);
                }
                if (await inventory(modules) !== before) throw new Error("待更新依赖副本复查失败。");
                if (original.isSymbolicLink()) {
                    // 不把源码链接交给 pnpm；普通副本不包含本地依赖或嵌套链接。
                    await unlink(target);
                    await cp(source, target, { recursive: true, filter: async (path) => path !== join(source, "node_modules") && !(await lstat(path)).isSymbolicLink() });
                }
                signal?.throwIfAborted();
                onProgress("installing");
                const outcome = await operation(result);
                // 与 DSH change 一致，未显式返回时读取宿主在 result 上记录的生效状态。
                const application = outcome === undefined
                    ? (result.application === "applied" && result.restartReason !== undefined ? "restart-required" : result.application)
                    : outcome;
                if (application !== "applied") signal?.throwIfAborted();
                onProgress("checking-files");
                if (!["applied", "restart-required"].includes(application) || result.bundle !== packageName) throw new Error("DSH 未确认安装成功。");
                const installed = await exists(target);
                if (!installed || !inside(modules, await realpath(target))) throw new Error("新插件安装目录异常。");
                if (await inventory(target, true) !== expected) throw new Error("安装后文件复查失败：文件缺失、被修改或多出文件。");
                if (await inventory(previous) !== before || (externalSource && await inventory(source) !== sourceBefore)) throw new Error("旧依赖或源码完整性复查失败。");
                if (application !== "applied") signal?.throwIfAborted();
                verifiedApplied = application === "applied";
                await saveJournal("installed");
                await pruneSuccessfulBackups(downloads, directory, profile).catch(() => {});
                return application;
            } catch (error) {
                if (verifiedApplied) {
                    await saveGuard("applied-unrecorded", "上次更新已生效但恢复记录写入失败");
                    throw new Error(`新插件已生效，但成功记录写入失败：${error.message}。已保留新文件并停止更新，请退出 DSH 并人工核对安装与备份：${directory}`);
                }
                onProgress("rolling-back");
                try {
                    // 异常的新目录也保留供调查；不用递归删除完成回滚。
                    if (await exists(modules)) await rename(modules, join(directory, "failed-node_modules"));
                    if (await inventory(previous) !== before) {
                        if (await streamHash(createReadStream(dependencyArchive)) !== dependencyArchiveSHA) throw new Error("旧依赖备份归档已损坏");
                        // unlink 先断开旧文件硬链接；只恢复普通文件，保留原有目录链接，绝不写入其目标。
                        await extract({ file: dependencyArchive, cwd: previous, strict: true, unlink: true,
                            filter: (_path, entry) => ["File", "Directory", "Link"].includes(entry.type) });
                        if (await inventory(previous) !== before) throw new Error("旧依赖备份不能完整恢复");
                    }
                    await rename(previous, modules);
                    await this.restoreFiles(files);
                    if (await inventory(modules) !== before || (externalSource && await inventory(source) !== sourceBefore)) throw new Error("原文件内容发生变化，请从备份人工恢复，避免覆盖并发修改。");
                    await saveJournal("rolled-back");
                } catch (rollbackError) {
                    await saveGuard("rollback-incomplete", "上次回滚未完成记录写入失败");
                    throw new Error(`${error.message} 回滚未完整完成：${rollbackError.message}。备份保留在 ${directory}，请勿继续更新。`);
                }
                if (signal?.aborted && error === signal.reason) return "cancelled";
                throw new Error(`${error.message} 已回滚旧插件与配置；备份保留在 ${directory}。`);
            }
        }, request, reason);
    };
    let pending;
    try {
        pending = manager.installBundle(spec, { enabled: true });
    } catch (error) {
        restoreChange();
        throw error;
    }
    await Promise.resolve();
    if (!intercepted) {
        try {
            const result = await pending;
            if (!intercepted) throw new Error("DSH 安装接口未进入安全事务，请停止更新。");
            return result;
        } finally {
            restoreChange();
        }
    }
    return pending;
}
