// find-text.js
// Finds the text the user wants to replace, in any kind of file.

const LETTER = "[\\p{L}\\p{N}\\p{M}_]";

// Ways to look for a text, strictest first: whole word, any capitals, part of a word
function patterns(find) {
  const text = find.trim();
  const core = text.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const start = new RegExp(`^${LETTER}`, "u").test(text) ? `(?<!${LETTER})` : "";
  const end = new RegExp(`${LETTER}$`, "u").test(text) ? `(?!${LETTER})` : "";
  return [
    new RegExp(start + core + end, "gu"),
    new RegExp(start + core + end, "giu"),
    new RegExp(core, "gu"),
    new RegExp(core, "giu"),
  ];
}

// units: pieces of text (paragraphs, cells, pages). Returns the matches for each unit.
// Everything is searched in the original text, so "A to B" and "B to A" can be done in one go.
function planReplacements(units, replacements) {
  if (!Array.isArray(replacements) || replacements.length === 0) throw new Error("Give at least one replacement.");
  const found = units.map(() => []);
  const counts = [];
  const missing = [];
  for (const { find, replace } of replacements) {
    if (typeof find !== "string" || !find.trim()) throw new Error("Each replacement needs the text to find.");
    if (typeof replace !== "string") throw new Error("Each replacement needs the new text (use an empty text to only remove it).");
    const pattern = patterns(find).find((p) => units.some((u) => u.search(p) >= 0));
    let times = 0;
    if (pattern) {
      units.forEach((unit, i) => {
        for (const m of unit.matchAll(pattern)) {
          const start = m.index;
          let end = start + m[0].length;
          // Removing a word also removes one of the two spaces around it
          const spaceBefore = start === 0 || /\s/.test(unit[start - 1]);
          if ((replace === "" || /\s$/.test(find)) && spaceBefore && unit[end] === " ") end++;
          if (found[i].some((f) => start < f.end && end > f.start)) continue;
          found[i].push({ start, end, replace });
          times++;
        }
      });
    }
    if (times === 0) missing.push(find);
    counts.push({ find, replace, times });
  }
  if (missing.length) {
    throw new Error(`Not found in the file: ${missing.map((m) => `"${m}"`).join(", ")}. Nothing was changed. Use read_file and copy the text exactly as it is there.`);
  }
  found.forEach((list) => list.sort((a, b) => a.start - b.start));
  return { found, counts };
}

function applyToText(text, matches) {
  let out = "";
  let position = 0;
  for (const m of matches) {
    out += text.slice(position, m.start) + m.replace;
    position = m.end;
  }
  return out + text.slice(position);
}

module.exports = { planReplacements, applyToText };
