import { readSettings } from "./config";
import { ReviewService } from "./review/service";
import { describe, it, expect, vi } from "vitest";
import { TFile, MarkdownView } from "obsidian";
import { LeafHost } from "./host";
import { parseCards, renderCard } from "./article";
import { MigrationService } from "./review/migration";
import { ReviewStore, prepare } from "./review/engine";
import type { LeafCard } from "./domain";

const notices = vi.hoisted(() => [] as string[]);

vi.mock("obsidian", () => {
    /** 测试文件只提供宿主需要的身份字段 */
    class TestFile {
        /** 文件路径与改名后的身份 */
        path: string;
        /** 可索引的扩展名 */
        extension: string;
        /** 创建模拟文件 */
        constructor(path: string) { this.path = path; this.extension = path.split(".").pop()!; }
    }
    return { Modal: class {}, TFile: TestFile, MarkdownView: class {}, Notice: class { constructor(message: string) { notices.push(message); } }, normalizePath: (path: string) => path, parseYaml: () => ({}) };
});
/** 模拟具有原子 process 的 Vault，覆盖真正的文章写入用例 */
function fixture() {
    // 文件和文件夹分开保存，模拟宿主 instanceof 检查。
    const files = new Map<string, string>([["Article.md", "An old bookmark.\n"]]);
    // 同一个文件对象在读写过程中保持稳定。
    const entries = new Map<string, unknown>([["Article.md", new (TFile as any)("Article.md")]]);
    // 模拟 SR 在 LL 读取之后、提交之前写入调度数据。
    let concurrent: (() => void) | null = null;
    // 宿主 API 的最小实际契约。
    const vault = {
        getAbstractFileByPath: (path: string) => entries.get(path),
        getFiles: () => [...entries.values()].filter(file => file instanceof TFile),
        getMarkdownFiles: () => [...entries.values()].filter(file => file instanceof TFile && file.extension === "md"),
        read: async (file: TFile) => files.get(file.path)!,
        cachedRead: async (file: TFile) => files.get(file.path)!,
        modify: async (file: TFile, content: string) => { files.set(file.path, content); },
        create: async (path: string, content: string) => { files.set(path, content); entries.set(path, new (TFile as any)(path)); },
        createFolder: async (path: string) => { entries.set(path, { path }); },
        process: async (file: TFile, transform: (content: string) => string) => {
            if (concurrent) { concurrent(); concurrent = null; }
            // 回调拿到的是原子提交期间最新原文。
            const output = transform(files.get(file.path)!);
            files.set(file.path, output); return output;
        }
    };
    // 真实 host 使用相同接口，无需修改产品实现以适配测试。
    const host = new LeafHost({ app: { vault } } as any, {});
    // 标准测试卡片的内容与来源。
    const card: LeafCard = { id: "card-original", expressionId: "expression-original", text: "bookmark", language: "en", meaning: "书签", sentence: "An old bookmark.", translation: "", outline: "", notes: "", anchor: "An old bookmark.", kind: "word", owner: "spaced-repetition" };
    return { host, files, entries, card, file: entries.get("Article.md") as TFile, beforeProcess: (run: () => void) => { concurrent = run; } };
}

