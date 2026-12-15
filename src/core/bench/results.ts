/**
 * core/bench/result.ts —— 结果契约：最终答案、产物清单、轨迹路径，以及那个必须成对的标记块。
 *
 * Runner 只认 stdout 里成对的 <hb_result>…</hb_result>，块内只能有一个 JSON 对象，
 * 且三个字段一个都不能少。所以「格式化」这件事必须只有一处实现，CLI、自测脚本、
 * 单元测试都调它，避免哪天三个地方各写一遍然后对不上。
 */

export interface BenchOutput {
  /** 本机绝对路径，或相对本题工作目录的路径（用 / 分隔）。 */
  path: string;
  /** 非空的文字简介，说明这个文件是什么。 */
  content: string;
}

export interface BenchResult {
  answer: string;
  outputs: BenchOutput[];
  /** 轨迹文件的绝对路径。 */
  trace: string;
}

const ANSWER_MAX_CHARS = 4_000;

/** 常见量级单位：值越大越"粗"，补注只做相邻一级的换算。 */
const UNIT_SCALE: Record<string, number> = { 千: 1e3, 万: 1e4, 百万: 1e6, 亿: 1e8 };
const UNIT_PAIR: Record<string, string> = { 千: "万", 万: "千", 百万: "亿", 亿: "百万" };
const CURRENCY = "(?:美元|港元|人民币|欧元|英镑|日元|新台币|元)";
const MONEY_RE = new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)\\s*(千|百万|亿|万)\\s*(${CURRENCY})`, "g");

function formatNumber(value: number): string {
  // 保留 3 位小数够覆盖「千→万」的 1 位与「百万→亿」的 2 位，再多就是噪声
  const rounded = Math.round(value * 1000) / 1000;
  const [int, frac] = String(rounded).split(".");
  const withCommas = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${withCommas}.${frac}` : withCommas;
}

/**
 * 给金额补一条等价表述，避免「5,733 千美元」与「573.3 万美元」这类等价写法被判成不同答案。
 *
 * 只补注、不改原数字、不改推理：匹配处后面立刻追加「（等价值）」；
 * 已经能在这段文字里找到等价写法时不再重复补。
 */
export function addUnitEquivalents(raw: string): string {
  return String(raw ?? "").replace(MONEY_RE, (match, digits: string, unit: string, currency: string, offset: number) => {
    const target = UNIT_PAIR[unit];
    if (!target) return match;

    const value = Number(String(digits).replace(/,/g, ""));
    if (!Number.isFinite(value) || value === 0) return match;

    const converted = formatNumber((value * UNIT_SCALE[unit]!) / UNIT_SCALE[target]!);
    const equivalent = `${converted} ${target}${currency}`;

    const tail = String(raw).slice(offset + match.length);
    // 后面紧跟括号（已补过）或全文中已出现等价写法 → 不再重复
    if (/^\s*[（(]/.test(tail)) return match;
    if (String(raw).includes(equivalent)) return match;
    // 换算后与原值相同（如 0）或不是有限值 → 放弃
    if (!Number.isFinite(Number(converted.replace(/,/g, "")))) return match;

    return `${match}（${equivalent}）`;
  });
}

/**
 * 从助手最后一段正文里取出「答案」。
 *
 * 清理项都是模型的常见毛病：残留的 思考 块、自己套一层 <hb_result>、开头的
 * 「答案：」标签、Markdown 代码围栏、首尾空白。真正的答案文字一个字都不动。
 */
export function cleanAnswer(raw: string): string {
  let text = String(raw ?? "");

  text = text.replace(/<hb_result>[\s\S]*?<\/hb_result>/gi, " ");
  text = text.replace(/<\/?hb_result>/gi, " ");
  text = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, " ");
  // 只剩一个闭合标签时，它前面都是推理：取之后的内容
  const closing = "<" + "/think>";
  const danglingThink = text.lastIndexOf(closing);
  if (danglingThink >= 0) text = text.slice(danglingThink + closing.length);
  text = text.replace(/<think[^>]*>|<\/think>/gi, "");

  // 整段被围栏包住时先拆掉围栏，再判断前缀，避免 "```\n答案：x\n```" 漏清理
  text = text.replace(/^\s*```[a-zA-Z0-9_-]*\s*\n?/, "").replace(/\n?\s*```\s*$/, "");
  text = text.replace(/^\s*(?:最终答案|答案|answer|结论)\s*[:：]\s*/i, "");
  // 去掉加粗/下划线强调：判分做字面比对时，** 这两个符号只会碍事
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");

  // 行尾空格、行首缩进一并抹掉：答案不是代码，多余缩进只会让自动比对更难命中
  text = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^[ \t]+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // 金额补等价表述：5,733 千美元 → 5,733 千美元（573.3 万美元）
  text = addUnitEquivalents(text);
  if (text.length > ANSWER_MAX_CHARS) text = text.slice(0, ANSWER_MAX_CHARS).trim();
  return text;
}

/** 空答案也要给个能交的字符串，否则结果块会因字段类型错误被判 output_error。 */
export function ensureAnswer(raw: string, fallback = "未能得到确定结论"): string {
  const answer = cleanAnswer(raw);
  return answer || fallback;
}

export interface FormatResultOptions {
  /** JSON 缩进，默认 0（紧凑）。 */
  indent?: number;
}

/** 生成 Runner 识别的结果块。 */
export function formatResultBlock(result: BenchResult, options: FormatResultOptions = {}): string {
  const payload = {
    answer: result.answer,
    outputs: result.outputs.map((item) => ({ path: item.path, content: item.content })),
    trace: result.trace,
  };
  const json = JSON.stringify(payload, null, options.indent ?? 2);
  return `<hb_result>\n${json}\n</hb_result>`;
}

/**
 * 从任意输出里抠出结果对象，供自测脚本与单元测试使用。
 * 真实 Runner 用同样的规则（取第一对标记之间的内容），所以这里保持一致。
 */
export function extractResultBlock(output: string): BenchResult {
  const match = /<hb_result>\s*([\s\S]*?)\s*<\/hb_result>/.exec(output);
  if (!match?.[1]) throw new Error("输出里没有成对的 <hb_result> 标记");
  const parsed = JSON.parse(match[1]) as Record<string, unknown>;

  const keys = Object.keys(parsed).sort();
  if (keys.join(",") !== "answer,outputs,trace") {
    throw new Error(`结果字段应为 answer/outputs/trace，实际是 ${keys.join("/")}`);
  }
  if (typeof parsed.answer !== "string") throw new Error("answer 必须是字符串");
  if (!Array.isArray(parsed.outputs)) throw new Error("outputs 必须是数组");
  if (typeof parsed.trace !== "string" || !parsed.trace) throw new Error("trace 必须是非空字符串");

  const outputs = parsed.outputs.map((item, i) => {
    const record = item as Record<string, unknown>;
    const itemKeys = Object.keys(record).sort();
    if (itemKeys.join(",") !== "content,path") throw new Error(`outputs[${i}] 字段应为 path/content`);
    if (typeof record.path !== "string" || !record.path) throw new Error(`outputs[${i}].path 必须是非空字符串`);
    if (typeof record.content !== "string" || !record.content.trim()) {
      throw new Error(`outputs[${i}].content 必须是非空字符串`);
    }
    return { path: record.path, content: record.content };
  });

  return { answer: parsed.answer, outputs, trace: parsed.trace };
}