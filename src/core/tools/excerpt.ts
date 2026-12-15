/**
 * 从长文里挑出「值得返回」的片段。
 *
 * 旧行为是直接截前 maxChars 字符，文档中段的关键表格/段落会被整个丢掉。
 * 这里按段落打分：命中 focus 关键词的段落优先保留，再用开头和结尾补足预算，
 * 总长度仍然受 maxChars 约束（token 不会因为换算法而变多）。
 */
export interface Excerpt {
  text: string;
  /** 命中片段的段号（从 1 开始），用于在提示里告诉模型"命中在哪"。 */
  hitParagraphs: number[];
  returnedChars: number;
}

const HEAD_RATIO = 0.15;
const HIT_RATIO = 0.7;
const MIN_HEAD = 200;

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function normalizeKeywords(focus: readonly string[]): string[] {
  return focus
    .map((word) => word.trim().toLowerCase())
    .filter((word) => word.length >= 2)
    .slice(0, 12);
}

/** 按焦点关键词挑片段；没命中时退化为「开头 + 结尾」。 */
export function clipWithFocus(text: string, focus: readonly string[], maxChars: number): Excerpt | undefined {
  if (text.length <= maxChars) return undefined;

  const keywords = normalizeKeywords(focus);
  const paragraphs = paragraphsOf(text);
  const hits: { index: number; body: string }[] = [];
  if (keywords.length > 0) {
    paragraphs.forEach((body, index) => {
      const lowered = body.toLowerCase();
      if (keywords.some((word) => lowered.includes(word))) hits.push({ index: index + 1, body });
    });
  }

  const headBudget = Math.max(MIN_HEAD, Math.floor(maxChars * HEAD_RATIO));
  const head = text.slice(0, headBudget);
  const hitBudget = Math.floor(maxChars * HIT_RATIO);

  const kept: { index: number; body: string }[] = [];
  let used = 0;
  for (const hit of hits) {
    const cost = Math.min(hit.body.length, hitBudget - used);
    if (cost <= 0) break;
    kept.push({ index: hit.index, body: hit.body.slice(0, cost) });
    used += cost;
    if (used >= hitBudget) break;
  }

  const tailBudget = Math.max(0, maxChars - headBudget - used - 8);
  const tail = tailBudget > 0 ? text.slice(-tailBudget) : "";

  const parts = [head];
  for (const hit of kept) parts.push(hit.body);
  if (tail) parts.push(tail);

  let out = parts.join("\n…\n");
  if (out.length > maxChars) out = out.slice(0, maxChars);

  return {
    text: out,
    hitParagraphs: kept.map((hit) => hit.index),
    returnedChars: out.length,
  };
}

/** 给模型看的截断说明：说清保留了哪些片段、还有多少没返回。 */
export function focusNotice(originalChars: number, excerpt: Excerpt): string {
  const hitText =
    excerpt.hitParagraphs.length > 0
      ? `命中段 ${excerpt.hitParagraphs.length} 处（第 ${excerpt.hitParagraphs.slice(0, 6).join("、")} 段）`
      : "未命中关键词，仅保留开头与结尾";
  return (
    `[截断] 原文共 ${originalChars} 字符，已保留 ${hitText} + 开头/结尾。` +
    `本次返回 ${excerpt.returnedChars} 字符，未返回 ${Math.max(0, originalChars - excerpt.returnedChars)} 字符。` +
    "若关键信息仍缺失：把 max_chars 调大重抓同一 URL，或换来源；不要凭记忆补全。"
  );
}
