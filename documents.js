// documents.js
// Reading, editing and creating documents: Word (.docx), PDF (read only) and text files.
// A .docx file is a ZIP with XML inside, so Word itself is only needed for export_pdf.
// Every file is backed up in the "backups" folder before it is changed.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const JSZip = require("jszip");

const BACKUP_DIR = path.join(__dirname, "backups");
const MAX_CHARS = 40000; // max characters returned when reading a document

// ---------------------------------------------------------------------------
// Safe saving: backup first, then replace the file
// ---------------------------------------------------------------------------
// The hash of the full path keeps the backups of different files apart, also when their names
// have the same length in Urdu letters or differ only in a space or a dash.
function backupPrefix(file) {
  const full = path.resolve(file).toLowerCase();
  const readable = path.basename(full).replace(/[^\p{L}\p{M}\p{N}.]+/gu, "_").slice(0, 60);
  return `${readable}-${crypto.createHash("sha256").update(full).digest("hex").slice(0, 16)}__`;
}
const redoPrefix = (file) => "redo__" + backupPrefix(file);

function backup(file, prefix = backupPrefix(file)) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const copy = path.join(BACKUP_DIR, prefix + stamp + path.extname(file));
  fs.copyFileSync(file, copy);
  return copy;
}

function lockedMessage(error, file) {
  if (["EBUSY", "EPERM", "EACCES"].includes(error.code)) {
    return new Error(`${path.basename(file)} is open in another program (probably Word). Ask the user to close it, then try again.`);
  }
  return error;
}

function save(file, data, { keepRedo = false } = {}) {
  const temp = `${file}.agent-tmp`;
  try {
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file); // the old file stays complete if anything fails
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw lockedMessage(error, file);
  }
  // After a new edit, the versions taken back before it no longer fit
  if (!keepRedo) for (const old of storedVersions(redoPrefix(file))) fs.rmSync(old, { force: true });
}

// The stored versions with this prefix, oldest first
function storedVersions(prefix) {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter((n) => n.startsWith(prefix)).sort().map((n) => path.join(BACKUP_DIR, n));
}

// Puts the newest stored version back. The present version is kept first, so nothing gets lost.
// The stored version is then used up, so calling again goes one step further.
function restoreVersion(file, fromPrefix, keepPrefix, nothing) {
  const stored = storedVersions(fromPrefix).pop();
  if (!stored) throw new Error(nothing);
  const kept = backup(file, keepPrefix);
  try {
    save(file, fs.readFileSync(stored), { keepRedo: true });
  } catch (error) {
    fs.rmSync(kept, { force: true });
    throw error;
  }
  fs.rmSync(stored);
}

function undoLastEdit(file) {
  restoreVersion(file, backupPrefix(file), redoPrefix(file), `There is no backup of ${path.basename(file)}.`);
  return { success: true, restored: file, note: "redo_edit brings the version from before this undo back." };
}

function redoLastUndo(file) {
  restoreVersion(file, redoPrefix(file), backupPrefix(file), `There is no undo of ${path.basename(file)} to take back.`);
  return { success: true, restored: file };
}

// ---------------------------------------------------------------------------
// Word XML helpers
// ---------------------------------------------------------------------------
const escapeXml = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescapeXml = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(x?)([0-9a-f]+);/gi, (m, hex, n) => String.fromCodePoint(parseInt(n, hex ? 16 : 10))).replace(/&amp;/g, "&");

const RUN = /<w:r(?:\s[^>]*)?>[\s\S]*?<\/w:r>/g;
const isBold = (run) => /<w:b(?:\s+w:val="(?:1|true|on)")?\s*\/>/.test(run);

