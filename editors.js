// editors.js
// "Remove this, write that" for every kind of file that contains text:
// Word, PowerPoint, Excel, PDF and all text files. Also reads Excel, PowerPoint and text files.
// Every change is made in memory first, then the old file is backed up and the new one is saved.
// PDF editing is in pdf-editor.js.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const JSZip = require("jszip");
const { backup, save, lockedMessage, escapeXml, unescapeXml } = require("./documents");
const { planReplacements, applyToText } = require("./find-text");
const { replaceInPdf } = require("./pdf-editor");

const WORD = [".docx", ".docm", ".dotx"];
const SLIDES = [".pptx", ".pptm", ".potx"];
const EXCEL = [".xlsx", ".xlsm", ".xls"];
const OLD_OFFICE = { // older formats: converted by Office, edited, and converted back
  ".doc": { app: "word", as: ".docx", back: 0 },
  ".rtf": { app: "word", as: ".docx", back: 6 },
  ".odt": { app: "word", as: ".docx", back: 23 },
  ".ppt": { app: "powerpoint", as: ".pptx", back: 1 },
};
const MAX_CELLS = 3000;
const MAX_TEXT_FILE = 20 * 1024 * 1024;

const extension = (file) => path.extname(file).toLowerCase();

// ---------------------------------------------------------------------------
// Word and PowerPoint (XML inside a ZIP)
// ---------------------------------------------------------------------------
async function openZip(data, file) {
  try {
    return await JSZip.loadAsync(data);
  } catch {
    throw new Error(`${path.basename(file)} can't be opened. It may be damaged or protected with a password.`);
  }
}

// Splits XML into paragraphs and collects the text pieces of each one
function textPieces(xml) {
  const chunks = xml.split(/(<[wa]:p(?:\s[^>]*)?>|<\/[wa]:p>)/);
  const units = [];
  chunks.forEach((chunk, index) => {
    const pieces = [];
    let text = "";
    for (const m of chunk.matchAll(/<([wa]:t)(\s[^>]*)?>([^<]*)<\/\1>|<[wa]:(tab|br)(?:\s[^>]*)?\/>/g)) {
      if (m[4]) {
        text += m[4] === "tab" ? "\t" : "\n";
        continue;
      }
      const value = unescapeXml(m[3]);
      pieces.push({ at: m.index, length: m[0].length, tag: m[1], start: text.length, value });
      text += value;
    }
    if (pieces.length) units.push({ index, pieces, text });
  });
  return { chunks, units };
}

// Writes the new text into the first piece of each match, so the design (bold, color, link) stays
function applyToPieces(chunk, pieces, matches) {
  let result = chunk;
  for (const p of [...pieces].reverse()) {
    let value = "";
    for (let i = 0; i < p.value.length; i++) {
      const position = p.start + i;
      const match = matches.find((m) => position >= m.start && position < m.end);
      if (!match) value += p.value[i];
      else if (position === match.start) value += match.replace;
    }
    if (value === p.value) continue;
    const space = p.tag === "w:t" ? ' xml:space="preserve"' : "";
    result = `${result.slice(0, p.at)}<${p.tag}${space}>${escapeXml(value)}</${p.tag}>${result.slice(p.at + p.length)}`;
  }
  return result;
}

const fileNumber = (name) => Number(name.match(/(\d+)\.xml$/)?.[1] || 0);

function textParts(zip, kind) {
  const pattern = kind === "word" ? /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/ : /^ppt\/slides\/slide\d+\.xml$/;
  return Object.keys(zip.files).filter((n) => pattern.test(n)).sort((a, b) => fileNumber(a) - fileNumber(b));
}

async function replaceInZip(data, file, kind, replacements) {
  // read_file shows bold as **bold**; the stars are not in the file itself
  const plain = replacements.map((r) => ({
    find: typeof r.find === "string" ? r.find.replace(/\*\*/g, "") : r.find,
    replace: typeof r.replace === "string" ? r.replace.replace(/\*\*/g, "") : r.replace,
  }));
  if (plain.some((r) => /\n/.test(r.replace || ""))) {
    throw new Error("The new text has several lines. In a Word file use edit_word for new lines; otherwise give one replacement per line.");
  }
  const zip = await openZip(data, file);
  const parts = [];
  for (const name of textParts(zip, kind)) parts.push({ name, ...textPieces(await zip.file(name).async("string")) });
  const units = parts.flatMap((part) => part.units.map((unit) => ({ part, unit })));
  const { found, counts } = planReplacements(units.map((u) => u.unit.text), plain);
  const changed = new Set();
  units.forEach(({ part, unit }, i) => {
    if (!found[i].length) return;
    part.chunks[unit.index] = applyToPieces(part.chunks[unit.index], unit.pieces, found[i]);
    changed.add(part);
  });
  for (const part of changed) zip.file(part.name, part.chunks.join(""), { createFolders: false });
  return { data: await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), counts };
}

