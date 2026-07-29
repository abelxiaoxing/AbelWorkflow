import { parse } from "smol-toml";

function parseToml(content) {
  return parse(content, { integersAsBigInt: true });
}

function detectLineEnding(content) {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function getLines(content) {
  const lines = [];
  for (let start = 0; start < content.length;) {
    const newline = content.indexOf("\n", start);
    const end = newline === -1 ? content.length : newline + 1;
    const contentEnd = newline === -1 ? end : content[newline - 1] === "\r" ? newline - 1 : newline;
    lines.push({ start, end, contentEnd, text: content.slice(start, contentEnd) });
    start = end;
  }
  return lines;
}

function skipWhitespace(text, index) {
  while (text[index] === " " || text[index] === "\t") index += 1;
  return index;
}

function readBasicEscape(text, index) {
  const simple = {
    '"': '"',
    "\\": "\\",
    b: "\b",
    e: "\u001b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t"
  };
  const escaped = text[index + 1];
  if (escaped in simple) return { index: index + 2, value: simple[escaped] };
  const length = { U: 8, u: 4, x: 2 }[escaped];
  const hex = length ? text.slice(index + 2, index + 2 + length) : "";
  if (!length || hex.length !== length || !/^[0-9A-Fa-f]+$/u.test(hex)) return null;
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
  return { index: index + 2 + length, value: String.fromCodePoint(codePoint) };
}

function parseKeySegment(text, index) {
  const quote = text[index];
  if (quote === '"' || quote === "'") {
    let value = "";
    for (index += 1; index < text.length;) {
      if (text[index] === quote) return { index: index + 1, value };
      if (quote === '"' && text[index] === "\\") {
        const escape = readBasicEscape(text, index);
        if (!escape) return null;
        value += escape.value;
        index = escape.index;
      } else {
        value += text[index];
        index += 1;
      }
    }
    return null;
  }

  const start = index;
  while (/[A-Za-z0-9_-]/u.test(text[index] ?? "")) index += 1;
  return index === start ? null : { index, value: text.slice(start, index) };
}

function parseKeyPath(text, index = 0) {
  const path = [];
  while (true) {
    index = skipWhitespace(text, index);
    const segment = parseKeySegment(text, index);
    if (!segment) return null;
    path.push(segment.value);
    index = skipWhitespace(text, segment.index);
    if (text[index] !== ".") return { index, path };
    index += 1;
  }
}

function parseHeader(text) {
  let index = skipWhitespace(text, 0);
  const arrayTable = text.startsWith("[[", index);
  if (!arrayTable && text[index] !== "[") return null;
  index += arrayTable ? 2 : 1;
  const key = parseKeyPath(text, index);
  if (!key) return null;
  index = skipWhitespace(text, key.index);
  const close = arrayTable ? "]]" : "]";
  if (!text.startsWith(close, index)) return null;
  index = skipWhitespace(text, index + close.length);
  if (index !== text.length && text[index] !== "#") return null;
  return { arrayTable, path: key.path };
}

function parseAssignmentHead(text) {
  const start = skipWhitespace(text, 0);
  if (text[start] === "#") return null;
  const key = parseKeyPath(text, start);
  if (!key) return null;
  let index = skipWhitespace(text, key.index);
  if (text[index] !== "=") return null;
  index = skipWhitespace(text, index + 1);
  return { indent: text.slice(0, start), path: key.path, valueIndex: index };
}

function closeMultilineString(text, state, index, quote) {
  let end = index + 3;
  while (text[end] === quote) end += 1;
  if (end - index <= 5) state.mode = "normal";
  return end;
}

function scanValueLine(text, start, state) {
  let valueEnd = text.length;
  for (let index = start; index < text.length;) {
    if (state.mode === "multiline-basic") {
      if (text[index] === "\\") index += 2;
      else if (text.startsWith('"""', index)) index = closeMultilineString(text, state, index, '"');
      else index += 1;
      continue;
    }
    if (state.mode === "multiline-literal") {
      if (text.startsWith("'''", index)) index = closeMultilineString(text, state, index, "'");
      else index += 1;
      continue;
    }
    if (state.mode === "basic") {
      if (text[index] === "\\") index += 2;
      else if (text[index] === '"') {
        state.mode = "normal";
        index += 1;
      } else index += 1;
      continue;
    }
    if (state.mode === "literal") {
      if (text[index] === "'") state.mode = "normal";
      index += 1;
      continue;
    }

    if (text[index] === "#") {
      valueEnd = index;
      break;
    }
    if (text.startsWith('"""', index)) {
      state.mode = "multiline-basic";
      index += 3;
    } else if (text.startsWith("'''", index)) {
      state.mode = "multiline-literal";
      index += 3;
    } else if (text[index] === '"') {
      state.mode = "basic";
      index += 1;
    } else if (text[index] === "'") {
      state.mode = "literal";
      index += 1;
    } else {
      if (text[index] === "[") state.arrayDepth += 1;
      else if (text[index] === "]" && state.arrayDepth) state.arrayDepth -= 1;
      else if (text[index] === "{") state.inlineDepth += 1;
      else if (text[index] === "}" && state.inlineDepth) state.inlineDepth -= 1;
      index += 1;
    }
  }
  while (valueEnd > start && /[ \t]/u.test(text[valueEnd - 1])) valueEnd -= 1;
  return {
    complete: state.mode === "normal" && state.arrayDepth === 0 && state.inlineDepth === 0,
    invalid: state.mode === "basic" || state.mode === "literal",
    valueEnd
  };
}

function parseDocument(content) {
  parseToml(content);
  const assignments = [];
  const sections = [];
  const lines = getLines(content);
  let currentSection = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const header = parseHeader(line.text);
    if (header) {
      if (currentSection) currentSection.end = line.start;
      currentSection = { ...header, start: line.start, end: content.length };
      sections.push(currentSection);
      continue;
    }
    const head = parseAssignmentHead(line.text);
    if (!head) continue;
    const state = { arrayDepth: 0, inlineDepth: 0, mode: "normal" };
    let scan;
    let endLineIndex = lineIndex;
    for (; endLineIndex < lines.length; endLineIndex += 1) {
      scan = scanValueLine(lines[endLineIndex].text, endLineIndex === lineIndex ? head.valueIndex : 0, state);
      if (scan.invalid) throw new SyntaxError(`Incomplete TOML string at offset ${lines[endLineIndex].start}`);
      if (scan.complete) break;
    }
    if (!scan?.complete) throw new SyntaxError(`Incomplete TOML assignment at offset ${line.start}`);
    const endLine = lines[Math.min(endLineIndex, lines.length - 1)];
    assignments.push({
      end: endLine.contentEnd,
      indent: head.indent,
      lineEnd: endLine.end,
      path: head.path,
      section: currentSection,
      start: line.start,
      valueEnd: endLine.start + scan.valueEnd,
      valueStart: line.start + head.valueIndex
    });
    lineIndex = endLineIndex;
  }
  return { assignments, sections, topLevelEnd: sections[0]?.start ?? content.length };
}

