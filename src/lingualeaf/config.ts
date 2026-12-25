import { contextOptions } from "./article";
import type { LeafSettings } from "./host";
import type { ReviewRating } from "./review/engine";

/** 仅保留当前原生学习流程所需的配置 */
export interface LeafPluginSettings {
    /** 原文语言、划词和 SR 格式配置 */
    learning: LeafSettings;
    /** 语叶统一使用内置复习，旧引擎字段读取后归一化 */
    review: { engine: "builtin"; newLimit: number; retention: number; layout: "focus" | "context" };
    /** 复习答案展开后按空格提交的评分，0 表示不评分 */
    reviewSpaceRating: 0 | ReviewRating;
    /** 查词后自动播放发音 */
    auto_pron: boolean;
    speech: { enabled: boolean; voice: string };
    /** SR 卡片展示时自动发音 */
    review_auto_pron: boolean;
    /** 有道发音口音，0 美式、1 英式 */
    review_prons: "0" | "1";
    /** 没有已有译文时允许查询段落翻译 */
    use_machine_trans: boolean;
    /** 将有道查词结果的简明释义填入空白学习表单 */
    autoFillMeaning: boolean;
    /** 词典开关与固定的展示顺序 */
    dictionaries: Record<string, { enable: boolean; priority: number }>;
}

/** 从已保存设置中只读取受支持字段，不启动旧数据库或服务器 */
export function readSettings(value: unknown): LeafPluginSettings {
    // 当前格式独立于旧插件配置，未知字段不会进入运行设置。
    const data = value && typeof value === "object" ? value as Partial<LeafPluginSettings> : {};
    // 仅接受当前支持的两种学习语言。
    const learning = data.learning || {} as Partial<LeafSettings>;
    // 保留词典原来的组件与展示顺序，不引入服务端配置。
    const dictionaries: LeafPluginSettings["dictionaries"] = {};
    for (const [index, id] of ["youdao", "cambridge", "jukuu", "hjdict", "deepl"].entries()) {
        dictionaries[id] = { enable: typeof data.dictionaries?.[id]?.enable === "boolean" ? data.dictionaries[id].enable : true, priority: index + 1 };
    }
    // 未设置时沿用只用空格揭晓答案的行为。
    const spaceRating = data.reviewSpaceRating;
    return { reviewSpaceRating: spaceRating === 1 || spaceRating === 2 || spaceRating === 3 || spaceRating === 4 ? spaceRating : 0, review: { layout: data.review?.layout === "focus" ? "focus" : "context", engine: "builtin", newLimit: Number.isInteger(data.review?.newLimit) ? Math.max(10, Math.min(200, data.review!.newLimit)) : 100, retention: typeof data.review?.retention === "number" && data.review.retention >= .7 && data.review.retention <= .97 ? data.review.retention : .9 }, learning: { ...contextOptions(learning), language: ["en", "fr"].includes(learning.language) ? learning.language : "en",
        autoQuerySelection: learning.autoQuerySelection === true,
        modifier: ["shiftKey", "ctrlKey", "altKey", "metaKey"].includes(learning.modifier) ? learning.modifier : "shiftKey",
        deck: typeof learning.deck === "string" && /^#[\p{L}\p{N}_/-]+$/u.test(learning.deck) ? learning.deck : "#flashcards",
        separator: typeof learning.separator === "string" && learning.separator.trim() && !/[\r\n<>]/.test(learning.separator) ? learning.separator : "?",
        ...(["vault", "external"].includes(learning.libraryMode) ? { libraryMode: learning.libraryMode } : {}),
        libraryPath: typeof learning.libraryPath === "string" ? learning.libraryPath : "",
        ...(typeof learning.libraryId === "string" && learning.libraryId ? { libraryId: learning.libraryId } : {}),
        vaultId: typeof learning.vaultId === "string" ? learning.vaultId : "",
        dataFolder: "LinguaLeafData" },
        speech: { enabled: data.speech?.enabled !== false, voice: typeof data.speech?.voice === "string" ? data.speech.voice : "" },
        auto_pron: data.auto_pron !== false, review_auto_pron: data.review_auto_pron !== false,
        review_prons: data.review_prons === "1" ? "1" : "0", use_machine_trans: data.use_machine_trans !== false,
        autoFillMeaning: data.autoFillMeaning === true, dictionaries };
}
