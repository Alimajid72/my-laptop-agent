// pdf-editor.js
// Replaces text in a PDF: removes the old text and writes the new text in the same place,
// size, color and (as close as possible) font. Pictures, lines and all other text stay.

const fs = require("fs");
const path = require("path");
const { planReplacements, applyToText } = require("./find-text");

const WINDOWS_FONTS = path.join(process.env.WINDIR || "C:\\Windows", "Fonts");
const FONT_FILES = [ // [name in the PDF, normal, bold, italic, bold italic]
  [/calibri|carlito/i, "calibri", "calibrib", "calibrii", "calibriz"],
  [/georgia/i, "georgia", "georgiab", "georgiai", "georgiaz"],
  [/verdana|dejavusans/i, "verdana", "verdanab", "verdanai", "verdanaz"],
  [/segoe/i, "segoeui", "segoeuib", "segoeuii", "segoeuiz"],
  [/courier|mono|consol/i, "cour", "courbd", "couri", "courbi"],
  [/sans/i, "arial", "arialbd", "ariali", "arialbi"],
  [/times|serif|roman|garamond|cambria|minion|^cm|nimbusrom/i, "times", "timesbd", "timesi", "timesbi"],
  [/./, "arial", "arialbd", "ariali", "arialbi"],
];
const SMALLEST_SCALE = 0.75; // new text may be made up to 25% smaller to fit

function fontFileFor(font) {
  const name = font.getName().replace(/^[A-Z]{6}\+/, "");
  const bold = /bold|black|heavy|demi/i.test(name) || font.isBold();
  const italic = /italic|oblique/i.test(name) || font.isItalic();
  const row = FONT_FILES.find(([pattern]) => pattern.test(name)) || FONT_FILES[FONT_FILES.length - 1];
  return path.join(WINDOWS_FONTS, `${row[1 + (bold ? 1 : 0) + (italic ? 2 : 0)]}.ttf`);
}

// All characters of a page in reading order, with a line break after each line
function pageCharacters(page) {
  const chars = [];
  let line = 0;
  page.toStructuredText("preserve-whitespace").walk({
    onChar(c, origin, font, size, quad, color) {
      const info = {
        x: origin[0], y: origin[1], font: font.getName(), file: null, fontObject: font, size, color, line,
        left: Math.min(quad[0], quad[4]), right: Math.max(quad[2], quad[6]), flat: Math.abs(quad[1] - quad[3]) < 0.5,
      };
      // One entry per text position, so positions in the text and characters fit together
      for (const unit of c.split("")) chars.push({ ...info, c: unit });
    },
    endLine() {
      chars.push({ c: "\n", line });
      line++;
    },
  });
  return chars;
}

function openPdf(mupdf, data, file) {
  let doc;
  try {
    doc = mupdf.Document.openDocument(data, "application/pdf");
  } catch {
    throw new Error(`${path.basename(file)} is not a valid PDF.`);
  }
  if (doc.needsPassword()) throw new Error("This PDF is protected with a password, so it can't be edited.");
  const flags = doc.getTrailer().get("Root", "AcroForm", "SigFlags");
  if (flags.isNumber() && flags.asNumber() & 1) {
    throw new Error("This PDF has a digital signature. Editing would make the signature invalid, so it was not changed.");
  }
  return doc;
}

// Puts text into the available lines. Returns the rows, or null if it doesn't fit.
function wrap(text, lines, measure) {
  const rows = [""];
  for (const word of text.split(/(?<= )/)) {
    while (measure((rows[rows.length - 1] + word).trimEnd()) > lines[rows.length - 1].right - lines[rows.length - 1].x + 0.5) {
      if (rows.length === lines.length) return null;
      rows.push("");
    }
    rows[rows.length - 1] += word;
  }
  return rows;
}

