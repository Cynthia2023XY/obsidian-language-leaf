import { fencedBlocks, articleBody, extractContext, plainText, stripInlineLinks } from "./article";
import type { ContextOptions } from "./article";
import type { ArticleContext } from "./domain";
import type { ReadingBlock, ReadingBlockKind } from "./reading-block";

/** Markdown 文本块及其所属结构范围 */
export interface SourceBlock {
    /** 用于与渲染类型交叉校验 */
    kind: ReadingBlockKind;
    /** 块展示内容，不带 Markdown 结构标记 */
    text: string;
    /** 原文起始行，仅作为线索，最终仍需文本校验 */
    from: number;
    /** 原文结束行 */
    to: number;
    /** 此块明确邻接的完整译文 */
    translation: string;
    /** 列表所属层级；普通块为零 */
    indent: number;
}
/** 有限规范化只用于比较，不将其下标直接用于原文切片 */
export function matchText(value: string): string { return value.normalize("NFC").replace(/\s+/g, " ").trim(); }
/** 将当前结构内部 Markdown 转为可读文本，转义字符不误删 */
export function visibleMarkdown(value: string): string {
    // 暂存转义标点，避免强调清理删掉正文中的星号和下划线。
    const escaped: string[] = [];
    // 占位符只作用于转换过程，不保存到资料。
    const protectedText = value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, (_all, char: string) => { escaped.push(char); return `\uE000${escaped.length - 1}\uE001`; });
    return plainText(protectedText).replace(/\uE000(\d+)\uE001/g, (_all, index: string) => escaped[Number(index)]);
}
/** 引用行的缩进和文字，供引文和 callout 断行使用 */
const quoteLine = /^( *)>[ \t]?(.*)$/;
/** 标记 callout 类型和所属引用层级 */
const calloutHeader = /^( *)>[ \t]*\[!([\w-]+)\][^\r\n]*$/i;
/** 找到同层引用组的最后一行，遇到物理空行或不同缩进时结束 */
function quoteEnd(lines: string[], start: number, indent: number): number {
    // 跟踪已读取的最后一行，保留原文件行号。
    let end = start;
    while (lines[end + 1]?.match(quoteLine)?.[1].length === indent) end++;
    return end;
}
/** 保守识别段落、标题、列表、普通引文和完整译文块 */
export function sourceBlocks(source: string): SourceBlock[] {
    // 屏蔽代码和学习卡片，同时保留原始行号。
    const lines = articleBody(source).split(/\r?\n/);
    // 被屏蔽代码仍构成结构屏障，不能跨代码关联到后面的译文。
    for (const fence of fencedBlocks(source)) lines[source.slice(0, fence.from).split(/\r?\n/).length - 1] = "<!-- ll-context-boundary -->";
    // 已识别且可定位的来源块。
    const blocks: SourceBlock[] = [];
    // 当前列表层级栈，存储正文列而非猜测固定四空格。
    const lists: Array<{ indent: number; body: number }> = [];
    // 当前可继续补充的文本块。
    let current: SourceBlock | undefined;
    // 邻接译文只能接到上一个合法块。
    let adjacent: SourceBlock | undefined;
    for (let index = 0; index < lines.length; index++) {
        // 每行保留缩进，列表归属和译文配对都依赖它。
        const line = lines[index];
        if (!line.trim()) { current = undefined; continue; }
        // 当前物理缩进用于判断译文是否仍位于列表项内。
        const indent = line.match(/^ */)![0].length;
        // Callout 始终排除在可查词正文之外，译文只作为邻接原文的上下文。
        const callout = line.match(calloutHeader);
        if (callout) {
            // 连续引用行组成同一个 callout，包括以引用标记保留的空行。
            const end = quoteEnd(lines, index, indent);
            // 只有同层级邻接，或者缩进在列表项内才允许配对。
            const target = adjacent && (adjacent.kind === "list" ? indent > adjacent.indent : indent === adjacent.indent) ? adjacent : undefined;
            if (callout[2].toLowerCase() === "translation" && target) {
                target.translation = lines.slice(index + 1, end + 1).map(line => stripInlineLinks(line.match(quoteLine)![2])).join("\n").trim();
            }
            index = end;
            current = undefined; adjacent = undefined; continue;
        }
        // 普通引文使用独立类型，内嵌列表、代码、标题和嵌套引文形成配对屏障。
        const quote = line.match(quoteLine);
        if (quote && /^\s*(?:>|`{3,}|~{3,}|[-+*]\s|\d+[.)]\s|#{1,6}\s|!\[|<|\||[-*_]{3,}\s*$)/.test(quote[2])) {
            index = quoteEnd(lines, index, indent);
            current = undefined; adjacent = undefined; continue;
        }
        if (quote && !quote[2].trim()) { current = undefined; continue; }
        // 标题、列表标记由结构识别去除，正文里的数字和反斜杠保留。
        const heading = line.match(/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/);
        // 捕获任务列表并去掉复选框装饰。
        const list = line.match(/^( *)(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
        if (list) {
            while (lists.length && lists[lists.length - 1].indent >= indent) lists.pop();
            lists.push({ indent, body: line.length - list[2].length });
        } else if (lists.length && indent < lists[lists.length - 1].body) {
            while (lists.length && indent < lists[lists.length - 1].body) lists.pop();
        }
        // 代码、图片、HTML、表格和分隔线均阻断自动译文配对。
        if (/^\s*(?:!\[|<|\||[-*_]{3,}\s*$)/.test(line)) { current = undefined; adjacent = undefined; continue; }
        // 列表内空行后的新段落仍只属于最近的当前层级。
        const kind: ReadingBlockKind = quote ? "quote" : heading ? "heading" : list || lists.length ? "list" : "paragraph";
        // 每行展示文字只清理已识别的结构标记。
        const text = visibleMarkdown(quote?.[2] ?? heading?.[1] ?? list?.[2] ?? line.trim());
        if (current && !heading && !list && current.kind === kind && (kind !== "quote" || current.indent === indent)) { current.text += "\n" + text; current.to = index; }
        else { current = { kind, text, from: index, to: index, indent: kind === "list" && !list ? lists[lists.length - 1].indent : indent, translation: "" }; blocks.push(current); }
        adjacent = current;
        if (heading) current = undefined;
    }
    return blocks;
}
/** 编辑器选区和当时的笔记快照，偏移包含原始 Markdown 字符。 */
export interface EditorSelection {
    source: string;
    from: number;
    to: number;
}

/** 判断编辑器选区是否触及译文引用行，禁止将译文降级成可收录快照 */
export function editorSelectionTouchesTranslation({ source, from, to }: EditorSelection): boolean {
    // 按编辑器的物理行号判断，保留未保存内容和换行位置。
    const first = source.slice(0, from).split("\n").length - 1;
    // 终点落在下一行行首时不算选中该行。
    const last = source.slice(0, Math.max(from, to - 1)).split("\n").length - 1;
    // CRLF 和 LF 产生同一组行号。
    const lines = source.split(/\r?\n/);
    for (let index = 0; index <= last; index++) {
        // 译文开头可能位于选区之前。
        const header = lines[index]?.match(calloutHeader);
        if (!header) continue;
        // 只检查这一组引用行，普通引文和其他 callout 保持原有查词行为。
        const end = quoteEnd(lines, index, header[1].length);
        if (header[2].toLowerCase() === "translation" && end >= first) return true;
        index = end;
    }
    return false;
}

/** 按编辑器行号绑定正文块，跨块或无法确认时由调用方保留选中文字。 */
export function locateEditorContext(selection: EditorSelection, selected: string, outline: string, options: Partial<ContextOptions>): ArticleContext | undefined {
    const { source, from, to } = selection;
    if (from < 0 || to > source.length || from >= to) return undefined;
    const raw = source.slice(from, to);
    if (raw.trim() !== selected) return undefined;
    const firstLine = source.slice(0, from + raw.length - raw.trimStart().length).split("\n").length - 1;
    const lastLine = source.slice(0, from + raw.trimEnd().length).split("\n").length - 1;
    const blocks = sourceBlocks(source);
    const current = blocks.find(block => block.from <= firstLine && block.to >= lastLine);
    const visible = matchText(visibleMarkdown(selected));
    if (!current || !visible || !matchText(current.text).includes(visible)) return undefined;

    // 重复段落有准确出处，但不能交给按文本匹配的短句扩展挑选。
    if (current.kind === "paragraph" && blocks.filter(block => block.kind === "paragraph" && matchText(block.text) === matchText(current.text)).length === 1) {
        try {
            return extractContext(source, selected, outline, current.text, options);
        } catch {
            // 已按位置确认段落，保留它和自己的译文。
        }
    }
    return { sentence: current.text, translation: current.translation, outline, anchor: current.text };
}
/** 渲染区域的章节信息按查询时读取，缓存落后时必须由文字校验拒绝 */
const sections = new WeakMap<HTMLElement, () => { lineStart: number; lineEnd: number } | null>();
/** 宿主后处理器只建立临时关联，不给笔记添加标记 */
export function bindSourceSection(root: HTMLElement, section: () => { lineStart: number; lineEnd: number } | null): void { sections.set(root, section); }
/** 在来源范围内匹配当前块，不对同名词做全局猜测 */
export function locateReadingContext(source: string, selected: string, block: ReadingBlock, outline: string, options: Partial<ContextOptions>): ArticleContext {
    // 从当前元素向上找到宿主渲染区。
    let element: HTMLElement | null = block.element;
    // 没有章节信息时只允许全篇唯一的结构化文本匹配。
    let section: { lineStart: number; lineEnd: number } | null = null;
    while (element) { if (sections.has(element)) { section = sections.get(element)!(); break; } element = element.parentElement; }
    // 类型、范围、完整块文字必须全部相符。
    const candidates = sourceBlocks(source).filter(item => item.kind === block.kind && matchText(item.text) === matchText(block.text) && (!section || item.from >= section.lineStart && item.to <= section.lineEnd));
    if (candidates.length !== 1 || !matchText(block.text.slice(block.start, block.end)).includes(matchText(selected))) throw new Error("来源位置未确认，当前使用可见文本快照，可手工编辑语境");
    // 标题、列表和引文保持当前块，只有普通正文允许扩展。
    const current = candidates[0];
    if (block.kind !== "paragraph") return { sentence: current.text, translation: current.translation, outline, anchor: current.text };
    try {
        // 普通段落继续复用既有短句扩展规则，失败时保留已确认块。
        return extractContext(source, selected, outline, block.text, options);
    } catch { return { sentence: current.text, translation: current.translation, outline, anchor: current.text }; }
}