describe("文章写入与崩溃恢复", () => {
    it("改名保留同一张随文卡的出处和排期，拒绝覆盖排在前面的同名卡", async () => {
        // 同名目标放在原卡前面，复现过去仅按匹配顺序查找导致的覆盖风险。
        const setup = fixture();
        // 原卡已积累的随文复习排期。
        const schedule = "<!--SR:!2026-10-22,3,250-->";
        // 模拟同一篇笔记独立收录过另一个词。
        const other = { ...setup.card, id: "other-card", expressionId: "other-expression", text: "memo" };
        // 完整文章来源及已有卡片区。
        const original = `An old bookmark.\n\n${renderCard(other, "?")}\n\n${renderCard(setup.card, "?", schedule)}`;
        setup.files.set(setup.file.path, original);
        await expect(setup.host.save(setup.file, { ...setup.card, text: " MEMO " })).rejects.toThrow("已有同名卡片");
        expect(setup.files.get(setup.file.path)).toBe(original);
        await setup.host.save(setup.file, { ...setup.card, text: "page marker", kind: "phrase" });
        expect(parseCards(setup.files.get(setup.file.path)!, "?")).toMatchObject([
            { card: other },
            { card: { ...setup.card, text: "page marker", kind: "phrase" }, schedule },
        ]);
        expect((await setup.host.scan()).find(item => item.card.id === setup.card.id)?.path).toBe(setup.file.path);
    });
    it("写入瞬间新增同名卡也拒绝改名，恢复时保留两张原卡", async () => {
        // 模拟另一窗口在预检后原子写入目标词条。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        // 保留原文和并发窗口各自的写入字节。
        const concurrentSource = setup.files.get(setup.file.path)! + "\n\n" +
            renderCard({ ...setup.card, id: "concurrent-card", expressionId: "concurrent-expression", text: "memo" }, "?");
        setup.beforeProcess(() => setup.files.set(setup.file.path, concurrentSource));
        await expect(setup.host.save(setup.file, { ...setup.card, text: "memo" })).rejects.toThrow("已有同名卡片");
        expect(await setup.host.recover()).toEqual([]);
        expect(setup.files.get(setup.file.path)).toBe(concurrentSource);
    });
    it("SR 在提交前新增评分也不会被 LL 的旧读取覆盖", async () => {
        // 先创建一张真实管理卡。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        setup.beforeProcess(() => {
            setup.files.set("Article.md", setup.files.get("Article.md")!.replace("书签\n\n<!-- ll-end", "书签\n\n<!-- ll-end").replace("**原句**：An old bookmark.\n\n", "**原句**：An old bookmark.\n<!--SR:!2026-10-22,3,250-->\n\n"));
        });
        await setup.host.save(setup.file, { ...setup.card, meaning: "用户更新释义" });
        expect(parseCards(setup.files.get("Article.md")!, "?")[0].schedule).toBe("<!--SR:!2026-10-22,3,250-->");
    });
    it("同词二次收录在日志中保留真正的旧卡 ID，重放不覆盖后来手改内容", async () => {
        // 二次表单提供新 ID，但落盘应该复用已有卡片。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        await setup.host.save(setup.file, { ...setup.card, id: "new-form-id", meaning: "第二次收录" });
        // 模拟文章已写入，而完成日志尚未持久的崩溃窗口。
        const operations = [...setup.files.keys()].filter(path => path.includes("/operations/"));
        // 找到第二次收录对应的恢复记录。
        const path = operations.find(path => JSON.parse(setup.files.get(path)!).card.meaning === "第二次收录")!;
        // 原始操作身份必须和实际写入的卡片一致。
        const operation = JSON.parse(setup.files.get(path)!);
        expect(operation.card.id).toBe("card-original");
        operation.done = false; setup.files.set(path, JSON.stringify(operation));
        setup.files.set("Article.md", setup.files.get("Article.md")!.replace("第二次收录\n", "用户后来手工修订\n"));
        expect(await setup.host.recover()).toEqual([]);
        expect(parseCards(setup.files.get("Article.md")!, "?")[0].card.meaning).toBe("用户后来手工修订");
    });
    it("原文删除后仍保留全局词条，但不伪造可复习 SR 来源", async () => {
        // 已经落盘的全局实体不随笔记删除丢失。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        setup.entries.delete("Article.md"); setup.files.delete("Article.md");
        // 索引从文件恢复，孤立项没有有效原文路径。
        const cards = await setup.host.scan();
        expect(cards).toHaveLength(1);
        expect(cards[0].path).toBe("");
        expect(cards[0].card.text).toBe("bookmark");
    });
    it("完整预览后的原子替换遇到 SR 并发变化时拒绝覆盖", async () => {
        // 大纲更新与引擎转换必须保护最新版本。
        const setup = fixture();
        setup.beforeProcess(() => setup.files.set("Article.md", "SR 同时修改后的内容"));
        await expect(setup.host.replaceExact(setup.file, "An old bookmark.\n", "新的内容")).rejects.toThrow("已改变");
        expect(setup.files.get("Article.md")).toBe("SR 同时修改后的内容");
    });
    it("删除卡片先备份，保留全局词条，旧待处理操作不复活卡片", async () => {
        // 模拟收录成功而日志尚未结束的中断窗口。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        // 找到最后的持久意图，刻意回退完成标记。
        const path = [...setup.files.keys()].find(path => path.includes("/operations/"))!;
        // 删除记录需胜过历史待处理意图。
        const operation = JSON.parse(setup.files.get(path)!); operation.done = false; setup.files.set(path, JSON.stringify(operation));
        await setup.host.removeCard(setup.file, setup.card.id);
        expect(parseCards(setup.files.get("Article.md")!, "?")).toHaveLength(0);
        expect([...setup.files.keys()].some(path => path.includes("/backups/delete-"))).toBe(true);
        expect(await setup.host.recover()).toEqual([]);
        expect(parseCards(setup.files.get("Article.md")!, "?")).toHaveLength(0);
        expect((await setup.host.scan())[0].card.text).toBe("bookmark");
    });

    it("主动收录累计，重复提交、编辑和恢复不重复计数", async () => {
        // 真实文件落盘后验证同文仍然只有一张 SR 卡。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card, "query-1");
        await setup.host.save(setup.file, { ...setup.card, meaning: "补充含义" }, "query-1");
        expect((await setup.host.scan())[0].captureCount).toBe(1);
        await setup.host.save(setup.file, setup.card, "query-2");
        await setup.host.save(setup.file, { ...setup.card, meaning: "只编辑" });
        expect((await setup.host.scan())[0].captureCount).toBe(2);
        expect(parseCards(setup.files.get("Article.md")!, "?")).toHaveLength(1);
        // 完成标记未写入的崩溃重放必须仍然只计该次请求一次。
        const path = [...setup.files.keys()].find(path => path.includes("/operations/") && JSON.parse(setup.files.get(path)!).captureId === "query-2")!;
        const operation = JSON.parse(setup.files.get(path)!);
        operation.done = false; setup.files.set(path, JSON.stringify(operation));
        expect(await setup.host.recover()).toEqual([]);
        expect((await setup.host.scan())[0].captureCount).toBe(2);
    });
    it("跨文同词共享计数，不同语言分开，删除来源后保留历史", async () => {
        // 不同文章的独立闪卡保留各自的来源身份。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card, "query-en-1");
        // 建立第二个有效 Markdown 来源。
        const second = new (TFile as any)("Second.md");
        setup.entries.set(second.path, second); setup.files.set(second.path, "Another bookmark.");
        await setup.host.save(second, { ...setup.card, id: "second-card", expressionId: "second-expression", text: " BOOKMARK " }, "query-en-2");
        // 相同拼写的法语词仍不能算到英语词条中。
        const french = new (TFile as any)("French.md");
        setup.entries.set(french.path, french); setup.files.set(french.path, "French context.");
        await setup.host.save(french, { ...setup.card, id: "french-card", expressionId: "french-expression", language: "fr" }, "query-fr-1");
        expect((await setup.host.scan()).filter(item => item.card.language === "en").map(item => item.captureCount)).toEqual([2, 2]);
        expect((await setup.host.scan()).find(item => item.card.language === "fr")!.captureCount).toBe(1);
        await setup.host.removeCard(second, "second-card");
        expect((await setup.host.scan()).find(item => item.path === "Article.md")!.captureCount).toBe(2);
    });
    it("已有卡片按一次起算，重新收录增加一次，重启后可重建", async () => {
        // 旧卡没有主动收录请求标记，不从编辑日志推测次数。
        const setup = fixture();
        await setup.host.save(setup.file, setup.card);
        await setup.host.save(setup.file, { ...setup.card, meaning: "旧卡编辑" });
        expect((await setup.host.scan())[0].captureCount).toBe(1);
        await setup.host.save(setup.file, setup.card, "recapture-old");
        expect((await setup.host.scan())[0].captureCount).toBe(2);
        // 新宿主实例只能从文件恢复，不依赖前一个实例内存计数。
        const restarted = new LeafHost(setup.host.plugin, {});
        expect((await restarted.scan())[0].captureCount).toBe(2);
    });

});