async function replaceInPdf(data, file, replacements) {
  if (replacements.some((r) => /[\u0590-\u08FF\u0900-\u0DFF\uFB1D-\uFEFC\u3000-\u9FFF\uAC00-\uD7AF]/.test(r.replace || ""))) {
    throw new Error("Writing Urdu, Arabic, Hindi or Chinese letters into a PDF is not possible. Edit the original Word file and make a new PDF.");
  }
  const mupdf = await import("mupdf");
  const doc = openPdf(mupdf, data, file);

  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    const chars = pageCharacters(page);
    pages.push({ page, chars, text: chars.map((c) => c.c).join("") });
  }
  if (!pages.some((p) => p.text.trim())) throw new Error("This PDF has no real text (it is a scan or picture), so its text can't be edited.");
  const { found, counts } = planReplacements(pages.map((p) => p.text), replacements);

  const fonts = new Map(); // font file -> { font, ref, name }
  const loadFont = (fontFile) => {
    if (!fonts.has(fontFile)) {
      const font = new mupdf.Font(path.basename(fontFile, ".ttf"), fs.readFileSync(fontFile));
      fonts.set(fontFile, { font, ref: doc.addFont(font), name: `AgentF${Date.now().toString(36)}${fonts.size}` });
    }
    return fonts.get(fontFile);
  };
  const glyphs = (font, text) => [...text].map((c) => {
    const id = font.encodeCharacter(c.codePointAt(0));
    if (!id && c.trim()) throw new Error(`The sign "${c}" can't be written in this PDF. Nothing was changed.`);
    return id;
  });

  pages.forEach(({ page, chars }, i) => {
    if (!found[i].length) return;
    const visible = chars.filter((c) => c.c.trim());
    const [pageLeft, , pageRight] = page.getBounds();
    const margin = Math.max(Math.min(...visible.map((c) => c.left)) - pageLeft, 20);
    const rightEdge = Math.max(...visible.map((c) => c.right), pageRight - margin);
    const writes = [];
    const marks = [];

    found[i].forEach((match, number) => {
      const old = chars.slice(match.start, match.end).filter((c) => c.c !== "\n");
      const style = old[0];
      const lastOld = old[old.length - 1];
      if (old.some((c) => !c.flat)) throw new Error("This text is rotated in the PDF, so it can't be edited. Nothing was changed.");

      // Text right after it in the same style moves along, so there is no gap or overlap
      const stop = found[i][number + 1]?.start ?? chars.length;
      const tail = [];
      let previous = lastOld;
      for (let k = match.end; k < stop; k++) {
        const c = chars[k];
        if (c.c === "\n" || c.line !== lastOld.line || c.left - previous.right > c.size * 1.2) break;
        if (c.font !== style.font || Math.abs(c.size - style.size) > 0.2 || String(c.color) !== String(style.color)) break;
        tail.push(c);
        previous = c;
      }
      const moved = new Set([...old, ...tail]);
      const next = visible.filter((c) => !moved.has(c) && Math.abs(c.y - lastOld.y) < c.size * 0.5 && c.left >= previous.right - 1);
      const limit = next.length ? Math.min(...next.map((c) => c.left)) - 1 : rightEdge;

      // The place where the new text can go: every line the old text was on
      const lines = [...new Set(old.map((c) => c.line))].map((line) => {
        const part = old.filter((c) => c.line === line);
        return { x: part[0].x, y: part[0].y, right: part[part.length - 1].right };
      });
      lines[lines.length - 1].right = limit;

      const newText = (match.replace + tail.map((c) => c.c).join("")).replace(/\s+/g, " ").trimEnd();
      const used = loadFont(fontFileFor(style.fontObject));
      let rows = null;
      let size = style.size;
      for (let scale = 1; !rows && scale >= SMALLEST_SCALE - 0.001; scale -= 0.05) {
        size = style.size * scale;
        rows = wrap(newText, lines, (text) => glyphs(used.font, text).reduce((sum, g) => sum + used.font.advanceGlyph(g) * size, 0));
      }
      if (!rows) {
        throw new Error(`The new text "${match.replace.slice(0, 60)}" is too long for its place in the PDF. Nothing was changed. Use a shorter text, or edit the original Word file and make a new PDF.`);
      }
      rows.forEach((row, r) => {
        const hex = glyphs(used.font, row.trimEnd()).map((g) => g.toString(16).padStart(4, "0")).join("");
        if (hex) writes.push({ x: lines[r].x, y: lines[r].y, size, color: style.color, font: used, hex });
      });

      // Mark the old text for removal: a thin strip per line, so the lines above and below stay
      for (const line of new Set([...moved].map((c) => c.line))) {
        const part = [...moved].filter((c) => c.line === line);
        const { y, size: height } = part[0];
        marks.push([Math.min(...part.map((c) => c.left)) + 0.2, y - height * 0.35, Math.max(...part.map((c) => c.right)) - 0.2, y - height * 0.1]);
      }
    });

    for (const rect of marks) page.createAnnotation("Redact").setRect(rect);
    page.applyRedactions(false, 0, 0, 0); // removes text only; pictures, lines and backgrounds stay

    const object = page.getObject();
    let resources = object.getInheritable("Resources");
    if (!resources.isDictionary()) {
      object.put("Resources", doc.newDictionary());
      resources = object.get("Resources");
    }
    if (!resources.get("Font").isDictionary()) resources.put("Font", doc.newDictionary());

    const [a, b, c, d, e, f] = mupdf.Matrix.invert(page.getTransform());
    const n = (value) => Number(value.toFixed(4));
    let content = "\nQ\n";
    for (const w of writes) {
      resources.get("Font").put(w.font.name, w.font.ref);
      const color = `${w.color.map(n).join(" ")} ${{ 1: "g", 3: "rg", 4: "k" }[w.color.length]}`;
      const position = `${n(w.x * a + w.y * c + e)} ${n(w.x * b + w.y * d + f)}`;
      content += `q BT ${color} /${w.font.name} ${n(w.size)} Tf ${n(a)} ${n(b)} ${n(-c)} ${n(-d)} ${position} Tm <${w.hex}> Tj ET Q\n`;
    }
    const contents = doc.newArray();
    contents.push(doc.addStream("q\n", {}));
    const before = object.get("Contents");
    if (before.isArray()) before.forEach((item) => contents.push(item));
    else if (!before.isNull()) contents.push(before);
    contents.push(doc.addStream(content, {}));
    object.put("Contents", contents);
  });

  try {
    doc.subsetFonts();
  } catch {
    // only makes the file smaller
  }
  const result = Buffer.from(doc.saveToBuffer("garbage,compress").asUint8Array());

  // Check the result: exactly the wanted text must have changed, and nothing else
  const check = mupdf.Document.openDocument(result, "application/pdf");
  const letters = (text) => text.replace(/\s+/g, "").split("").sort().join("");
  pages.forEach(({ text }, i) => {
    const actual = pageCharacters(check.loadPage(i)).map((c) => c.c).join("");
    if (letters(applyToText(text, found[i])) !== letters(actual)) {
      throw new Error("The text could not be changed cleanly in this PDF, so the file was left as it was. Edit the original Word file and make a new PDF.");
    }
  });
  return { data: result, counts };
}

module.exports = { replaceInPdf };
