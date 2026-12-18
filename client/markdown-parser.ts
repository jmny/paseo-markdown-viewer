// A small, dependency-free markdown parser producing a block tree for read-only rendering.
// It covers the everyday subset: headings, paragraphs, lists (incl. task boxes), fenced code,
// block quotes, tables, rules, YAML frontmatter, and inline emphasis / code / links / wikilinks.

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "wikilink"; text: string };

export type ListItem = { depth: number; checked: boolean | null; children: Inline[] };

export type Block =
  | { kind: "frontmatter"; lines: string[] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "code"; language: string; text: string }
  | { kind: "quote"; children: Block[] }
  | { kind: "list"; ordered: boolean; items: ListItem[] }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" };

// The parser works on a cursor into one array of lines and pushes into result arrays, so a
// document costs linear time and constant stack, whatever its size (files go up to 2 MB).
type Step = { block: Block | null; next: number };

// Block quotes nested deeper than this are shown as text: each level is a nested view to render.
const MAX_QUOTE_DEPTH = 16;
// Paragraphs, headings and cells longer than this are shown without inline formatting, so the
// inline pattern's backtracking cannot stall the app on a pathological line.
const MAX_INLINE_CHARS = 20_000;

// ---------------------------------------------------------------------------
// Document

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const { frontmatter, bodyStart } = splitFrontmatter(lines);
  const blocks = parseBlocks(lines, bodyStart, 0);
  return frontmatter ? [frontmatter, ...blocks] : blocks;
}

function splitFrontmatter(lines: string[]): { frontmatter: Block | null; bodyStart: number } {
  if (lines[0] !== "---") return { frontmatter: null, bodyStart: 0 };
  const end = lines.findIndex((line, index) => index > 0 && line === "---");
  if (end === -1) return { frontmatter: null, bodyStart: 0 };
  return { frontmatter: { kind: "frontmatter", lines: lines.slice(1, end) }, bodyStart: end + 1 };
}

// ---------------------------------------------------------------------------
// Blocks

function parseBlocks(lines: string[], start: number, depth: number): Block[] {
  const blocks: Block[] = [];
  let index = start;
  while (index < lines.length) {
    const { block, next } = takeBlock(lines, index, depth);
    if (block) blocks.push(block);
    index = next;
  }
  return blocks;
}

