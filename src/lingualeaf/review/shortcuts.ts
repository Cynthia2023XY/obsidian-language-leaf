import { Platform } from "obsidian";
import type { App, Hotkey, KeymapContext } from "obsidian";
import { GRADES } from "./engine";
import type { ReviewRating } from "./engine";

/** 一次按键在当前卡片阶段执行的操作 */
export type ReviewAction = "reveal" | ReviewRating;

/** Obsidian 快捷键配置中也可能以物理键代码表示主键 */
type StoredHotkey = Hotkey & { code?: string };

/** 复用 Obsidian 当前窗口已加载的快捷键配置，只读取复习命令的绑定 */
type AppWithHotkeyReader = App & {
    hotkeyManager?: { getHotkeys: (commandId: string) => StoredHotkey[] | undefined };
};

/** 命令、默认按键和卡片阶段共用同一组定义 */
export const REVIEW_COMMANDS = [
    { action: "reveal", id: "review-reveal-answer", name: "复习：显示答案", keys: [" "] },
    ...GRADES.map(grade => ({
        action: grade.rating,
        id: `review-grade-${grade.rating}`,
        name: `复习：${grade.label}`,
        keys: [grade.key, grade.leftKey],
    })),
] as const;

/** 将面板专属裸键转换成与原生自定义快捷键一致的数据结构 */
function defaultReviewHotkeys(keys: readonly string[]): StoredHotkey[] {
    return keys.map((key): StoredHotkey => ({ modifiers: [], key }));
}

/** 读取用户为各复习命令保存的绑定，并合并仅在答案侧生效的空格选项 */
export function reviewBindings(app: App, pluginId: string, spaceRating: ReviewRating | 0) {
    // Obsidian 的公开 API 可以注册命令，但没有读取自定义绑定的接口。
    const reader = (app as AppWithHotkeyReader).hotkeyManager;
    return REVIEW_COMMANDS.map(command => {
        // 用户清空的绑定是空数组，只有从未自定义过时才使用默认键。
        const configured = reader?.getHotkeys(`${pluginId}:${command.id}`);
        // 空格评分只影响当前设备，不会写入学习库。
        const hotkeys = configured ?? defaultReviewHotkeys(command.keys);
        return {
            action: command.action,
            hotkeys: spaceRating === command.action ? [...hotkeys, ...defaultReviewHotkeys([" "])] : hotkeys,
        };
    });
}

/** 按宿主的修饰键和键位规则匹配设置中的快捷键 */
function matchesHotkey(hotkey: StoredHotkey, event: KeyboardEvent, context?: KeymapContext): boolean {
    // 旧版设置可能保存 KeyW 这类代码，原生匹配将其归一化为 W。
    const key = (hotkey.code ?? hotkey.key).replace(/^Key([A-Z])$/, "$1").toLowerCase();
    if (key !== event.key.toLowerCase() && key !== context?.vkey.toLowerCase()
        && !((key === " " || key === "space") && event.code === "Space")) return false;
    // Mod 随系统映射为 Cmd 或 Ctrl，且当前按下的所有修饰键都必须匹配。
    const modifiers = new Set(hotkey.modifiers.map(modifier => modifier === "Mod" ? Platform.isMacOS ? "Meta" : "Ctrl" : modifier));
    return modifiers.has("Meta") === event.metaKey && modifiers.has("Ctrl") === event.ctrlKey
        && modifiers.has("Alt") === event.altKey && modifiers.has("Shift") === event.shiftKey;
}

/** 只匹配当前阶段，多个评分命中同一个键时保留卡片等待用户选择 */
export function reviewKey(event: KeyboardEvent, revealed: boolean, bindings: ReturnType<typeof reviewBindings>, context?: KeymapContext): ReviewAction | undefined {
    // 输入法、编辑字段和原生可按键控件优先处理自己的按键。
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
        || target?.closest?.("input,textarea,select,button,a[href],summary,[contenteditable]:not([contenteditable='false'])")) return undefined;
    // 翻面后只检查评分绑定，因此翻面键可以与任一评分键相同。
    const matches = bindings.filter(binding => (binding.action !== "reveal") === revealed
        && binding.hotkeys.some(hotkey => matchesHotkey(hotkey, event, context)));
    return matches.length === 1 ? matches[0].action : undefined;
}

/** 为读屏软件提供当前操作的实际绑定，按钮只显示操作文案 */
export function reviewAriaShortcuts(action: ReviewAction, bindings: ReturnType<typeof reviewBindings>): string {
    // 同一评分可能同时绑定默认键和用户指定的空格键。
    const accessible = new Set<string>();
    for (const hotkey of bindings.find(binding => binding.action === action)?.hotkeys ?? []) {
        // 将宿主的修饰键转换为辅助技术识别的名称。
        const modifiers = hotkey.modifiers.map(modifier => modifier === "Mod" ? Platform.isMacOS ? "Meta" : "Ctrl" : modifier);
        // 兼容按物理键码保存的字母和空格。
        const key = (hotkey.code ?? hotkey.key).replace(/^Key([A-Z])$/, "$1");
        accessible.add([...modifiers.map(modifier => modifier === "Ctrl" ? "Control" : modifier), key === " " ? "Space" : key].join("+"));
    }
    return [...accessible].join(" ");
}
