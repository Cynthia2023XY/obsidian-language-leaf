import { describe, expect, it } from "vitest";
import { basicMeaning, lookupMeaning } from "./meaning";

describe("有道简明释义填入学习面板", () => {
    it("提取截图所示的简明词义，去掉词性、领域标签和词形提示", () => {
        // 词形提示在简明释义列表之外，不能一并填入。
        const html = "<ul><li>n.（基医）<b>病原体</b>，病原菌，致病菌</li></ul><p>[ 复数 pathogens ]</p>";
        expect(basicMeaning(html)).toBe("病原体，病原菌，致病菌");
    });
    it.each(["；", ";"])("遇到 %s 只保留第一组义项，组内逗号照常保留", separator => {
        // 模拟 scourge 的两条词性释义和列表外的词形说明。
        const html = `<ul><li>n. 灾祸，祸患，苦难的根源${separator}鞭子，鞭笞刑具</li><li>v. 折磨，使遭殃，蹂躏；鞭打，鞭笞</li></ul><p>[ 复数 scourges ]</p>`;
        expect(basicMeaning(html)).toBe("灾祸，祸患，苦难的根源");
    });
    it("跳过无有效内容的列表项，取第一条有效释义", () => {
        expect(basicMeaning("<ul><li> </li><li>n.（基医）</li><li>adj.\n初始的</li><li>n. 开端</li></ul>")).toBe("初始的");
    });
    it("无简明词义时不自动填入提示语", () => {
        expect(basicMeaning(undefined)).toBe("");
        expect(basicMeaning("<p>暂无结果</p>")).toBe("");
    });
});

describe("自动填充的机器译文兜底", () => {
    it("只有机器译文时取译文正文，跳过英文原文和页面说明", () => {
        // 复用截图中有道返回的原文、译文和末尾说明结构。
        const translation = "<p>Mediterranean Regions</p><p>地中海地区</p><p>以上为机器翻译结果，长、整句建议使用 <a>人工翻译</a>。</p>";
        expect(lookupMeaning(undefined, translation)).toBe("地中海地区");
    });
    it("有词典释义时仍优先选第一组词义", () => {
        expect(lookupMeaning("<ul><li>n. 灾祸；鞭子</li></ul>", "<p>scourge</p><p>鞭打</p>")).toBe("灾祸");
    });
    it("机器译文缺失或为空时保持空白", () => {
        expect(lookupMeaning(undefined, "<p>Mediterranean Regions</p>")).toBe("");
        expect(lookupMeaning(undefined, "<p>Mediterranean Regions</p><p>&nbsp;</p>")).toBe("");
    });
});
