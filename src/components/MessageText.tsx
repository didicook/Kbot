/** A reply's text, with "a | b | c" tables drawn as real tables. */

type Block = { kind: "text"; text: string } | { kind: "table"; head: string[]; rows: string[][] };

/** The cells of a table row ("| a | b |" or "a | b"), or undefined if it isn't one. */
function cells(line: string): string[] | undefined {
  const t = line.trim();
  if (!t.includes("|")) return undefined;
  const parts = t.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  return parts.length >= 2 ? parts : undefined;
}

/** "|---|:---:|" between a markdown table's header and its rows. */
const isSeparator = (row: string[]) => row.every((c) => /^:?-{3,}:?$/.test(c));

/**
 * Splits text into plain runs and tables. A table is two or more lines in a
 * row with the same number of "|"-separated cells; the first is the header.
 * Lines inside ``` fences stay as text.
 */
export function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const blocks: Block[] = [];
  let plain: string[] = [];
  let fenced = false;
  const flush = () => {
    if (plain.length) blocks.push({ kind: "text", text: plain.join("\n") });
    plain = [];
  };

  for (let i = 0; i < lines.length; ) {
    if (lines[i].trim().startsWith("```")) fenced = !fenced;
    const head = fenced ? undefined : cells(lines[i]);
    if (head) {
      const rows: string[][] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const row = cells(lines[j]);
        if (!row || row.length !== head.length) break;
        if (j === i + 1 && isSeparator(row)) continue;
        rows.push(row);
      }
      if (rows.length > 0 && !isSeparator(head)) {
        // Drop the blank line before a table; the table has its own spacing.
        if (plain.length && plain[plain.length - 1].trim() === "") plain.pop();
        flush();
        blocks.push({ kind: "table", head, rows });
        i = j;
        // ...and the blank line after it.
        if (i < lines.length && lines[i].trim() === "") i++;
        continue;
      }
    }
    plain.push(lines[i]);
    i++;
  }
  flush();
  return blocks;
}

const strip = (cell: string) => cell.replace(/^\*\*(.*)\*\*$/, "$1").replace(/^`(.*)`$/, "$1");

/** Bubble shapes shared by every chat (bot, member, team, brief). */
export const bubble = "w-fit max-w-[min(760px,100%)] min-w-0 rounded-[22px] px-4 py-3";
/** The user's own message: a green pill on the right. */
export const userBubble = "w-fit max-w-[min(600px,85%)] min-w-0 rounded-[24px] bg-user-bubble px-4 py-3";
/** Message text: the system font, a little larger and airier than the UI. */
export const chatText = "font-chat text-[14px] leading-[21px] break-words";

type Chunk =
  | { kind: "para"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "code"; text: string };

const bullet = /^\s*([-*\u2022])\s+(.*)$/;
const numbered = /^\s*(\d+)[.)]\s+(.*)$/;

/**
 * Splits a plain-text run into paragraphs, headings, bullet or numbered
 * lists, and ``` code blocks. Single newlines inside a paragraph are kept.
 */
export function parseChunks(text: string): Chunk[] {
  const chunks: Chunk[] = [];
  let para: string[] = [];
  let list: Extract<Chunk, { kind: "list" }> | undefined;
  let code: string[] | undefined;
  const flush = () => {
    if (para.length) chunks.push({ kind: "para", text: para.join("\n") });
    para = [];
    if (list) chunks.push(list);
    list = undefined;
  };

  for (const line of text.split("\n")) {
    if (line.trim().startsWith("```")) {
      if (code) {
        chunks.push({ kind: "code", text: code.join("\n") });
        code = undefined;
      } else {
        flush();
        code = [];
      }
      continue;
    }
    if (code) {
      code.push(line);
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      chunks.push({ kind: "heading", text: heading[1] });
      continue;
    }
    const b = bullet.exec(line);
    const n = b ? undefined : numbered.exec(line);
    if (b || n) {
      const ordered = !!n;
      if (!list || list.ordered !== ordered) {
        flush();
        list = { kind: "list", ordered, start: n ? Number(n[1]) : 1, items: [] };
      }
      list.items.push((b ?? n)![2]);
      continue;
    }
    // An indented line under a list item carries that item on.
    if (list && /^\s+/.test(line)) {
      list.items[list.items.length - 1] += "\n" + line.trim();
      continue;
    }
    if (list) flush();
    para.push(line);
  }
  if (code) chunks.push({ kind: "code", text: code.join("\n") });
  flush();
  return chunks;
}

const codeTint = "bg-[color-mix(in_srgb,currentColor_8%,transparent)]";

/** **bold** and `code` inside a line. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*[^*\n]+?\*\*|`[^`\n]+`)/g).map((part, i) =>
        part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
          <strong key={i} className="font-semibold">
            {part.slice(2, -2)}
          </strong>
        ) : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
          <code key={i} className={`rounded-[5px] px-[5px] py-px font-mono text-[0.88em] ${codeTint}`}>
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

function TextRun({ text }: { text: string }) {
  return (
    <>
      {parseChunks(text).map((c, i) => {
        switch (c.kind) {
          case "para":
            return (
              <p key={i} className="whitespace-pre-wrap">
                <Inline text={c.text} />
              </p>
            );
          case "heading":
            return (
              <p key={i} className="font-semibold">
                <Inline text={c.text} />
              </p>
            );
          case "code":
            return (
              <pre key={i} className={`overflow-x-auto rounded-xl px-3 py-2.5 font-mono text-[13px] leading-[19px] ${codeTint}`}>
                {c.text}
              </pre>
            );
          case "list": {
            const List = c.ordered ? "ol" : "ul";
            return (
              <List
                key={i}
                start={c.ordered ? c.start : undefined}
                className={`flex flex-col gap-1.5 pl-6 marker:text-muted ${c.ordered ? "list-decimal" : "list-disc"}`}
              >
                {c.items.map((item, k) => (
                  <li key={k} className="pl-1 whitespace-pre-wrap">
                    <Inline text={item} />
                  </li>
                ))}
              </List>
            );
          }
        }
      })}
    </>
  );
}

export function MessageText({ text }: { text: string }) {
  const blocks = parseBlocks(text);
  return (
    <div className={`selectable flex flex-col gap-3 text-ink ${chatText}`}>
      {blocks.map((b, i) =>
        b.kind === "text" ? (
          <TextRun key={i} text={b.text} />
        ) : (
          <div key={i} className="overflow-x-auto rounded-xl border border-modal-line bg-surface">
            <table className="selectable w-full border-collapse text-left text-[13px] leading-[19px] text-ink">
              <thead>
                <tr>
                  {b.head.map((c, k) => (
                    <th key={k} className="border-b border-modal-line px-3 py-2 font-semibold whitespace-nowrap text-subtle">
                      {strip(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, r) => (
                  <tr key={r} className={r < b.rows.length - 1 ? "border-b border-modal-line" : ""}>
                    {row.map((c, k) => (
                      <td key={k} className="px-3 py-2 align-top">
                        <Inline text={strip(c)} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ),
      )}
    </div>
  );
}
