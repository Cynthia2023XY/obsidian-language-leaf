import { describe, it, expect } from "vitest";
import { extractContext, parseCards, renderCard, upsertCard, fencedBlocks } from "./article";
import { expressionKey, newId } from "./domain";
import type { LeafCard } from "./domain";
import { LearningStore } from "./storage";
import type { FilePort } from "./storage";

/** 可重复的测试词句，不依赖宿主或 IndexedDB */
function card(overrides: Partial<LeafCard> = {}): LeafCard {
    return { id: "card-1", expressionId: "expression-1", language: "en", text: "in its place", meaning: "取而代之", sentence: "In its place was a slip of paper.", translation: "取而代之的是纸条。", outline: "书签留下线索", notes: "", anchor: "In its place was a slip of paper.", kind: "phrase", owner: "spaced-repetition", ...overrides };
}
/** 模拟文件持久化，多个仓库实例共用同一份数据 */
function memoryPort(): FilePort & { files: Map<string, string>; failNext: boolean } {
    // 可注入写失败，验证评分不会因重试计入两次。
    const port = {
        files: new Map<string, string>(), failNext: false,
        async read(path: string) { return port.files.get(path) ?? null; },
        async write(path: string, content: string) { if (port.failNext) { port.failNext = false; throw new Error("disk full"); } port.files.set(path, content); },
        async list(prefix: string) { return [...port.files.keys()].filter(path => path.startsWith(prefix)); }
    };
    return port;
}

