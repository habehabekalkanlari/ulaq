import { Fragment, type ReactNode } from "react";
import { OpenUIBlock, isValidOpenUILang } from "./components/OpenUIBlock";

function isSafeUrl(url: string): boolean {
  const clean = url.trim();
  if (!clean) return false;
  if (/^(https?:|mailto:)/i.test(clean)) return true;
  if (clean.startsWith("/") || clean.startsWith("#") || clean.startsWith("./") || clean.startsWith("../")) {
    return true;
  }
  return false;
}

function parseInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let plain = "";
  let nodeIndex = 0;
  const pushPlain = () => {
    if (plain) {
      nodes.push(plain);
      plain = "";
    }
  };
  const nextKey = (kind: string) => `${keyPrefix}-${kind}-${nodeIndex++}`;

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Satır içi kod
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") ticks++;
      const marker = "`".repeat(ticks);
      const end = text.indexOf(marker, i + ticks);
      if (end > i + ticks) {
        pushPlain();
        nodes.push(
          <code key={nextKey("code")} className="md-inline-code">
            {text.slice(i + ticks, end)}
          </code>,
        );
        i = end + ticks;
        continue;
      }
      plain += marker;
      i += ticks;
      continue;
    }

    // Kalın: **...** veya __...__
    if ((ch === "*" || ch === "_") && text[i + 1] === ch) {
      const marker = ch + ch;
      const end = text.indexOf(marker, i + 2);
      if (end > i + 2) {
        pushPlain();
        nodes.push(
          <strong key={nextKey("strong")}>
            {parseInline(text.slice(i + 2, end), nextKey("strong-inner"))}
          </strong>,
        );
        i = end + 2;
        continue;
      }
      plain += marker;
      i += 2;
      continue;
    }

    // İtalik: *...* veya _..._
    if (ch === "*" || ch === "_") {
      if (ch === "_" && i > 0 && /\w/.test(text[i - 1])) {
        plain += ch;
        i++;
        continue;
      }
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && !/\s/.test(text[i + 1]) && !/\s/.test(text[end - 1])) {
        pushPlain();
        nodes.push(
          <em key={nextKey("em")}>
            {parseInline(text.slice(i + 1, end), nextKey("em-inner"))}
          </em>,
        );
        i = end + 1;
        continue;
      }
      plain += ch;
      i++;
      continue;
    }

    // Bağlantı: [metin](url)
    if (ch === "[") {
      const labelEnd = text.indexOf("](", i + 1);
      const urlEnd = labelEnd >= 0 ? text.indexOf(")", labelEnd + 2) : -1;
      if (labelEnd > i + 1 && urlEnd > labelEnd + 2) {
        const label = text.slice(i + 1, labelEnd);
        const url = text.slice(labelEnd + 2, urlEnd).trim();
        if (isSafeUrl(url)) {
          pushPlain();
          nodes.push(
            <a
              key={nextKey("link")}
              className="md-link"
              href={url}
              target={/^https?:/i.test(url) ? "_blank" : undefined}
              rel={/^https?:/i.test(url) ? "noopener noreferrer" : undefined}
            >
              {parseInline(label, nextKey("link-inner"))}
            </a>,
          );
        } else {
          plain += text.slice(i, urlEnd + 1);
        }
        i = urlEnd + 1;
        continue;
      }
    }

    // Üstü çizili: ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const end = text.indexOf("~~", i + 2);
      if (end > i + 2) {
        pushPlain();
        nodes.push(
          <del key={nextKey("del")}>
            {parseInline(text.slice(i + 2, end), nextKey("del-inner"))}
          </del>,
        );
        i = end + 2;
        continue;
      }
    }

    plain += ch;
    i++;
  }
  pushPlain();
  return nodes;
}

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  if (!line || !line.includes("-")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

const LIST_RE = /^(\s*)([-*+]|\d+\.)\s+(.+)$/;

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (/^\s*```/.test(line)) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (line.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
    return true;
  }
  return false;
}

/** Güvenli, bağımlılıksız markdown render'ı; ham HTML asla çalıştırılmaz. */
export function Markdown({ text }: { text: string }) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  const nodes: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const nextKey = (kind: string) => `md-${kind}-${key++}`;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Kod bloğu (kapanmamış fence akış sırasında da bozulmadan kod bloğu kalır)
    const fence = /^\s*```([\w-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1] || undefined;
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const blockContent = code.join("\n");
      if (lang === "openui" && isValidOpenUILang(blockContent)) {
        nodes.push(<OpenUIBlock key={nextKey("openui")} code={blockContent} />);
        continue;
      }
      nodes.push(
        <pre
          key={nextKey("pre")}
          className="md-code-block"
          data-lang={lang}
          aria-label={lang ? `${lang} kod bloğu` : "kod bloğu"}
        >
          <code>{blockContent}</code>
        </pre>,
      );
      continue;
    }

    // Başlık
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const Tag = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      nodes.push(
        <Tag key={nextKey("h")} className={`md-heading md-h${level}`}>
          {parseInline(heading[2], nextKey("h-inline"))}
        </Tag>,
      );
      i++;
      continue;
    }

    // Tablo
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      nodes.push(
        <div key={nextKey("table-wrap")} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((cell, idx) => (
                  <th key={`${nextKey("th")}-${idx}`}>
                    {parseInline(cell, nextKey("th-inline"))}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, rowIdx) => (
                  <tr key={`${nextKey("tr")}-${rowIdx}`}>
                    {headers.map((_, cellIdx) => (
                      <td key={`${nextKey("td")}-${cellIdx}`}>
                        {parseInline(row[cellIdx] ?? "", nextKey("td-inline"))}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    // Liste
    const listMatch = LIST_RE.exec(line);
    if (listMatch) {
      const ordered = /^\d+\.$/.test(listMatch[2]);
      const items: string[] = [];
      while (i < lines.length) {
        const match = LIST_RE.exec(lines[i]);
        if (!match) break;
        const itemOrdered = /^\d+\.$/.test(match[2]);
        if (itemOrdered !== ordered) break;
        let itemText = match[3];
        i++;
        while (
          i < lines.length &&
          lines[i].trim() &&
          !LIST_RE.test(lines[i]) &&
          !isBlockStart(lines, i)
        ) {
          itemText += " " + lines[i].trim();
          i++;
        }
        items.push(itemText);
      }
      const Tag = ordered ? "ol" : "ul";
      nodes.push(
        <Tag key={nextKey("list")} className="md-list">
          {items.map((itemText, idx) => (
            <li key={nextKey("li")}>
              {parseInline(itemText, nextKey("li-inline"))}
            </li>
          ))}
        </Tag>,
      );
      continue;
    }

    // Paragraf
    const paragraph: string[] = [];
    while (i < lines.length && lines[i].trim()) {
      if (paragraph.length > 0 && isBlockStart(lines, i)) break;
      paragraph.push(lines[i].trim());
      i++;
    }
    if (paragraph.length === 0) {
      i++;
      continue;
    }
    nodes.push(
      <p key={nextKey("p")} className="md-paragraph">
        {paragraph.map((part, idx) => (
          <Fragment key={`${nextKey("line")}-${idx}`}>
            {idx > 0 && <br />}
            {parseInline(part, nextKey("p-inline"))}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className="md-content">{nodes}</div>;
}

export default Markdown;