describe("学习会话模式清理", () => {
    it("切到编辑模式退出一次并提示，回到阅读模式不自动恢复", () => {
        const setup = fixture(); const view = new MarkdownView(null as any) as any;
        let mode = "preview"; view.file = setup.file; view.getMode = () => mode;
        view.containerEl = { removeClass: vi.fn() }; view.setState = vi.fn();
        (setup.host.plugin.app as any).workspace = { getLeavesOfType: () => [{ view }] };
        const dispose = vi.fn(); setup.host.sessions.set(view, { view, file: setup.file, mode: "source", token: "mode-test", dispose });
        const before = notices.length;
        setup.host.prune(); expect(setup.host.sessions.has(view)).toBe(true);
        mode = "source"; setup.host.prune(); setup.host.prune();
        expect(setup.host.sessions.has(view)).toBe(false); expect(dispose).toHaveBeenCalledTimes(1);
        expect(notices.slice(before)).toEqual(["已切换到编辑视图，Language Leaf 学习模式已退出"]);
        expect(view.setState).not.toHaveBeenCalled();
        mode = "preview"; setup.host.prune(); expect(setup.host.sessions.has(view)).toBe(false);
    });
});


describe("内置复习迁移事务", () => {
    it("逐卡迁移移除 SR 语法并保留身份和近似进度", async () => {
        const setup = fixture(); await setup.host.save(setup.file, setup.card);
        setup.files.set("Article.md", setup.files.get("Article.md")!.replace("\n\n<!-- ll-end", "\n<!--SR:!2026-10-27,7,250-->\n\n<!-- ll-end"));
        const service = new MigrationService(setup.host);
        await service.migrate({ path: "Article.md", card: setup.card }, false);
        const source = setup.files.get("Article.md")!; const card = parseCards(source, "?")[0];
        expect(card.card.id).toBe(setup.card.id); expect(card.card.owner).toBe("builtin");
        expect(source).not.toContain("\n?\n"); expect(source).not.toContain("<!--SR:");
        const state = await new ReviewStore(setup.host.port, setup.host.settings.dataFolder).state(setup.card.id);
        expect(state.card.scheduled_days).toBe(7); expect((await service.journals())[0].backup).toContain("<!--SR:");
    });
    it("回退只还原卡片块，保留其他文章编辑", async () => {
        const setup = fixture(); await setup.host.save(setup.file, setup.card);
        const original = setup.files.get("Article.md")!;
        const service = new MigrationService(setup.host); await service.migrate({ path: "Article.md", card: setup.card }, false);
        setup.files.set("Article.md", "新增正文\n" + setup.files.get("Article.md"));
        await service.rollback((await service.journals())[0]);
        expect(setup.files.get("Article.md")).toBe("新增正文\n" + original);
    });
    it("中断在来源转换后可继续恢复而不重复导入", async () => {
        const setup = fixture(); await setup.host.save(setup.file, setup.card);
        const service = new MigrationService(setup.host); await service.migrate({ path: "Article.md", card: setup.card }, false);
        const journal = (await service.journals())[0]; journal.phase = "prepared";
        await service.resume(journal); await service.resume(journal);
        expect((await new ReviewStore(setup.host.port, setup.host.settings.dataFolder).events(setup.card.id))).toHaveLength(1);
    });
    it("已开始内置复习后禁止恢复旧 SR 进度", async () => {
        const setup = fixture(); await setup.host.save(setup.file, setup.card);
        const service = new MigrationService(setup.host); await service.migrate({ path: "Article.md", card: setup.card }, false);
        const store = new ReviewStore(setup.host.port, setup.host.settings.dataFolder); const before = await store.state(setup.card.id);
        const preview = prepare(setup.card.id, before, new Date(), .9);
        await store.append({ schema: 1, id: "score", cardId: setup.card.id, session: "test", at: new Date().toISOString(), before, after: { ...before, revision: 2, card: preview.choices[3] }, kind: "grade", rating: 3, library: "ts-fsrs@5.4.1", retention: .9 });
        await expect(service.rollback((await service.journals())[0])).rejects.toThrow("已开始");
    });
    it("文章在预览后变化时停止迁移", async () => {
        const setup = fixture(); await setup.host.save(setup.file, setup.card);
        await setup.host.save(setup.file, { ...setup.card, meaning: "新释义" });
        await expect(new MigrationService(setup.host).migrate({ path: "Article.md", card: setup.card }, false)).rejects.toThrow("变化");
    });
});