describe("普通 Markdown 上下文与双语对齐", () => {
    it("折叠翻译按段落读取，不请求在线翻译", () => {
        // 已有英文和中文均为来源证据。
        const source = "The old bookmark was gone. In its place was paper.\n\n> [!translation]-\n> 旧书签不见了。\n> 换成了一张纸。";
        expect(extractContext(source, "In its place", "线索")).toEqual({ sentence: "The old bookmark was gone. In its place was paper.", translation: "旧书签不见了。\n换成了一张纸。", outline: "线索", anchor: "The old bookmark was gone. In its place was paper." });
    });
    it("划词收录只带入原句和译文中的链接文字，并保留相邻译文的换行", () => {
        // 模拟双语剪藏中的行内链接，以及复制后带反斜杠的链接。
        const source = [
            "Mortality was [already declining](https://example.com/report(1937).pdf).",
            "",
            "> [!translation]-",
            "> 死亡率[已在下降](https://example.com/report(1937).pdf)。",
            "",
            "The decline then accelerated.",
            "",
            "> [!translation]-",
            String.raw`> 后来[降幅]\(https\://example.com/decline.pdf)更大。`,
            String.raw`> 另见[补充数据]\(https\://example.com/data.pdf\)。`,
        ].join("\n");
        expect(extractContext(source, "already declining", "", "Mortality was already declining.")).toMatchObject({
            sentence: "Mortality was already declining.\n\nThe decline then accelerated.",
            translation: "死亡率已在下降。\n\n后来降幅更大。\n另见补充数据。",
        });
    });
    it("原文紧随翻译且文件头有空行时按独立段落定位", () => {
        // 与指定双语文章相同的排版：frontmatter 后无空行，翻译前也无空行。
        const source = "\n---\ndate created: today\n---\nThere is **wealth** in a career.\n> [!translation]-\n> 职业中的财富。\n\nAnother career.\n> [!translation]-\n> 另一份职业。";
        expect(extractContext(source, "wealth", "", "There is wealth in a career.")).toMatchObject({ sentence: "There is wealth in a career.\n\nAnother career.", translation: "职业中的财富。\n\n另一份职业。" });
        expect(extractContext(source.replace(/\n/g, "\r\n"), "Another", "").translation).toBe("职业中的财富。\n\n另一份职业。");
        expect(() => extractContext(source, "职业中的财富", "")).toThrow("定位");
    });
    it("多句对话保留完整引号，并优先拼接对应的已有译文", () => {
        const previous = '“No. I want to finish that piece in the morning. Haven\'t decided about the afternoon.”';
        const current = '“I have no classes in the afternoon.”';
        const next = "Tav lifted his head to look at him.";
        const source = `${previous}\n\n> [!translation]-\n> “没有。上午想把那首曲子写完，下午还没想好。”\n\n${current}\n\n> [!translation]-\n> “我下午没有课。”\n\n${next}\n\n> [!translation]-\n> 塔夫抬头看他。`;
        const result = extractContext(source, "classes", "");
        expect(result.sentence).toBe([previous, current, next].join("\n\n"));
        expect(result.translation).toBe('“没有。上午想把那首曲子写完，下午还没想好。”\n\n“我下午没有课。”\n\n塔夫抬头看他。');
        const parsed = parseCards(renderCard(card({ ...result, text: "classes" }), "?"), "?")[0].card;
        expect(parsed.sentence).toBe(result.sentence);
        expect(parsed.translation).toBe(result.translation);
    });
    it("短句跨段补充前后各一句，保留定位锚点", () => {
        const source = "First background. Previous context.\n\nA rare leaf.\n\nNext context. Final background.";
        expect(extractContext(source, "leaf", "主题")).toEqual({ sentence: "Previous context.\n\nA rare leaf.\n\nNext context.", translation: "", outline: "主题", anchor: "A rare leaf." });
    });
    it("前向扩展也保留完整对话，英文直引号同样受保护", () => {
        for (const [open, close] of [["“", "”"], ['"', '"']]) {
            const quote = `${open}No. We should leave. Not today.${close}`;
            expect(extractContext(`A leaf.\n\n${quote}`, "leaf", "").sentence).toBe(`A leaf.\n\n${quote}`);
            expect(extractContext(`${quote}\n\nA leaf.`, "leaf", "").sentence).toBe(`${quote}\n\nA leaf.`);
        }
    });
    it("相邻段落有译文时保留整段英文，避免截句后丢失译文", () => {
        const source = "First. Last.\n\n> [!translation]-\n> 第一。最后。\n\nA leaf.\n\n> [!translation]-\n> 叶子。";
        expect(extractContext(source, "leaf", "")).toMatchObject({ sentence: "First. Last.\n\nA leaf.", translation: "第一。最后。\n\n叶子。" });
    });
    it("前后扩展多句双语段落时保持原文译文逐段对应", () => {
        const before = "He remembered the complaint. Tav had been slicing an apple. All he'd asked was, “Can't they find someone to help you?”";
        const current = "Gale had said he had already put in a request.";
        const after = "A smile slowly spread across Tav's face. He looked up.";
        const source = `${before}\n\n> [!translation]-\n> 他想起抱怨，切着苹果问能否找人帮忙。\n\n${current}\n\n> [!translation]-\n> 盖尔说，已经申请了。\n\n${after}\n\n> [!translation]-\n> 塔夫慢慢笑起来，抬起头。`;
        expect(extractContext(source, "request", "")).toMatchObject({
            sentence: [before, current, after].join("\n\n"),
            translation: "他想起抱怨，切着苹果问能否找人帮忙。\n\n盖尔说，已经申请了。\n\n塔夫慢慢笑起来，抬起头。",
            anchor: current,
        });
    });
    it("分割线附近只补充同一节正文，保留全部已有译文", () => {
        const first = '“Hand it over.”';
        const second = "Gale immediately turned and fetched a stack of papers bristling with bookmarks.";
        const third = "Looking down at it, Tav finally understood the full extent of his delight.";
        for (const rule of ["---", "***", "___", "- - -", " * * * ", "  _ _ _"]) {
            for (const newline of ["\n", "\r\n"]) {
                const source = `Outside before.\n\n${rule}\n\n${first}\n\n> [!translation]-\n> “拿来吧。”\n\n${second}\n\n> [!translation]-\n> 盖尔取来文章。\n\n${third}\n\n> [!translation]-\n> 塔夫明白了。\n\n${rule}\n\nOutside after.`.replace(/\n/g, newline);
                expect(extractContext(source, "Hand", "")).toMatchObject({ sentence: [first, second].join("\n\n"), translation: "“拿来吧。”\n\n盖尔取来文章。" });
                expect(extractContext(source, "delight", "")).toMatchObject({ sentence: [second, third].join("\n\n"), translation: "盖尔取来文章。\n\n塔夫明白了。" });
            }
        }
    });
    it("达到配置阈值不扩展，同段上下文不重复", () => {
        const sentence = "This rare leaf has a very unusual and beautiful shape.";
        expect(extractContext(`Before.\n\n${sentence}\n\nAfter.`, "leaf", "", undefined, { shortSentenceThreshold: 10 }).sentence).toBe(sentence);
        expect(extractContext("Before. A rare leaf. After.", "leaf", "").sentence).toBe("Before. A rare leaf. After.");
    });
    it("不跨标题、代码或普通引用补充上下文", () => {
        for (const barrier of ["## Section", "```text\nHidden context.\n```", "> Quoted context."]) {
            expect(extractContext(`Before.\n\n${barrier}\n\nA rare leaf.\n\n${barrier}\n\nAfter.`, "leaf", "").sentence).toBe("A rare leaf.");
        }
    });
    it("配置前后两句时跨多个段落补足，已有同段句子计入配额", () => {
        const source = "One.\n\nTwo.\n\nA leaf.\n\nThree.\n\nFour.\n\nFive.";
        expect(extractContext(source, "leaf", "", undefined, { contextSentenceCount: 2 }).sentence).toBe("One.\n\nTwo.\n\nA leaf.\n\nThree.\n\nFour.");
        expect(extractContext("Zero. One.\n\nTwo. A leaf. Three.\n\nFour. Five.", "leaf", "", undefined, { contextSentenceCount: 2 }).sentence).toBe("One.\n\nTwo. A leaf. Three.\n\nFour.");
    });
    it("零阈值或零句数关闭扩展，默认十五词严格按少于判断", () => {
        const source = "Before.\n\nA leaf.\n\nAfter.";
        for (const options of [{ shortSentenceThreshold: 0 }, { contextSentenceCount: 0 }]) {
            expect(extractContext(source, "leaf", "", undefined, options).sentence).toBe("A leaf.");
        }
        const sentence = "This leaf has a very unusual shape and a beautiful bright green color today here.";
        expect(extractContext(`Before.\n\n${sentence}\n\nAfter.`, "leaf", "").sentence).toBe(sentence);
        expect(extractContext(`Before.\n\n${sentence}\n\nAfter.`, "leaf", "", undefined, { shortSentenceThreshold: 16 }).sentence).toBe(`Before.\n\n${sentence}\n\nAfter.`);
    });
    it("多句扩展仍在标题处停止，可越过相邻译文并保留分段", () => {
        const source = "Do not include.\n\n## Section\n\nOne.\n\n> [!translation]-\n> 一。\n\nA leaf.\n\n> [!translation]-\n> 叶子。\n\nTwo.\n\n## End\n\nDo not include.";
        expect(extractContext(source, "leaf", "", undefined, { contextSentenceCount: 3 }).sentence).toBe("One.\n\nA leaf.\n\nTwo.");
    });
    it("重复词无法确定目标句时保留原段落", () => {
        expect(extractContext("Outside.\n\nA leaf. Another leaf.\n\nAfter.", "leaf", "").sentence).toBe("A leaf. Another leaf.");
    });
    it("数值实体按浏览器显示的撇号和引号定位", () => {
        expect(extractContext("I&#x27;d build &quot;wealth&quot;.", "I'd", "", 'I\'d build "wealth".').sentence).toBe('I\'d build "wealth".');
    });
    it("标题隔开的中文不错误关联", () => {
        expect(extractContext("Hello world.\n\n## 下节\n\n> [!translation]-\n> 你好", "Hello", "").translation).toBe("");
    });
    it("重复段落拒绝第一次匹配，段落提示可缩小范围", () => {
        // 两个段落都含同词，但上下文不同。
        const source = "A blue bookmark.\n\nAnother blue bookmark.";
        expect(() => extractContext(source, "blue", "")).toThrow("重复");
        expect(extractContext(source, "blue", "", "Another blue bookmark.").sentence).toBe("A blue bookmark.\n\nAnother blue bookmark.");
    });
    it("代码围栏内的正文示例不参与定位，包括更长外层围栏", () => {
        // 四反引号中的三反引号只是示例文本。
        const source = "````markdown\n```ll-outline\nHello\n```\n````\n\nReal Hello.";
        expect(fencedBlocks(source)).toHaveLength(1);
        expect(extractContext(source, "Hello", "").sentence).toBe("Real Hello.");
    });
    it("带链接和强调的段落按可读文本定位", () => {
        expect(extractContext("The **blue** [bookmark](url) is here.", "blue bookmark", "").sentence).toBe("The blue bookmark is here.");
    });
});