async function readSlides(data, file) {
  const zip = await openZip(data, file);
  const out = [];
  for (const [i, name] of textParts(zip, "slides").entries()) {
    const { units } = textPieces(await zip.file(name).async("string"));
    out.push(`--- Slide ${i + 1} ---\n${units.map((u) => u.text).join("\n")}`);
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Excel and older Office files: Office itself does the work in the background
// ---------------------------------------------------------------------------
async function runOffice(job) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laptop-agent-"));
  const jobFile = path.join(dir, "job.json");
  const out = path.join(dir, `out${job.outExtension || ".json"}`);
  try {
    fs.writeFileSync(jobFile, JSON.stringify({ ...job, out }), "utf8");
    await new Promise((resolve, reject) => {
      execFile("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "office.ps1")],
        { env: { ...process.env, AGENT_JOB: jobFile }, timeout: 120000 },
        (error, stdout, stderr) => {
          if (!error && fs.existsSync(out)) return resolve();
          const reason = (stderr || error?.message || "").trim().split(/\r?\n/)[0];
          reject(new Error(`Microsoft Office could not process ${path.basename(job.file)}. ${reason}`));
        });
    });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// PowerShell writes a single item without a list around it
const asList = (value) => (value === null || value === undefined ? [] : Array.isArray(value) ? value : [value]);

async function excelCells(file) {
  const raw = await runOffice({ action: "excel-read", file, max: MAX_CELLS });
  const json = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
  return { sheets: asList(json.sheets), cells: asList(json.cells), truncated: json.truncated };
}

async function readExcel(file) {
  const { sheets, cells, truncated } = await excelCells(file);
  const lines = [];
  for (const sheet of sheets) {
    lines.push(`--- Sheet "${sheet}" ---`);
    const rows = new Map();
    for (const c of cells.filter((x) => x.s === sheet)) {
      const row = c.a.replace(/[A-Z]+/, "");
      const different = typeof c.v === "number" && c.t && c.t !== String(c.v) && !/^#+$/.test(c.t);
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push(`${c.a}: ${c.v}${different ? ` (shown as ${c.t})` : ""}${c.f ? ` [formula ${c.f}]` : ""}`);
    }
    for (const list of rows.values()) lines.push(list.join(" | "));
  }
  return lines.join("\n") + (truncated ? `\n(Only the first ${MAX_CELLS} cells are shown.)` : "");
}

const isNumber = (text) => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text);

async function replaceInExcel(file, replacements) {
  const { cells, truncated } = await excelCells(file);
  if (truncated) throw new Error("This Excel file is too big for a text search. Use edit_excel with the exact cells instead.");
  const editable = cells.filter((c) => !c.f); // formulas calculate their own value
  const { found, counts } = planReplacements(editable.map((c) => String(c.v)), replacements);
  const changes = editable.flatMap((c, i) => {
    if (!found[i].length) return [];
    const text = applyToText(String(c.v), found[i]);
    return [{ s: c.s, a: c.a, v: typeof c.v === "number" && isNumber(text) ? Number(text) : text }];
  });
  return { data: await runOffice({ action: "excel-write", file, cells: changes, outExtension: extension(file) }), counts };
}

async function setCells(file, cells) {
  if (!EXCEL.includes(extension(file))) throw new Error(`edit_excel only works with ${EXCEL.join(", ")} files. Use replace_text for this file.`);
  if (!Array.isArray(cells) || cells.length === 0) throw new Error("Give at least one cell to change.");
  const changes = cells.map(({ sheet, cell, value }) => {
    if (!/^[A-Za-z]{1,3}[1-9]\d{0,6}$/.test(cell || "")) throw new Error(`"${cell}" is not a cell name like B5.`);
    const text = value === undefined || value === null ? "" : String(value);
    return { s: sheet || "", a: cell.toUpperCase(), v: isNumber(text.trim()) ? Number(text) : text };
  });
  const data = await runOffice({ action: "excel-write", file, cells: changes, outExtension: extension(file) });
  return finish(file, data, { cells_changed: changes.map((c) => `${c.a} = ${c.v}`) });
}

// ---------------------------------------------------------------------------
// Text files with any extension (.txt, .csv, .html, .py, .js, .ini, ...)
// ---------------------------------------------------------------------------
function decodeText(data, file) {
  if (data.length > MAX_TEXT_FILE) throw new Error(`${path.basename(file)} is too big to read or edit as text.`);
  if (data[0] === 0xff && data[1] === 0xfe) {
    return { text: data.subarray(2).toString("utf16le"), encode: (t) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, "utf16le")]) };
  }
  if (data.subarray(0, 65536).includes(0)) {
    throw new Error(`${path.basename(file)} (${extension(file) || "no extension"}) has no text that can be read or edited. It is a picture, video, program or another special format.`);
  }
  const bom = data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data); // drops the BOM
    return { text, encode: (t) => Buffer.from((bom ? "\uFEFF" : "") + t, "utf8") };
  } catch {
    return { // older Windows text file
      text: data.toString("latin1"),
      encode: (t) => {
        if (/[^\u0000-\u00ff]/.test(t)) throw new Error("This old text file can't hold these letters. Nothing was changed.");
        return Buffer.from(t, "latin1");
      },
    };
  }
}