/** 已发布 0.5.0 的普通配置不包含独立词库连接字段 */
describe("普通单库用户升级兼容", () => {
    it("无数据源配置时沿用库内卡片和评分历史，不创建或迁移独立词库", async () => {
        // 以旧版真实格式生成文章卡片和第一条评分历史。
        const setup = fixture();
        await setup.host.save(setup.file, { ...setup.card, owner: "builtin" });
        // 原有库内评分仓库保持不变，模拟升级前已开始复习。
        const original = new ReviewStore(setup.host.port, "LinguaLeafData");
        // 固定评分时间避免依赖机器时区和运行日期。
        const at = new Date("2026-11-14T06:00:00Z");
        // 用正式引擎建立第一条合法评分。
        const preview = prepare(setup.card.id, await original.state(setup.card.id), at, .9);
        await original.append({ schema: 1, id: "before-upgrade", cardId: setup.card.id, session: "old-session", at: at.toISOString(), kind: "grade", before: preview.before, after: { ...preview.before, revision: 1, card: preview.choices[3] }, rating: 3, retention: .9, library: "ts-fsrs@5.4.1" });
        // 发布版本的配置没有 libraryPath、libraryMode 或 libraryId。
        const settings = readSettings({ learning: { language: "en", dataFolder: "LinguaLeafData" }, review: { newLimit: 100, retention: .9 } });
        // 重新创建宿主等同于升级后重启，旧 Vault 不提供外部目录 API。
        const upgraded = new LeafHost(setup.host.plugin, settings.learning);
        expect(upgraded.library).toBeUndefined();
        expect(upgraded.port).toBe(upgraded.articlePort);
        expect(upgraded.connectionError).toBeUndefined();
        expect(settings.learning.libraryMode).toBeUndefined();
        // 旧文章仍可索引，已有进度完整读取后继续评分。
        const cards = await upgraded.scan();
        expect(cards).toHaveLength(1);
        // 评分应只追加事件，不修改来源正文。
        const article = setup.files.get("Article.md");
        // 服务使用旧库内端口，不引入目录外文件写入。
        const service = new ReviewService(upgraded.port, "LinguaLeafData", undefined, () => new Date(Date.parse(preview.choices[3].due) + 60000));
        expect(await service.store.state(setup.card.id)).toEqual(await original.state(setup.card.id));
        // 复习队列仍使用当前用户的额度配置。
        const queue = await service.queue(cards, "new-session", new Set(), settings.review);
        expect(queue.selected?.item.card.id).toBe(setup.card.id);
        await service.commit(service.grade(service.preview(setup.card.id, queue.selected!.state, .9), 3, "new-session"));
        expect((await original.state(setup.card.id)).revision).toBe(2);
        expect(setup.files.get("Article.md")).toBe(article);
        expect([...setup.files.keys()].every(path => path === "Article.md" || path.startsWith("LinguaLeafData/"))).toBe(true);
        expect([...setup.files.keys()].some(path => path.includes("catalog.json") || path.startsWith("LanguageLeafLibrary/"))).toBe(false);
    });
});