// Finds every paragraph with its position (paragraphs in text boxes count as part of the outer one)
function findParagraphs(xml) {
  const list = [];
  const tag = /<w:p(?:\s[^>]*)?\/?>|<\/w:p>/g;
  let depth = 0;
  let start = 0;
  let match;
  while ((match = tag.exec(xml))) {
    if (match[0].endsWith("/>")) {
      if (depth === 0) list.push({ start: match.index, end: tag.lastIndex });
    } else if (match[0] !== "</w:p>") {
      if (depth++ === 0) start = match.index;
    } else if (--depth === 0) {
      list.push({ start, end: tag.lastIndex });
    }
  }
  return list.map((p) => ({ ...p, xml: xml.slice(p.start, p.end) }));
}

function runText(run) {
  let text = "";
  for (const m of run.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br)(?:\s[^>]*)?\/>/g)) {
    text += m[2] ? (m[2] === "tab" ? "\t" : "\n") : unescapeXml(m[1]);
  }
  return text;
}

// Text of a paragraph; bold parts are shown as **bold** when only part of it is bold
function paragraphText(xml) {
  const parts = [];
  for (const run of xml.match(RUN) || []) {
    const text = runText(run);
    if (!text) continue;
    const bold = isBold(run);
    const last = parts[parts.length - 1];
    if (last && last.bold === bold) last.text += text;
    else parts.push({ text, bold });
  }
  const mixed = parts.some((p) => p.bold && p.text.trim()) && parts.some((p) => !p.bold && p.text.trim());
  return parts.map((p) => (mixed && p.bold && p.text.trim() ? `**${p.text}**` : p.text)).join("");
}

function describeParagraph(xml) {
  const notes = [];
  const style = xml.match(/<w:pStyle w:val="([^"]+)"/);
  if (style) notes.push(style[1]);
  if (xml.includes("<w:numPr>")) notes.push("bullet");
  if (/<w:drawing|<w:pict/.test(xml)) notes.push("picture");
  if (xml.includes("<w:hyperlink")) notes.push("link");
  return notes.join(", ");
}

// Builds a paragraph with new text that keeps the look of the template paragraph
function buildParagraph(template, text) {
  const open = template.match(/^<w:p(?:\s[^>]*)?\/?>/)[0].replace(/\s*\/>$/, ">").replace(/\sw14:(paraId|textId)="[^"]*"/g, "");
  const pPr = (template.match(/^<w:p(?:\s[^>]*)?>\s*(<w:pPr>[\s\S]*?<\/w:pPr>)/) || [])[1] || "";
  const runs = (template.match(RUN) || []).filter((r) => runText(r).trim());
  const props = (run) => (run && (run.match(/^<w:r(?:\s[^>]*)?>\s*(<w:rPr>[\s\S]*?<\/w:rPr>)/) || [])[1]) || "";
  const boldRun = runs.find(isBold);
  const normalRun = runs.find((r) => !isBold(r));

  const makeBold = (rPr) => {
    if (!rPr) return "<w:rPr><w:b/></w:rPr>";
    const bare = rPr.replace(/<w:b(?:\s[^>]*)?\/>/g, "");
    // Word wants <w:b/> right after the style and font
    return bare.replace(/^<w:rPr>((?:<w:rStyle[^>]*\/>)?(?:<w:rFonts[^>]*\/>)?)/, "<w:rPr>$1<w:b/>");
  };
  const marked = /\*\*[^*]+\*\*/.test(text);
  const normalProps = normalRun
    ? props(normalRun)
    : marked
      ? props(boldRun).replace(/<w:b(?:Cs)?(?:\s[^>]*)?\/>/g, "")
      : props(boldRun); // the whole paragraph was bold, so it stays bold
  const boldProps = boldRun ? props(boldRun) : makeBold(normalProps);

  const body = text.split(/(\*\*[^*]+\*\*)/).filter(Boolean).map((piece) => {
    const bold = /^\*\*[^*]+\*\*$/.test(piece);
    const content = (bold ? piece.slice(2, -2) : piece).split(/(\t|\n)/).filter(Boolean)
      .map((s) => (s === "\t" ? "<w:tab/>" : s === "\n" ? "<w:br/>" : `<w:t xml:space="preserve">${escapeXml(s)}</w:t>`))
      .join("");
    return `<w:r>${bold ? boldProps : normalProps}${content}</w:r>`;
  }).join("");
  return `${open}${pPr}${body}</w:p>`;
}