describe("原生闪卡与 SR 进度保留", () => {
    it("补充例句有效时保留内容，字段损坏时拒绝读取", () => {
        // 使用两条例句覆盖额外例句的 JSON 解码和类型检查。
        const sentences = [{ text: "In its place was a slip of paper.", trans: "取而代之的是纸条。", origin: "文章" }, { text: "Second.", trans: "第二句。", origin: "文章" }];
        // 仅修改可见的补充例句，不改动隐藏元数据。
        const source = renderCard(card({ sentences }), "?");
        expect(parseCards(source, "?")[0].card.sentences).toEqual(sentences);
        expect(() => parseCards(source.replace('"trans"&#58;"第二句。"', '"trans"&#58;42'), "?")).toThrow("补充例句结构损坏");
    });
    it("对话上下文提取、保存和重新解析均保留分段", () => {
        const sentence = '“I have no classes in the afternoon.”\n\nTav lifted his head to look at him.\n\n“I know.”';
        const translation = "我下午没有课。\n\n塔夫抬起头看着他。\n\n我知道。";
        expect(extractContext(sentence, "lifted", "").sentence).toBe(sentence);
        const value = card({ sentence, translation, sentences: [{ text: sentence, trans: translation, origin: "" }] });
        const rendered = renderCard(value, "?");
        expect(rendered).toContain('afternoon.”<br><br>Tav');
        expect(rendered).toContain('我下午没有课。<br><br>塔夫');
        const parsed = parseCards(rendered, "?")[0].card;
        expect(parsed.sentence).toBe(sentence);
        expect(parsed.translation).toBe(translation);
        expect(parsed.sentences![0].text).toBe(sentence);
        expect(parseCards(renderCard(card({ sentence: "literal <br> text" }), "?"), "?")[0].card.sentence).toBe("literal <br> text");
    });
    it("生成可直接识别的多行问答且答案内没有空行", () => {
        // 大纲和中文是答案正文的一部分，不需要插件特殊渲染。
        const result = renderCard(card(), "?");
        expect(result).toContain("#word\n#### in its place\n?\n取而代之\n<br class=\"ll-card-gap\">\n**原句**");
        expect(result).toContain("**概览**：书签留下线索");
        expect(result).not.toContain("<!--SR:");
        expect(parseCards(result, "?")[0].card).toEqual(card());
    });
    it("新排版没有物理空行，出处及手工修改可往返解析", () => {
        const value = card({ notes: "提示", sentences: [{ text: "In its place was a slip of paper.", trans: "取而代之的是纸条。", origin: "Reading & context" }] });
        const source = renderCard(value, "?", "<!--SR:!2026-10-20,3,250-->");
        const answer = source.split("\n?\n")[1].split("\n\n")[0];
        expect(answer).toContain('<br class="ll-card-gap">');
        expect(answer).toContain('<small class="ll-card-source">出处：Reading &amp; context</small>');
        expect(answer).toContain("**译文**："); expect(answer).toContain("**概览**：");
        const parsed = parseCards(source.replace("**译文**：取而代之的是纸条。", "**译文**：手工修改译文").replace("出处：Reading &amp; context", "出处：手改出处"), "?")[0];
        expect(parsed.card.translation).toBe("手工修改译文"); expect(parsed.card.sentences![0].origin).toBe("手改出处");
        expect(parsed.card.notes).toBe("提示"); expect(parsed.schedule).toBe("<!--SR:!2026-10-20,3,250-->");
    });
    it("旧字段和紧凑排版可读取，保存仅升级目标卡且保留进度", () => {
        const value = card({ sentences: [{ text: "In its place was a slip of paper.", trans: "取而代之的是纸条。", origin: "旧出处" }] });
        const legacy = renderCard(value, "?", "<!--SR:!2026-10-20,3,250-->")
            .replace(/\n<br class="ll-card-gap">(?:<br>)?/g, "")
            .replace("**译文**", "**本文译文（段落）**").replace("**概览**", "**文章概览（收录时）**")
            .replace('<small class="ll-card-source">出处：旧出处</small>', "**例句出处**：旧出处");
        const parsed = parseCards(legacy, "?")[0]; expect(parsed.card).toEqual(value);
        const other = renderCard(card({ id: "card-2", text: "another" }), "?");
        const updated = upsertCard(legacy + "\n\n" + other, parsed.card, "?", "#flashcards");
        expect(updated).toContain(other); expect(updated).not.toContain("**本文译文（段落）**");
        expect(parseCards(updated, "?")[0].schedule).toBe(parsed.schedule);
    });
    it.each(["\n<!--SR:!2026-10-20,3,250-->", " <!--SR:!2026-10-20,3,250-->"])("保留同行或下一行 SR 注释：%s", suffix => {
        // 模拟 SR 在评分后修改答案末尾。
        const source = "# 正文\n\nHello.\n\n" + renderCard(card(), "?").replace("书签留下线索\n\n", `书签留下线索${suffix}\n\n`);
        // 用户只更新释义，SR 到期数据必须保留。
        const updated = upsertCard(source, card({ meaning: "新的语境释义" }), "?", "#flashcards");
        expect(parseCards(updated, "?")[0].schedule).toBe("<!--SR:!2026-10-20,3,250-->");
        expect(updated.startsWith("# 正文\n\nHello.")).toBe(true);
        expect(updated).toContain("新的语境释义");
    });
    it("同文同词重复添加保持原卡 ID，其他正文保持原样", () => {
        // 用户原有 YAML 和段落在追加卡片时不能被整体改写。
        const source = "---\ntags: [reading]\n---\n\n正文。\n";
        // 首次添加只补身份和词句区。
        const once = upsertCard(source, card(), "?", "#flashcards");
        // 第二次来自新表单的随机身份会被旧卡身份替代。
        const twice = upsertCard(once, card({ id: "card-2", expressionId: "expression-2", meaning: "更新" }), "?", "#flashcards");
        expect(parseCards(twice, "?")).toHaveLength(1);
        expect(parseCards(twice, "?")[0].card.id).toBe("card-1");
        expect(twice).toContain("tags: [reading]\n---\n\n正文。");
        expect(twice).toContain('ll-article-id: "article-card-1"');
    });
    it("原文件 frontmatter 前有空行时保存仍复用原 YAML", () => {
        // 双语源文件允许开头存在空行，不应重复插入第二份 YAML。
        const source = "\n---\ntags: [reading]\n---\nThere is wealth.\n> [!translation]-\n> 财富。";
        // 首次保存仅在原 YAML 中补身份字段。
        const result = upsertCard(source, card(), "?", "#flashcards");
        expect(result.match(/^---$/gm)).toHaveLength(2);
        expect(result).toContain("tags: [reading]\n---\nThere is wealth.");
        expect(result.startsWith('\n---\nll-article-id:')).toBe(true);
    });
    it("保留 CRLF 并且手工改释义后重建索引读取新值", () => {
        // Windows 换行不能因一张卡更新改变全篇。
        const source = upsertCard("正文\r\n", card(), "?", "#flashcards").replace("取而代之\r\n", "手工修订\r\n");
        expect(parseCards(source, "?")[0].card.meaning).toBe("手工修订");
        expect(source.replace(/\r\n/g, "")).not.toContain("\n");
    });
    it("损坏或重复的管理区域阻止自动写回", () => {
        // 不能把损坏卡片当作未收录后再追加一张。
        const source = renderCard(card(), "?");
        expect(() => parseCards(source.replace("ll-end:", "broken:"), "?")).toThrow("不完整");
        expect(() => parseCards(source + "\n\n" + source, "?")).toThrow("重复");
    });
    it("示例代码块中的闪卡不进入真实复习索引", () => {
        expect(parseCards("````markdown\n" + renderCard(card(), "?") + "\n````", "?")).toHaveLength(0);
    });
    it("内置卡使用独立协议，SR 不会接管且保留正文手改", () => {
        const output = renderCard(card({ owner: "builtin" }), "?", "<!--SR:!2026-10-26,3,250-->");
        expect(output).not.toContain("\n?\n");
        expect(output).not.toContain("<!--SR:");
        expect(parseCards(output, "?")[0].card.owner).toBe("builtin");
    });
    it("注释终止符和 HTML 内容无法突破元数据边界", () => {
        // 用户笔记中出现箭头或脚本也必须作为文本处理。
        const source = renderCard(card({ notes: "a --> b <script>text</script>" }), "?");
        expect(parseCards(source, "?")).toHaveLength(1);
        expect(source).toContain("\\u002d\\u002d");
        expect(source).not.toContain("<script>");
    });

});