function replaceInTextFile(data, file, replacements) {
  const { text, encode } = decodeText(data, file);
  const lineEnd = text.includes("\r\n") ? "\r\n" : "\n";
  const { found, counts } = planReplacements([text], replacements.map((r) => ({
    ...r, replace: typeof r.replace === "string" ? r.replace.replace(/\r?\n/g, lineEnd) : r.replace,
  })));
  return { data: encode(applyToText(text, found[0])), counts };
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------
function readBytes(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    throw lockedMessage(error, file);
  }
}

// Backs up the old file, then saves the new one in its place
function finish(file, data, details) {
  const copy = backup(file);
  try {
    save(file, data);
  } catch (error) {
    fs.rmSync(copy, { force: true });
    throw error;
  }
  return { success: true, saved: file, ...details, note: "The file is saved. A backup was made; undo_edit restores it." };
}

const openOldFormat = (file, info) =>
  runOffice({ action: `${info.app}-convert`, file, format: info.app === "word" ? 16 : 24, outExtension: info.as });

async function backToOldFormat(data, info, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laptop-agent-"));
  try {
    const temp = path.join(dir, `edited${info.as}`);
    fs.writeFileSync(temp, data);
    return await runOffice({ action: `${info.app}-convert`, file: temp, format: info.back, outExtension: ext });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function replaceText(file, replacements) {
  if (!Array.isArray(replacements)) throw new Error("Give at least one replacement.");
  const ext = extension(file);
  const data = readBytes(file);
  const old = OLD_OFFICE[ext];
  let result;
  if (WORD.includes(ext)) result = await replaceInZip(data, file, "word", replacements);
  else if (SLIDES.includes(ext)) result = await replaceInZip(data, file, "slides", replacements);
  else if (EXCEL.includes(ext)) result = await replaceInExcel(file, replacements);
  else if (ext === ".pdf") result = await replaceInPdf(data, file, replacements);
  else if (old) {
    result = await replaceInZip(await openOldFormat(file, old), file, old.app === "word" ? "word" : "slides", replacements);
    result.data = await backToOldFormat(result.data, old, ext);
  } else result = replaceInTextFile(data, file, replacements);
  return finish(file, result.data, { replaced: result.counts });
}

// Text of every file type that documents.js doesn't read itself
async function readOther(file) {
  const ext = extension(file);
  const old = OLD_OFFICE[ext];
  if (EXCEL.includes(ext)) return readExcel(file);
  if (SLIDES.includes(ext)) return readSlides(readBytes(file), file);
  if (old || WORD.includes(ext)) {
    const data = old ? await openOldFormat(file, old) : readBytes(file);
    if (old?.app === "powerpoint") return readSlides(data, file);
    const zip = await openZip(data, file);
    return textPieces(await zip.file("word/document.xml").async("string")).units.map((u) => u.text).join("\n");
  }
  return decodeText(readBytes(file), file).text;
}

module.exports = { replaceText, setCells, readOther };