async function loadWord(file) {
  let zip;
  try {
    zip = await JSZip.loadAsync(fs.readFileSync(file));
  } catch (error) {
    if (error.code) throw lockedMessage(error, file);
    throw new Error(`${path.basename(file)} is not a valid Word file.`);
  }
  const entry = zip.file("word/document.xml");
  if (!entry) throw new Error(`${path.basename(file)} is not a valid Word file.`);
  return { zip, xml: await entry.async("string") };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
async function readWord(file) {
  const { xml } = await loadWord(file);
  const lines = [];
  findParagraphs(xml).forEach((p, i) => {
    const text = paragraphText(p.xml);
    const about = describeParagraph(p.xml);
    if (text.trim() || about.includes("picture")) lines.push(`[${i + 1}]${about ? ` (${about})` : ""} ${text}`);
  });
  return lines.join("\n");
}

async function readPdf(file) {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(fs.readFileSync(file)));
  const { text } = await extractText(pdf, { mergePages: false });
  const pages = text.map((t, i) => `--- Page ${i + 1} ---\n${t}`).join("\n");
  if (!text.join("").trim()) throw new Error("This PDF has no readable text (it is probably a scan).");
  return pages;
}

async function readDocument(file) {
  const ext = path.extname(file).toLowerCase();
  const content = ext === ".docx" ? await readWord(file) : await readPdf(file);
  return {
    path: file,
    content: content.slice(0, MAX_CHARS),
    note:
      (ext === ".docx" ? "The number in [ ] is the paragraph number to use in edit_word. " : "") +
      (content.length > MAX_CHARS ? `Only the first ${MAX_CHARS} characters are shown.` : "") || undefined,
  };
}

// Splits new text into paragraphs. Handles "\\n" typed as text, and lines starting with "- ".
function splitLines(text) {
  return text
    .replace(/\\n(?=\s*(?:[-•*]|$))/g, "\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const bullet = line.match(/^(?:[-•]|\*(?!\*))\s+(.*)/);
      return bullet ? { text: bullet[1], bullet: true } : { text: line, bullet: false };
    });
}

const hasListBullet = (xml) => xml.includes("<w:numPr>");
const isBulletParagraph = (xml) => hasListBullet(xml) || /^\s*•/.test(paragraphText(xml));

// Finds the nearest paragraph (above first, then below) with the wanted look
function nearest(paragraphs, n, test) {
  for (let i = n - 1; i >= 0; i--) if (test(paragraphs[i].xml)) return paragraphs[i].xml;
  for (let i = n; i < paragraphs.length; i++) if (test(paragraphs[i].xml)) return paragraphs[i].xml;
  return null;
}

// Turns new text into paragraphs: bullets look like the document's bullets, titles like its titles
function buildLines(paragraphs, n, template, text) {
  const lines = splitLines(text);
  const mixed = lines.some((l) => l.bullet) && lines.some((l) => !l.bullet);
  return lines.map((line) => {
    let look = template;
    if (line.bullet && !isBulletParagraph(look)) look = nearest(paragraphs, n, isBulletParagraph) || look;
    const isTitle = (x) => !isBulletParagraph(x) && paragraphText(x).startsWith("**");
    if (!line.bullet && mixed && !isTitle(look)) {
      look = nearest(paragraphs, n, isTitle) || (isBulletParagraph(look) ? nearest(paragraphs, n, (x) => !isBulletParagraph(x) && paragraphText(x).trim()) : null) || look;
    }
    // Some documents type the bullet sign as text instead of using a real list
    const typedSign = isBulletParagraph(look) && !hasListBullet(look) && (line.bullet || !mixed);
    return buildParagraph(look, typedSign ? `• ${line.text}` : line.text);
  });
}