const patterns = {
  blank: /^\s*$/,
  heading: /^(#{1,6})\s+(.*?)\s*#*\s*$/,
  rule: /^\s*([-*_])(\s*\1){2,}\s*$/,
  fence: /^\s*(```|~~~)\s*([\w+-]*)\s*$/,
  quote: /^\s*>\s?(.*)$/,
  listItem: /^(\s*)([-*+]|\d+[.)])\s+(.*)$/,
  task: /^\[([ xX])\]\s+(.*)$/,
  tableRow: /^\s*\|.*\|\s*$/,
  tableSeparator: /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/,
};

function takeBlock(lines: string[], index: number, depth: number): Step {
  const first = lines[index];
  if (patterns.blank.test(first)) return { block: null, next: index + 1 };
  if (patterns.fence.test(first)) return takeCode(lines, index);
  if (patterns.heading.test(first)) return takeHeading(first, index);
  if (patterns.rule.test(first)) return { block: { kind: "rule" }, next: index + 1 };
  if (patterns.quote.test(first)) return takeQuote(lines, index, depth);
  if (patterns.listItem.test(first)) return takeList(lines, index);
  if (patterns.tableRow.test(first) && patterns.tableSeparator.test(lines[index + 1] ?? "")) {
    return takeTable(lines, index);
  }
  return takeParagraph(lines, index);
}

function takeHeading(line: string, index: number): Step {
  const [, hashes, text] = line.match(patterns.heading)!;
  return { block: { kind: "heading", level: hashes.length, children: parseInlines(text) }, next: index + 1 };
}

function takeCode(lines: string[], index: number): Step {
  const [, fence, language] = lines[index].match(patterns.fence)!;
  const closing = findIndexFrom(lines, index + 1, (line) => line.trim() === fence);
  const end = closing === -1 ? lines.length : closing;
  return {
    block: { kind: "code", language, text: lines.slice(index + 1, end).join("\n") },
    next: closing === -1 ? lines.length : closing + 1,
  };
}

function takeQuote(lines: string[], index: number, depth: number): Step {
  const end = scanWhile(lines, index, (line) => patterns.quote.test(line));
  const quoted = lines.slice(index, end);
  // Too deep to nest further: keep the remaining markers as text.
  if (depth >= MAX_QUOTE_DEPTH) {
    return { block: { kind: "paragraph", children: [{ kind: "text", text: quoted.join(" ") }] }, next: end };
  }
  const inner = quoted.map((line) => line.match(patterns.quote)![1]);
  return { block: { kind: "quote", children: parseBlocks(inner, 0, depth + 1) }, next: end };
}

function takeList(lines: string[], index: number): Step {
  const end = scanWhile(lines, index, (line) => patterns.listItem.test(line));
  const items = lines.slice(index, end).map(parseListItem);
  const ordered = /\d/.test(lines[index].match(patterns.listItem)![2]);
  return { block: { kind: "list", ordered, items }, next: end };
}

function parseListItem(line: string): ListItem {
  const [, indent, , body] = line.match(patterns.listItem)!;
  const task = body.match(patterns.task);
  const text = task ? task[2] : body;
  const checked = task ? task[1] !== " " : null;
  return { depth: Math.floor(indent.replace(/\t/g, "  ").length / 2), checked, children: parseInlines(text) };
}

function takeTable(lines: string[], index: number): Step {
  const end = scanWhile(lines, index, (line) => patterns.tableRow.test(line));
  const [header, , ...rows] = lines.slice(index, end).map(splitTableRow);
  return { block: { kind: "table", header, rows }, next: end };
}

const splitTableRow = (line: string): Inline[][] =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => parseInlines(cell.trim()));

function takeParagraph(lines: string[], index: number): Step {
  const end = scanWhile(lines, index + 1, isParagraphContinuation);
  const text = lines.slice(index, end).join(" ");
  return { block: { kind: "paragraph", children: parseInlines(text) }, next: end };
}

const isParagraphContinuation = (line: string) =>
  !patterns.blank.test(line) &&
  !patterns.heading.test(line) &&
  !patterns.fence.test(line) &&
  !patterns.rule.test(line) &&
  !patterns.quote.test(line) &&
  !patterns.listItem.test(line);

// The index of the first line from `start` that fails `predicate`, or the end of the lines.
function scanWhile(lines: string[], start: number, predicate: (line: string) => boolean): number {
  let index = start;
  while (index < lines.length && predicate(lines[index])) index += 1;
  return index;
}

function findIndexFrom(lines: string[], start: number, predicate: (line: string) => boolean): number {
  for (let index = start; index < lines.length; index += 1) if (predicate(lines[index])) return index;
  return -1;
}

// ---------------------------------------------------------------------------
// Inlines

const inlinePattern =
  /(`+)(.+?)\1|!\[([^\]]*)\]\([^)]*\)|\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|\[([^\]]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*|_([^_\s](?:[^_]*[^_\s])?)_/g;

export function parseInlines(text: string): Inline[] {
  if (text.length > MAX_INLINE_CHARS) return text ? [{ kind: "text", text }] : [];
  const inlines: Inline[] = [];
  let cursor = 0;
  for (const match of text.matchAll(inlinePattern)) {
    inlines.push(...textBetween(text, cursor, match.index!), toInline(match));
    cursor = match.index! + match[0].length;
  }
  inlines.push(...textBetween(text, cursor, text.length));
  return inlines;
}

const textBetween = (text: string, from: number, to: number): Inline[] =>
  to > from ? [{ kind: "text", text: text.slice(from, to) }] : [];

function toInline(match: RegExpMatchArray): Inline {
  const [, , code, imageAlt, wikiTarget, wikiAlias, linkText, href, strongA, strongB, emA, emB] = match;
  if (code !== undefined) return { kind: "code", text: code };
  if (imageAlt !== undefined) return { kind: "text", text: `[image: ${imageAlt || "untitled"}]` };
  if (wikiTarget !== undefined) return { kind: "wikilink", text: wikiAlias ?? wikiTarget };
  if (linkText !== undefined) return { kind: "link", text: linkText, href };
  if (strongA ?? strongB) return { kind: "strong", children: parseInlines(strongA ?? strongB) };
  return { kind: "em", children: parseInlines(emA ?? emB) };
}
