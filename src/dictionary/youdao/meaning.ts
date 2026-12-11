/** 提取有道简明释义的第一组，保留组内并列的近义词 */
export function basicMeaning(html: string | undefined): string {
    if (!html) return "";
    // 解析词典已抓取的简明释义片段，只读取纯文本。
    const document = new DOMParser().parseFromString(html, "text/html");
    // 基本释义以列表列出，词形变化等旁支内容在列表之外。
    for (const item of document.querySelectorAll("ul > li")) {
        // 去掉词性和前置领域标签，再按中英文分号划分义项。
        const text = (item.textContent || "").replace(/\s+/g, " ").trim()
            .replace(/^(?:(?:n|v|vi|vt|adj|adv|pron|prep|conj|interj|int|det|num|art|aux|abbr|phr|phrase)\.\s*)+/i, "")
            .replace(/^(?:\([^()]+\)|（[^（）]+）|\[[^\]]+\]|\u3010[^\u3011]+\u3011)\s*/u, "");
        // 跳过没有词义的列表项，逗号连接的近义词保留在同一组。
        const firstMeaning = text.split(/[；;]/, 1)[0].trim();
        if (firstMeaning) return firstMeaning;
    }
    return "";
}
import { translationText } from "../../lingualeaf/translation";

/** 收录优先用首组词典释义，缺失时复用同一次查词的机器译文 */
export function lookupMeaning(basic: string | undefined, translation: string | undefined): string {
    return basicMeaning(basic) || (translation ? translationText(translation).replace(/\s+/g, " ").trim() : "");
}