// edits: [{ action: "replace"|"insert_after"|"insert_before"|"delete", paragraph, text, format_like }]
// All paragraph numbers refer to the document as it was last read.
async function editWord(file, edits) {
  if (!Array.isArray(edits) || edits.length === 0) throw new Error("Give at least one edit.");
  const { zip, xml } = await loadWord(file);
  const paragraphs = findParagraphs(xml);
  const get = (n) => {
    const p = paragraphs[Number(n) - 1];
    if (!Number.isInteger(Number(n)) || !p) throw new Error(`Paragraph ${n} does not exist; the document has ${paragraphs.length} paragraphs. Nothing was changed. Numbers do not shift while you edit. To add several lines, use ONE insert_after edit on the last paragraph before them, with all lines in its text.`);
    return p;
  };

  const before = new Map();
  const after = new Map();
  const replaced = new Map();
  const add = (map, n, value) => map.set(n, (map.get(n) || "") + value);

  for (const edit of edits) {
    const n = Number(edit.paragraph);
    const target = get(n);
    if (edit.action === "replace" || edit.action === "delete") {
      if (replaced.has(n)) throw new Error(`Paragraph ${n} is changed twice. Use one edit for it.`);
      if (/<w:drawing|<w:pict|<w:hyperlink|<w:sectPr/.test(target.xml)) {
        throw new Error(`Paragraph ${n} contains a picture, link or page setting, so it can't be changed safely. Nothing was changed.`);
      }
    }
    if (edit.action === "delete") {
      // A table cell must keep at least one paragraph, so its text is emptied instead
      const onlyInCell = /<\/w:tcPr>\s*$|<w:tc>\s*$/.test(xml.slice(0, target.start)) && /^\s*<\/w:tc>/.test(xml.slice(target.end));
      replaced.set(n, onlyInCell ? buildParagraph(target.xml, "") : "");
      continue;
    }
    if (typeof edit.text !== "string" || !edit.text.trim()) throw new Error(`The ${edit.action} edit for paragraph ${n} needs text.`);
    const template = edit.format_like ? get(edit.format_like).xml : target.xml;
    if (edit.action === "replace") {
      const made = buildLines(paragraphs, n, template, edit.text);
      replaced.set(n, made.join(""));
    }
    else if (edit.action === "insert_after" || edit.action === "insert_before") {
      const clean = template.replace(/<w:sectPr[\s\S]*?<\/w:sectPr>/g, "").replace(/<w:pageBreakBefore\s*\/>/g, "");
      const made = buildLines(paragraphs, n, clean, edit.text).join("");
      add(edit.action === "insert_after" ? after : before, n, made);
    } else throw new Error(`Unknown edit action "${edit.action}".`);
  }

  let out = "";
  let position = 0;
  paragraphs.forEach((p, i) => {
    const n = i + 1;
    out += xml.slice(position, p.start) + (before.get(n) || "") + (replaced.has(n) ? replaced.get(n) : p.xml) + (after.get(n) || "");
    position = p.end;
  });
  out += xml.slice(position);

  zip.file("word/document.xml", out, { createFolders: false });
  const data = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const copy = backup(file);
  try {
    save(file, data);
  } catch (error) {
    fs.rmSync(copy, { force: true }); // nothing changed, so there is nothing to undo
    throw error;
  }
  return {
    success: true,
    file,
    edits_applied: edits.length,
    content_now: (await readWord(file)).slice(0, MAX_CHARS),
    note: "A backup was made; undo_edit restores it. Check content_now: is everything the user asked for really there?",
  };
}

