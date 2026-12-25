import { beforeAll, describe, expect, it, vi } from "vitest";
import { ReviewModal } from "./modal";
import { ReviewStore } from "./engine";
vi.mock("obsidian", () => ({
    Component: class { load() {} unload() {} },
    MarkdownRenderer: { render: vi.fn(async (_app: unknown, text: string, element: HTMLElement) => { element.textContent = text; }) },
    Modal: class {
        app: any; modalEl = document.createElement("div"); contentEl = document.createElement("div"); titleEl = document.createElement("h1");
        constructor(app: any) { this.app = app; this.modalEl.append(this.titleEl, this.contentEl); }
        /** 模拟 Obsidian 只在当前弹窗打开时分发快捷键 */
        scope = { register: (_modifiers: unknown, _key: unknown, handle: (event: KeyboardEvent) => unknown) => {
            this.handleKey = event => { if (handle(event) === false) event.preventDefault(); };
        } };
        /** 模拟宿主对复习作用域的按键分发 */
        private handleKey: (event: KeyboardEvent) => void;
        open() { document.body.append(this.modalEl); document.addEventListener("keydown", this.handleKey, true); (this as any).onOpen(); }
        close() { document.removeEventListener("keydown", this.handleKey, true); (this as any).onClose(); this.modalEl.remove(); }
    },
    Notice: class {}, TFile: class {}, Platform: { isMacOS: false },
}));
beforeAll(() => {
    const prototype = HTMLElement.prototype as any;
    prototype.empty = function() { this.replaceChildren(); };
    prototype.addClass = function(value: string) { this.classList.add(value); };
    prototype.setText = function(value: string) { this.textContent = value; };
    prototype.appendText = function(value: string) { this.append(value); };
    prototype.createEl = function(tag: string, options: any = {}) {
        const element = document.createElement(tag);
        if (options.text) element.textContent = options.text;
        if (options.cls) element.className = options.cls;
        if (options.type) element.setAttribute("type", options.type);
        for (const [key, value] of Object.entries(options.attr || {})) element.setAttribute(key, String(value));
        this.append(element); return element;
    };
    prototype.createDiv = function(options: any) { return this.createEl("div", options); };
    prototype.createSpan = function(options: any) { return this.createEl("span", options); };
});
function fixture(layout: "focus" | "context" = "focus") {
    const files = new Map<string, string>();
    let fail = false;
    const port = {
        read: async (path: string) => files.get(path) ?? null,
        write: async (path: string, text: string) => { files.set(path, text); },
        list: async (prefix: string) => Array.from(files.keys()).filter(path => path.startsWith(prefix)),
        create: async (path: string, text: string) => { if (fail) throw new Error("disk full"); if (files.has(path)) throw new Error("exists"); files.set(path, text); },
    };
    const cards = [{ path: "article.md", card: { id: "card-test", expressionId: "expression-test", owner: "builtin", text: "on the threshold", meaning: "在门槛处", sentence: "A traveler paused.", translation: "旅人停下了。", notes: "笔记", outline: "", kind: "phrase", language: "en", anchor: "" } }];
    const plugin: any = { manifest: { id: "language-leaf" }, app: { workspace: { openLinkText: vi.fn().mockResolvedValue(undefined) } }, settings: { learning: { dataFolder: "Data" }, review: { newLimit: 10, retention: .9, layout }, review_auto_pron: false, reviewSpaceRating: 0 }, lingualeaf: { host: { port, settings: { dataFolder: "Data" }, openSource: vi.fn().mockResolvedValue(undefined), scan: async () => cards } }, playReviewCardWord: vi.fn() };
    const modal = new ReviewModal(plugin); plugin.reviewModal = modal;
    return { modal, plugin, files, cards, store: new ReviewStore(port, "Data"), fail: (value: boolean) => { fail = value; } };
}
async function settle(): Promise<void> { await new Promise(resolve => setTimeout(resolve, 25)); }
function button(modal: ReviewModal, text: string): HTMLButtonElement { return Array.from(modal.contentEl.querySelectorAll("button")).find(element => element.textContent?.includes(text))!; }
describe("真实复习弹窗 DOM 行为", () => {
    it.each(["focus", "context"] as const)("在 %s 布局揭晓答案后直接显示其他文章的同词例句", async layout => {
        const setup = fixture(layout);
        const current = setup.cards[0];
        const related = { path: "stories/another.md", card: { ...current.card, id: "related-card", owner: "spaced-repetition",
            sentence: "She waited on the threshold.", translation: "她在门槛处等候。", meaning: "门口" } };
        const sameArticle = { path: current.path, card: { ...related.card, id: "same-article", sentence: "Same article." } };
        const otherLanguage = { path: "other-language.md", card: { ...related.card, id: "other-language", language: "fr", sentence: "Other language." } };
        const sameSource = { ...related, card: { ...related.card, id: "same-source",
            sentence: "He stepped over the threshold.", translation: "", meaning: current.card.meaning } };
        setup.cards.push(related, sameSource, sameArticle, otherLanguage);
        setup.modal.open();
        try {
            await settle();
            expect(setup.modal.contentEl.textContent).not.toContain("其他文章中的例句");
            button(setup.modal, "显示答案").click();
            const section = setup.modal.contentEl.querySelector(".ll-related-examples")!;
            expect(section.closest("details")).toBeNull();
            expect(section.querySelectorAll(".ll-related-article")).toHaveLength(1);
            expect(Array.from(section.querySelectorAll(".ll-related-original"), el => el.textContent)).toEqual([
                related.card.sentence, sameSource.card.sentence,
            ]);
            expect(section.querySelectorAll(".ll-related-translation")).toHaveLength(1);
            expect(section.textContent).toContain(related.card.translation);
            expect(section.querySelector(".ll-related-meaning")?.textContent).toBe("此处义 · 门口");
            expect(section.querySelectorAll(".ll-related-meaning")).toHaveLength(1);
            expect(section.textContent).not.toMatch(/Same article|Other language/);
            const links = section.querySelectorAll("button");
            expect(links).toHaveLength(1);
            expect(links[0].textContent).toBe("another");
            expect(links[0].title).toBe("stories/another.md");
            expect(section.textContent?.indexOf(sameSource.card.sentence)).toBeLessThan(section.textContent!.indexOf("出处"));
            links[0].click();
            expect(setup.plugin.lingualeaf.host.openSource).toHaveBeenCalledWith(related);
        } finally { setup.modal.close(); }
    });
    it("剩余数量包含当前新卡，并随评分和撤销更新", async () => {
        // 新卡按今日额度计入剩余数量，当前卡也包含在内。
        const setup = fixture(); setup.modal.open(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 1 · 本轮已复习 0");
        button(setup.modal, "显示答案").click(); button(setup.modal, "简单").click(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 0 · 本轮已复习 1");
        button(setup.modal, "撤销上次评分").click(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 1 · 本轮已复习 0"); setup.modal.close();
    });
    it("新词额度限制可学数量，跳过的卡片不再计入", async () => {
        // 两张未学卡只允许先开始一张，跳过后仍可学习另一张。
        const setup = fixture();
        setup.cards.push({ ...setup.cards[0], card: { ...setup.cards[0].card, id: "card-second" } });
        setup.plugin.settings.review.newLimit = 1;
        setup.modal.open(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 1 · 本轮已复习 0");
        button(setup.modal, "本轮跳过").click(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 1 · 本轮已复习 0");
        button(setup.modal, "显示答案").click(); button(setup.modal, "简单").click(); await settle();
        expect(setup.modal.titleEl.textContent).toContain("待复习 0 · 本轮已复习 1"); setup.modal.close();
    });
    it("先回忆后揭晓，四档文案正确，方向键评分并可撤销", async () => {
        const setup = fixture(); setup.modal.open(); await settle();
        expect(setup.modal.contentEl.textContent).not.toContain("在门槛处");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(0);
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
        expect(setup.modal.contentEl.textContent).toContain("在门槛处");
        for (const label of ["不记得", "不确定", "记得", "简单"]) expect(button(setup.modal, label)).toBeTruthy();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); await settle();
        expect((await setup.store.state("card-test")).card.state).toBe(2);
        button(setup.modal, "撤销上次评分").click(); await settle();
        expect((await setup.store.state("card-test")).card.state).toBe(0);
        expect(setup.modal.contentEl.textContent).toContain("on the threshold"); setup.modal.close();
    });
    it("空格翻面后可再次按下评分，长按和关闭后的按键不会触发", async () => {
        // 给空格配置「记得」，使用一张新卡观察评分是否确实写入。
        const setup = fixture();
        setup.plugin.settings.reviewSpaceRating = 3;
        setup.modal.open();
        await settle();
        // 翻面按钮只显示操作名称，悬停时也不展示快捷键。
        const revealButton = button(setup.modal, "显示答案");
        expect(revealButton.textContent).toBe("显示答案");
        expect(revealButton.title).toBe("");
        expect(setup.modal.runReviewAction(3, true)).toBe(false);
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
        // 评分按钮仅展示评分和间隔，读屏仍可获取空格评分绑定。
        const grades = setup.modal.contentEl.querySelectorAll<HTMLButtonElement>(".ll-review-grades button");
        expect(Array.from(grades, item => item.querySelector("span")?.textContent)).toEqual(["不记得", "不确定", "记得", "简单"]);
        for (const item of grades) {
            expect(item.querySelector("small")?.textContent).toBeTruthy();
            expect(item.querySelector("kbd")).toBeNull();
            expect(item.title).toBe("");
        }
        expect(grades[2].getAttribute("aria-keyshortcuts")).toBe("ArrowUp W Space");
        expect(setup.modal.runReviewAction("reveal", true)).toBe(false);
        expect(setup.modal.runReviewAction(3, true)).toBe(true);
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", repeat: true, cancelable: true }));
        expect(await setup.store.events("card-test")).toHaveLength(0);
        document.dispatchEvent(new KeyboardEvent("keyup", { code: "Space" }));
        document.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
        await settle();
        expect((await setup.store.events("card-test"))[0]?.rating).toBe(3);
        setup.modal.close();
        for (const key of ["w", "a", "s", "d", "ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", " "]) {
            // 可取消事件用于验证插件关闭后完全把按键交回编辑器。
            const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true });
            document.body.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }
        expect(setup.modal.runReviewAction("reveal", true)).toBe(false);
    });
    it("保存失败保持本卡，只允许重试且最终只写一笔", async () => {
        const setup = fixture(); setup.modal.open(); await settle(); button(setup.modal, "显示答案").click(); setup.fail(true);
        button(setup.modal, "简单").click(); await settle();
        expect(setup.modal.contentEl.textContent).toContain("本次评分尚未确认保存");
        expect(button(setup.modal, "本轮跳过").disabled).toBe(true);
        expect((await setup.store.state("card-test")).revision).toBe(0);
        setup.fail(false); button(setup.modal, "重试保存").click(); await settle();
        expect(await setup.store.events("card-test")).toHaveLength(1); setup.modal.close();
    });
    it("输入框方向键不会评分，关闭后移除快捷键", async () => {
        const setup = fixture(); setup.modal.open(); await settle(); button(setup.modal, "编辑").click();
        const input = setup.modal.contentEl.querySelector("textarea")!;
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(0); setup.modal.close();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(0); expect(setup.plugin.reviewModal).toBeUndefined();
    });
    it("暂停后可恢复，关闭重开保留进度", async () => {
        const setup = fixture(); setup.modal.open(); await settle(); button(setup.modal, "暂停此卡").click(); await settle();
        expect((await setup.store.state("card-test")).suspended).toBe(true);
        button(setup.modal, "查看已暂停").click(); button(setup.modal, "恢复：").click(); await settle();
        expect((await setup.store.state("card-test")).suspended).toBe(false);
        button(setup.modal, "显示答案").click(); button(setup.modal, "简单").click(); await settle(); setup.modal.close();
        const reopened = new ReviewModal(setup.plugin); reopened.open(); await settle();
        expect(reopened.titleEl.textContent).toContain("本轮已复习 1"); expect(reopened.contentEl.textContent).toContain("撤销上次评分"); reopened.close();
    });
    it("来源被修改时阻止使用旧题面评分", async () => {
        const setup = fixture(); setup.modal.open(); await settle(); button(setup.modal, "显示答案").click();
        setup.cards[0] = { ...setup.cards[0], card: { ...setup.cards[0].card, meaning: "其他窗口已修改" } };
        button(setup.modal, "简单").click(); await settle(); expect((await setup.store.state("card-test")).revision).toBe(0); setup.modal.close();
    });
});

describe("独立学习资料复习", () => {
    it("没有文章来源仍可评分并保存进度", async () => {
        // 独立卡片不提供文章来源或 Vault 文件接口。
        const setup = fixture();
        setup.cards[0].path = "";
        setup.plugin.lingualeaf.host.library = { catalog: async () => ({ review: { newLimit: 100, retention: .9 } }) };
        setup.modal.open(); await settle();
        expect(setup.modal.contentEl.textContent).toContain("on the threshold");
        button(setup.modal, "显示答案").click(); button(setup.modal, "简单").click(); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(1);
        setup.modal.close();
    });
    it("复习内编辑只更新学习资料及主例句，不要求原文存在", async () => {
        // 保存函数替代外部学习库边界，文章 API 刻意不提供。
        const setup = fixture();
        setup.cards[0].path = "";
        setup.plugin.lingualeaf.host.library = { catalog: async () => ({ review: { newLimit: 100, retention: .9 } }) };
        setup.plugin.lingualeaf.host.save = vi.fn(async (file, card) => {
            expect(file).toBeUndefined();
            setup.cards[0].card = card;
        });
        setup.modal.open(); await settle(); button(setup.modal, "编辑").click();
        // 输入框预填原词，空白词句不会触发保存。
        const expression = setup.modal.contentEl.querySelector<HTMLInputElement>("input[type=text]")!;
        expect(expression.closest("label")?.textContent).toBe("单词或短语");
        expect(expression.value).toBe("on the threshold");
        expression.value = "   ";
        button(setup.modal, "保存并返回").click(); await settle();
        expect(setup.plugin.lingualeaf.host.save).not.toHaveBeenCalled();
        expression.value = "  threshold  ";
        // 释义仍能和词句一同编辑。
        const input = setup.modal.contentEl.querySelector("textarea")!;
        input.value = "独立资料释义"; input.dispatchEvent(new Event("input"));
        button(setup.modal, "保存并返回").click(); await settle();
        expect(setup.cards[0].card).toMatchObject({ id: "card-test", text: "threshold", kind: "word", meaning: "独立资料释义" });
        expect(setup.modal.contentEl.querySelector(".ll-review-expression")?.textContent).toBe("threshold");
        expect(setup.plugin.lingualeaf.host.save).toHaveBeenCalledOnce();
        setup.modal.close();
    });
});



describe("复习样式", () => {
    it("语境对照先显示原句，揭晓后显示释义和译文", async () => {
        const setup = fixture("context"); setup.modal.open(); await settle();
        expect(setup.modal.modalEl.classList.contains("ll-review-context")).toBe(true);
        expect(setup.modal.titleEl.querySelector(".ll-review-progress")?.textContent).toContain("待复习 1");
        expect(setup.modal.contentEl.textContent).not.toContain("撤销上次评分");
        expect(setup.modal.contentEl.textContent).not.toContain("查看已暂停");
        const original = setup.modal.contentEl.querySelector(".ll-review-original")!;
        expect(original.textContent).toContain("A traveler paused.");
        const sourceLink = original.querySelector<HTMLButtonElement>(".ll-review-source-link")!;
        expect(sourceLink.textContent).toBe("article");
        expect(sourceLink.getAttribute("title")).toBe("article.md");
        sourceLink.click();
        expect(setup.plugin.app.workspace.openLinkText).toHaveBeenCalledWith("article.md", "", true);
        expect(setup.modal.contentEl.textContent).not.toContain("在门槛处");
        expect(setup.modal.contentEl.textContent).not.toContain("旅人停下了。");
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(0);
        button(setup.modal, "显示答案").click();
        const answer = setup.modal.contentEl.querySelector(".ll-review-answer")!;
        expect(answer.textContent).toContain("在门槛处");
        expect(answer.querySelector(".ll-review-translation")?.textContent).toBe("旅人停下了。");
        expect(answer.querySelector("details")).toBeNull();
        const notes = setup.modal.contentEl.querySelector<HTMLDetailsElement>(".ll-review-supplemental details")!;
        expect(notes.querySelector("summary")?.textContent).toBe("笔记");
        expect(notes.open).toBe(true);
        expect(setup.modal.contentEl.querySelectorAll(".ll-review-sentence")).toHaveLength(1);
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); await settle();
        expect((await setup.store.state("card-test")).card.state).toBe(2); setup.modal.close();
    });
    it("专注回忆保留先回想词义、揭晓后显示原句的行为", async () => {
        const setup = fixture("focus"); setup.modal.open(); await settle();
        expect(setup.modal.modalEl.classList.contains("ll-review-context")).toBe(false);
        expect(setup.modal.contentEl.textContent).not.toContain("A traveler paused.");
        button(setup.modal, "显示答案").click();
        expect(setup.modal.contentEl.textContent).toContain("A traveler paused.");
        const details = Array.from(setup.modal.contentEl.querySelectorAll<HTMLDetailsElement>(".ll-review-answer details"));
        expect(details[0].querySelector("summary")?.textContent).toBe("译文");
        expect(details[0].open).toBe(false);
        expect(details.find(item => item.querySelector("summary")?.textContent === "笔记")?.open).toBe(true);
        setup.modal.close();
    });
    it("切换布局后重开窗口，评分和撤销沿用相同进度", async () => {
        const setup = fixture("focus"); setup.modal.open(); await settle();
        button(setup.modal, "显示答案").click(); button(setup.modal, "简单").click(); await settle();
        const state = await setup.store.state("card-test"); setup.modal.close();
        setup.plugin.settings.review.layout = "context";
        const reopened = new ReviewModal(setup.plugin); reopened.open(); await settle();
        expect(reopened.modalEl.classList.contains("ll-review-context")).toBe(true);
        expect(await setup.store.state("card-test")).toEqual(state);
        button(reopened, "撤销上次评分").click(); await settle();
        expect((await setup.store.state("card-test")).card.state).toBe(0);
        expect(reopened.contentEl.querySelector(".ll-review-original")?.textContent).toContain("A traveler paused."); reopened.close();
    });
    it("缺少原句译文时仍可揭晓评分，不显示空译文块", async () => {
        const setup = fixture("context"); setup.cards[0].card.sentence = ""; setup.cards[0].card.translation = "";
        setup.modal.open(); await settle();
        expect(setup.modal.contentEl.textContent).toContain("此卡片暂无原句");
        button(setup.modal, "显示答案").click();
        expect(setup.modal.contentEl.querySelector(".ll-review-translation")).toBeNull();
        button(setup.modal, "简单").click(); await settle();
        expect((await setup.store.state("card-test")).revision).toBe(1); setup.modal.close();
    });
});