function samePath(left, right) {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function requestedPath(value) {
  const parsed = parseKeyPath(value);
  return parsed && skipWhitespace(value, parsed.index) === value.length ? parsed.path : null;
}

function findSection(document, sectionName) {
  const path = requestedPath(sectionName);
  return path ? document.sections.find((section) => !section.arrayTable && samePath(section.path, path)) : null;
}

function findAssignment(assignments, field, section) {
  return assignments.find((entry) => entry.section === section && entry.path.length === 1 && entry.path[0] === field);
}

function formatValue(value) {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new TypeError("Managed TOML values must be strings or booleans");
}

function formatTomlKeySegment(value) {
  const segment = String(value);
  return /^[A-Za-z0-9_-]+$/u.test(segment) ? segment : JSON.stringify(segment);
}

function updateTopLevelTomlField(content, field, value) {
  if (value === null) return removeTopLevelTomlField(content, field);
  const document = parseDocument(content);
  const entry = findAssignment(document.assignments, field, null);
  const line = `${field} = ${formatValue(value)}`;
  if (entry) {
    return `${content.slice(0, entry.valueStart)}${formatValue(value)}${content.slice(entry.valueEnd)}`;
  }

  const lineEnding = detectLineEnding(content);
  const top = content.slice(0, document.topLevelEnd);
  const rest = content.slice(document.topLevelEnd);
  let nextTop = top.trimEnd() ? `${top.trimEnd()}${lineEnding}${line}` : line;
  if (rest) nextTop += `${lineEnding}${lineEnding}`;
  return `${nextTop}${rest}`;
}

function removeTopLevelTomlField(content, field) {
  const document = parseDocument(content);
  const entry = findAssignment(document.assignments, field, null);
  return entry ? `${content.slice(0, entry.start)}${content.slice(entry.lineEnd)}` : content;
}

function removeTomlSectionField(content, sectionName, field) {
  const document = parseDocument(content);
  const section = findSection(document, sectionName);
  const entry = section && findAssignment(document.assignments, field, section);
  return entry ? `${content.slice(0, entry.start)}${content.slice(entry.lineEnd)}` : content;
}

function applyEdits(content, edits) {
  let next = content;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`;
  }
  return next;
}

function updateTomlSectionFields(content, sectionName, values) {
  const lineEnding = detectLineEnding(content);
  const document = parseDocument(content);
  const section = findSection(document, sectionName);
  const entries = Object.entries(values).filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (!section) {
    const lines = [`[${sectionName}]`, ...entries.map(([field, value]) => `${field} = ${formatValue(value)}`)];
    const block = lines.join(lineEnding);
    return content.trimEnd()
      ? `${content.trimEnd()}${lineEnding}${lineEnding}${block}${lineEnding}`
      : `${block}${lineEnding}`;
  }

  const remaining = new Map(entries);
  const edits = [];
  for (const entry of document.assignments) {
    if (entry.section !== section || entry.path.length !== 1 || !remaining.has(entry.path[0])) continue;
    const field = entry.path[0];
    edits.push({
      start: entry.valueStart,
      end: entry.valueEnd,
      text: formatValue(remaining.get(field))
    });
    remaining.delete(field);
  }
  if (remaining.size) {
    const leading = section.end && content[section.end - 1] !== "\n" ? lineEnding : "";
    edits.push({
      start: section.end,
      end: section.end,
      text: `${leading}${[...remaining].map(([field, value]) => `${field} = ${formatValue(value)}`).join(lineEnding)}${lineEnding}`
    });
  }
  return applyEdits(content, edits);
}

export {
  detectLineEnding,
  formatTomlKeySegment,
  parseToml,
  removeTomlSectionField,
  removeTopLevelTomlField,
  updateTomlSectionFields,
  updateTopLevelTomlField
};