// Creates a new Word file from simple text: "# " title, "## " heading, "- " bullet, **bold**
async function createWord(file, content) {
  const font = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/>';
  const heading = (id, name, size, level) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="${level}"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3F73"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const ns = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

  const body = content.split(/\r?\n/).filter((l) => l.trim()).map((line) => {
    let pPr = "";
    let text = line.trim();
    const h = text.match(/^(#{1,3})\s+(.*)/);
    const bullet = text.match(/^[-*•]\s+(.*)/);
    if (h) {
      pPr = `<w:pPr><w:pStyle w:val="Heading${h[1].length}"/></w:pPr>`;
      text = h[2].replace(/\*\*/g, "");
    } else if (bullet) {
      pPr = '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:spacing w:after="60"/></w:pPr>';
      text = bullet[1];
    }
    return buildParagraph(`<w:p>${pPr}</w:p>`, text);
  }).join("");

  const zip = new JSZip();
  const main = "application/vnd.openxmlformats-officedocument.wordprocessingml";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  zip.file("[Content_Types].xml", `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${main}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${main}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${main}.numbering+xml"/></Types>`, { createFolders: false });
  zip.file("_rels/.rels", `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`, { createFolders: false });
  zip.file("word/_rels/document.xml.rels", `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${rel}/numbering" Target="numbering.xml"/></Relationships>`, { createFolders: false });
  zip.file("word/styles.xml", `${head}<w:styles ${ns}><w:docDefaults><w:rPrDefault><w:rPr>${font}<w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>${heading("Heading1", "heading 1", 36, 0)}${heading("Heading2", "heading 2", 28, 1)}${heading("Heading3", "heading 3", 24, 2)}</w:styles>`, { createFolders: false });
  zip.file("word/numbering.xml", `${head}<w:numbering ${ns}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="500" w:hanging="250"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`, { createFolders: false });
  zip.file("word/document.xml", `${head}<w:document ${ns}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr></w:body></w:document>`, { createFolders: false });
  save(file, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

// Creates a file, or replaces it (with a backup) when overwrite is true
async function writeDocument(file, content, overwrite) {
  if (typeof content !== "string" || !content.trim()) throw new Error("There is no content to write.");
  const exists = fs.existsSync(file);
  if (exists && !overwrite) {
    return {
      success: false,
      already_exists: file,
      message: "This file already exists. To change a Word file use edit_word. To replace the whole file, ask the user first, then call again with overwrite = true.",
    };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const copy = exists ? backup(file) : null;
  try {
    if (path.extname(file).toLowerCase() === ".docx") await createWord(file, content);
    else save(file, content);
  } catch (error) {
    if (copy) fs.rmSync(copy, { force: true });
    throw error;
  }
  return { success: true, file, replaced_old_file: exists };
}

// Makes a PDF next to the Word file, using Microsoft Word in the background
function exportPdf(file, overwrite) {
  const pdf = file.replace(/\.docx$/i, ".pdf");
  if (fs.existsSync(pdf)) {
    if (!overwrite) {
      return { success: false, already_exists: pdf, message: "This PDF already exists. Ask the user whether to replace it, then call again with overwrite = true." };
    }
  }
  const temp = `${pdf}.agent-tmp.pdf`;
  // Paths are passed as environment variables, never inside the command text
  const script =
    "$ErrorActionPreference='Stop'; $w = New-Object -ComObject Word.Application; try { $w.Visible = $false; $w.DisplayAlerts = 0; " +
    "$d = $w.Documents.Open($env:AGENT_SOURCE, $false, $true); $d.ExportAsFixedFormat($env:AGENT_TARGET, 17); $d.Close([ref]0) } finally { $w.Quit([ref]0) }";
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, AGENT_SOURCE: file, AGENT_TARGET: temp }, timeout: 90000 },
      (error, stdout, stderr) => {
        try {
          if (error || !fs.existsSync(temp)) throw new Error(`Word could not make the PDF. ${stderr.trim().split("\n")[0]}`);
          if (fs.existsSync(pdf)) backup(pdf);
          save(pdf, fs.readFileSync(temp));
          resolve({ success: true, pdf });
        } catch (problem) {
          reject(problem);
        } finally {
          fs.rmSync(temp, { force: true });
        }
      });
  });
}

module.exports = { readDocument, editWord, writeDocument, exportPdf, undoLastEdit, redoLastUndo, backup, save, lockedMessage, escapeXml, unescapeXml };