describe("多语言词条身份", () => {
    it("英语法语同形词不合并，法语重音保留", () => {
        expect(expressionKey("en", "chat")).not.toBe(expressionKey("fr", "chat"));
        expect(expressionKey("fr", "été")).not.toBe(expressionKey("fr", "ete"));
        expect(expressionKey("en", "  Blue   BOOK  ")).toBe(expressionKey("en", "blue book"));
    });
    it("UUID 稳定格式且连续生成不重复", () => {
        expect(newId()).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
        expect(newId()).not.toBe(newId());
    });

});

describe("笔记换行往返与旧卡兼容", () => {
    it("保留笔记空行并区分用户输入的字面 HTML", () => {
        // 多行笔记在磁盘使用显式换行，字面标签仍作为安全文本。
        const notes = "第一行\n\n第二行 <br> 与 <script>";
        // 结构化表单与复习读取保持一致，反复保存不压平换行。
        const value = card({ owner: "builtin", notes, noteEntries: [notes] });
        // 同时验证空行没有截断卡片协议。
        const rendered = renderCard(value, "?");
        expect(rendered).toContain("**笔记**：第一行<br><br>第二行 &lt;br&gt; 与 &lt;script&gt;");
        expect(parseCards(rendered, "?")[0].card.notes).toBe(notes);
        expect(parseCards(rendered, "?")[0].card.noteEntries).toEqual([notes]);
        expect(parseCards(renderCard(parseCards(rendered, "?")[0].card, "?"), "?")[0].card.notes).toBe(notes);
    });
    it("旧正文未改时恢复快照换行，手改后不使用旧快照覆盖", () => {
        // 模拟旧版本把空行压成空格，但元数据仍有原始笔记。
        const value = card({ owner: "builtin", notes: "第一行\n\n第二行", noteEntries: ["第一行\n\n第二行"] });
        // 仅修改可见笔记，模拟旧版落盘结构。
        const legacy = renderCard(value, "?").replace("**笔记**：第一行<br><br>第二行", "**笔记**：第一行  第二行");
        expect(parseCards(legacy, "?")[0].card.notes).toBe(value.notes);
        // 当前正文的人工修改必须优先于历史快照。
        const edited = legacy.replace("**笔记**：第一行  第二行", "**笔记**：修改后<br>新内容");
        expect(parseCards(edited, "?")[0].card.notes).toBe("修改后\n新内容");
        expect(parseCards(edited, "?")[0].card.noteEntries).toEqual(["修改后\n新内容"]);
    });
});

describe("可恢复收词持久化", () => {
    it("崩溃后待收词操作仍可枚举，完成标记幂等", async () => {
        // 待处理意图和卡片都随文件持久化。
        const port = memoryPort();
        // 新实例验证数据不只存在旧实例缓存。
        const store = new LearningStore(port, "LearningData");
        // 目标文件由宿主层校验，仓库只保存可重放意图。
        const operation = { id: "operation-1", path: "Article.md", card: card(), separator: "?", deck: "#flashcards", done: false };
        await store.capture(operation);
        expect(await new LearningStore(port, "LearningData").pending()).toHaveLength(1);
        await store.capture({ ...operation, done: true });
        expect(await store.pending()).toHaveLength(0);
    });
});
