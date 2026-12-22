// tools.js
// The "hands" of the agent: functions Gemini can call to work with files and folders.
// Each tool has a definition (what Gemini sees) and a function (what really runs).

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, execFile, spawn } = require("child_process");
const { replaceText, setCells, readOther } = require("./editors");
const { readDocument, editWord, writeDocument, exportPdf, undoLastEdit, redoLastUndo } = require("./documents");
const media = require("./media");
const laptop = require("./laptop");

const LOG_FILE = path.join(__dirname, "actions.log");
const MAX_LIST_ITEMS = 200;      // max entries returned by list_folder
const MAX_SEARCH_RESULTS = 50;   // max matches returned by search_files
const SEARCH_TIME_LIMIT_MS = 20000;
const MAX_READ_CHARS = 20000;    // max characters returned by read_file
// Files with passwords or keys: never read (their text would go to Gemini) and never edited
const SECRET_FILES = /(^|\\)(\.env(\..+)?|id_(rsa|ed25519|ecdsa)|credentials(\.json)?|\.git-credentials|\.npmrc|\.pypirc)$|\.(pem|key|ppk|pfx|p12|kdbx)$|\\\.(ssh|aws|gnupg)\\/i;
const WRITABLE_EXTENSIONS = [".docx", ".txt", ".md", ".csv", ".json"]; // file types write_file may create
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"];
// Opening these starts a program, so the user is asked first
const PROGRAMS = /\.(exe|msi|msix|appx|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|scr|com|pif|reg|lnk|url|jar|py|pyw|cpl|msc)$/i;
const MAX_IMAGES = 40;           // max pictures shown in the chat at once

// Folders that search_files skips (system folders, caches) to stay fast
const SKIP_IN_SEARCH = new Set([
  "windows", "program files", "program files (x86)", "programdata", "$recycle.bin",
  "system volume information", "appdata", "node_modules", ".git", "$windows.~ws", "$winreagent",
]);

// ---------------------------------------------------------------------------
// Known folders (Desktop, Documents, ...) — read from Windows so OneDrive
// redirection is handled correctly.
// ---------------------------------------------------------------------------
function getKnownFolders() {
  const home = os.homedir();
  const folders = {
    Home: home,
    Desktop: path.join(home, "Desktop"),
    Documents: path.join(home, "Documents"),
    Downloads: path.join(home, "Downloads"),
    Pictures: path.join(home, "Pictures"),
    Music: path.join(home, "Music"),
    Videos: path.join(home, "Videos"),
  };
  try {
    const script =
      "[Environment]::GetFolderPath('Desktop');[Environment]::GetFolderPath('MyDocuments');" +
      "[Environment]::GetFolderPath('MyPictures');[Environment]::GetFolderPath('MyMusic');" +
      "[Environment]::GetFolderPath('MyVideos')";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 15000 });
    const [desktop, documents, pictures, music, videos] = out.split(/\r?\n/).map((s) => s.trim());
    if (desktop) folders.Desktop = desktop;
    if (documents) folders.Documents = documents;
    if (pictures) folders.Pictures = pictures;
    if (music) folders.Music = music;
    if (videos) folders.Videos = videos;
  } catch {
    // Fall back to the default paths above
  }
  return folders;
}

const KNOWN_FOLDERS = getKnownFolders();

// Folders the agent may never rename, move or delete inside
const PROTECTED_ROOTS = ["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData"];

// Folders that may never be renamed, moved or deleted themselves
const PROTECTED_ITEMS = [...Object.values(KNOWN_FOLDERS), __dirname];

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------
const lower = (p) => path.resolve(p).toLowerCase();

function isInside(child, parent) {
  const c = lower(child);
  const p = lower(parent);
  return c === p || c.startsWith(p.endsWith("\\") ? p : p + "\\");
}

// Throws if the agent is not allowed to change this item
function assertChangeAllowed(target, { self = false } = {}) {
  const full = path.resolve(target);
  if (self && lower(full) === lower(__dirname)) return; // the agent's own folder: moved only after the user's Yes
  if (path.parse(full).root.toLowerCase() === full.toLowerCase()) {
    throw new Error(`A whole drive (${full}) can't be changed.`);
  }
  if (PROTECTED_ROOTS.some((root) => isInside(full, root))) {
    throw new Error(`${full} is inside a Windows system folder, which the agent never changes.`);
  }
  if (PROTECTED_ITEMS.some((item) => lower(item) === lower(full))) {
    throw new Error(`${full} is a main user folder (or the agent's own folder) and can't be renamed, moved or deleted.`);
  }
  if (isInside(full, __dirname)) throw new Error("The agent can't change files in its own folder.");
}

// Turns "Desktop\Files", "~/Docs", "D:" or "%USERPROFILE%\x" into a full Windows path
function normalizePath(input) {
  if (!input || typeof input !== "string") throw new Error("A path is required.");
  let p = input.trim().replace(/^["']|["']$/g, "").replace(/\//g, "\\");
  p = p.replace(/%([^%]+)%/g, (m, name) => process.env[name] || m);
  if (p === "~" || p.startsWith("~\\")) p = os.homedir() + p.slice(1);
  if (/^[a-z]:$/i.test(p)) p += "\\";

  // A path that starts with a known folder name, e.g. "Desktop\Files"
  const first = p.split("\\")[0].toLowerCase();
  const known = Object.keys(KNOWN_FOLDERS).find((k) => k.toLowerCase() === first);
  if (known && !path.isAbsolute(p)) p = path.join(KNOWN_FOLDERS[known], p.slice(first.length));

  if (!path.isAbsolute(p)) p = path.join(os.homedir(), p);
  return path.resolve(p);
}

// Finds the closest existing item for each part of the path, so that
// "Desktop\files\cv" finds "Desktop\Files\CV 2026.pdf".
function resolveExisting(input) {
  const full = normalizePath(input);
  if (fs.existsSync(full)) return full;

  const root = path.parse(full).root;
  const parts = full.slice(root.length).split("\\").filter(Boolean);
  let current = root;

  for (const part of parts) {
    const exact = path.join(current, part);
    if (fs.existsSync(exact)) {
      current = exact;
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(current);
    } catch {
      throw new Error(`Not found: ${full} (could not open ${current}).`);
    }
    const want = part.toLowerCase();
    // "Files folder" means the folder "Files"
    const withoutWord = path.join(current, part.replace(/\s+folder$/i, ""));
    if (withoutWord !== exact && fs.existsSync(withoutWord)) {
      current = withoutWord;
      continue;
    }
    const noExt = (name) => name.toLowerCase().replace(/\.[^.]+$/, "");
    const candidates =
      [
        entries.filter((e) => e.toLowerCase() === want),
        entries.filter((e) => noExt(e) === want),
        entries.filter((e) => e.toLowerCase().startsWith(want)),
        entries.filter((e) => e.toLowerCase().includes(want)),
      ].find((list) => list.length > 0) || [];

    if (candidates.length === 1) {
      current = path.join(current, candidates[0]);
    } else if (candidates.length > 1) {
      throw new Error(
        `"${part}" matches several items in ${current}: ${candidates.slice(0, 15).join(", ")}. Ask the user which one.`
      );
    } else {
      throw new Error(`Not found: "${part}" does not exist in ${current}.`);
    }
  }
  return current;
}

function describe(fullPath) {
  const stat = fs.statSync(fullPath);
  return {
    name: path.basename(fullPath) || fullPath,
    path: fullPath,
    type: stat.isDirectory() ? "folder" : "file",
    size_kb: stat.isDirectory() ? undefined : Math.round(stat.size / 1024),
    modified: stat.mtime.toISOString().slice(0, 16).replace("T", " "),
  };
}

function logAction(action, from, to = "") {
  const line = `${new Date().toISOString()}\t${action}\t${from}${to ? "\t-> " + to : ""}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

// ---------------------------------------------------------------------------
// Tool functions
// ---------------------------------------------------------------------------
function listDrives() {
  const drives = [];
  for (let code = 65; code <= 90; code++) {
    const drive = String.fromCharCode(code) + ":\\";
    try {
      fs.accessSync(drive);
      drives.push(drive);
    } catch {
      // drive letter not in use
    }
  }
  return { drives };
}

function listFolder({ path: folder }) {
  const full = resolveExisting(folder);
  if (!fs.statSync(full).isDirectory()) throw new Error(`${full} is a file, not a folder.`);
  const items = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    try {
      items.push(describe(path.join(full, entry.name)));
    } catch {
      // skip items we can't read (permissions, broken links)
    }
  }
  items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1));
  return {
    folder: full,
    total_items: items.length,
    items: items.slice(0, MAX_LIST_ITEMS),
    note: items.length > MAX_LIST_ITEMS ? `Only the first ${MAX_LIST_ITEMS} items are shown.` : undefined,
  };
}

async function searchFiles({ query, folder, extension }) {
  if (!query && !extension) throw new Error("Give a name to search for, or a file extension.");
  const want = (query || "").toLowerCase();
  const ext = extension ? "." + extension.toLowerCase().replace(/^\./, "") : null;

  // Where to search: the given folder, or the user's home folder first, then every drive
  const starts = folder ? [resolveExisting(folder)] : [os.homedir(), ...listDrives().drives];
  const queue = [...new Set(starts)];
  const visited = new Set();
  const results = [];
  const deadline = Date.now() + SEARCH_TIME_LIMIT_MS;
  let timedOut = false;

  while (queue.length > 0 && results.length < MAX_SEARCH_RESULTS) {
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    // Read many folders at the same time; the results stay in the same order
    const batch = queue.splice(0, 64).filter((dir) => {
      const key = dir.toLowerCase();
      return !visited.has(key) && visited.add(key);
    });
    const contents = await Promise.all(batch.map((dir) =>
      fs.promises.readdir(dir, { withFileTypes: true }).then((entries) => entries.map((entry) => ({ dir, entry })), () => []))); // []: no permission
    for (const { dir, entry } of contents.flat()) {
      const name = entry.name.toLowerCase();
      const full = path.join(dir, entry.name);
      const nameMatches = !want || name.includes(want);
      const extMatches = !ext || (entry.isFile() && name.endsWith(ext));
      if (nameMatches && extMatches) {
        try {
          results.push(describe(full));
        } catch {
          // skip unreadable item
        }
        if (results.length >= MAX_SEARCH_RESULTS) break;
      }
      if (entry.isDirectory() && !SKIP_IN_SEARCH.has(name) && !entry.isSymbolicLink()) {
        queue.push(full);
      }
    }
  }

  return {
    searched_in: folder ? starts[0] : "whole laptop (home folder first, then all drives)",
    found: results.length,
    results,
    note: timedOut
      ? "The search stopped after the time limit; these are the results found so far."
      : results.length >= MAX_SEARCH_RESULTS
        ? `Stopped after ${MAX_SEARCH_RESULTS} results. Ask the user for a more specific name or folder.`
        : undefined,
  };
}

// The agent may not write inside its own folder (its code, API key and backups)
function assertWriteAllowed(file) {
  assertChangeAllowed(file);
}

function resolveWordFile(input) {
  const full = resolveExisting(input);
  if (path.extname(full).toLowerCase() !== ".docx") {
    throw new Error(`${full} is not a Word .docx file. If there is a .docx version of it, use that one.`);
  }
  assertWriteAllowed(full);
  return full;
}

async function editWordFile({ path: file, edits }) {
  const full = resolveWordFile(file);
  const result = await editWord(full, edits);
  logAction(`EDIT (${edits.length} change(s))`, full);
  return result;
}

async function writeFile({ path: file, content, overwrite = false }) {
  const full = normalizePath(file);
  if (!WRITABLE_EXTENSIONS.includes(path.extname(full).toLowerCase())) {
    throw new Error(`The file name must end in one of: ${WRITABLE_EXTENSIONS.join(", ")}.`);
  }
  assertWriteAllowed(full);
  const result = await writeDocument(full, content, overwrite);
  if (result.success) logAction(result.replaced_old_file ? "REPLACE_FILE" : "CREATE_FILE", full);
  return result;
}

async function wordToPdf({ path: file, overwrite = false }) {
  const full = resolveWordFile(file);
  const result = await exportPdf(full, overwrite);
  if (result.success) logAction("EXPORT_PDF", full, result.pdf);
  return result;
}

function resolveEditableFile(input) {
  const full = resolveExisting(input);
  if (fs.statSync(full).isDirectory()) throw new Error(`${full} is a folder, not a file.`);
  assertWriteAllowed(full);
  if (SECRET_FILES.test(full)) throw new Error("This file holds passwords or keys, so the agent doesn't read or change it.");
  return full;
}

async function replaceTextInFile({ path: file, replacements }) {
  const full = resolveEditableFile(file);
  const result = await replaceText(full, replacements);
  logAction(`REPLACE_TEXT (${replacements.length} change(s))`, full);
  return result;
}

async function editExcel({ path: file, cells }) {
  const full = resolveEditableFile(file);
  const result = await setCells(full, cells);
  logAction(`EDIT_EXCEL (${cells.length} cell(s))`, full);
  return result;
}

function undoEdit({ path: file }) {
  const full = resolveExisting(file);
  assertWriteAllowed(full);
  const result = undoLastEdit(full);
  logAction("UNDO_EDIT", full);
  return result;
}

function redoEdit({ path: file }) {
  const full = resolveExisting(file);
  assertWriteAllowed(full);
  const result = redoLastUndo(full);
  logAction("REDO_EDIT", full);
  return result;
}

async function readFile({ path: file }) {
  const full = resolveExisting(file);
  if (fs.statSync(full).isDirectory()) throw new Error(`${full} is a folder. Use list_folder instead.`);
  if (SECRET_FILES.test(full)) throw new Error("This file holds passwords or keys, so the agent doesn't read or change it.");
  const ext = path.extname(full).toLowerCase();
  if (ext === ".docx" || ext === ".pdf") return readDocument(full);
  const text = await readOther(full);
  return {
    path: full,
    content: text.slice(0, MAX_READ_CHARS),
    note: text.length > MAX_READ_CHARS ? `Only the first ${MAX_READ_CHARS} characters are shown.` : undefined,
  };
}

const isImage = (file) => IMAGE_EXTENSIONS.includes(path.extname(file).toLowerCase());

// Collects pictures to show inside the chat page (Gemini only sees the names)
function showImages({ folder, paths }) {
  let images = [];
  if (Array.isArray(paths) && paths.length > 0) {
    images = paths.map((p) => resolveExisting(p)).filter((p) => isImage(p) && fs.statSync(p).isFile());
  } else if (folder) {
    const full = resolveExisting(folder);
    if (!fs.statSync(full).isDirectory()) throw new Error(`${full} is a file, not a folder.`);
    images = fs
      .readdirSync(full)
      .filter(isImage)
      .map((name) => path.join(full, name))
      .filter((p) => fs.statSync(p).isFile());
  } else {
    throw new Error("Give a folder or a list of image paths.");
  }
  const total = images.length;
  images = images.slice(0, MAX_IMAGES);
  return {
    shown_in_chat: images.length,
    total_images: total,
    images: images.map((p) => ({ name: path.basename(p), path: p })),
    note: total > MAX_IMAGES ? `Only the first ${MAX_IMAGES} pictures are shown.` : undefined,
  };
}

function openFile({ path: target }) {
  const full = resolveExisting(target);
  // explorer.exe opens files with their default program and folders in File Explorer
  const child = spawn("explorer.exe", [full], { detached: true, stdio: "ignore" });
  child.unref();
  return { opened: full };
}

// Checks the destination; returns an error object (not thrown) when it exists,
// so the agent can ask the user before replacing it. A replaced item goes to the Recycle Bin.
async function checkDestination(dest, overwrite) {
  if (fs.existsSync(dest)) {
    if (!overwrite) {
      return {
        success: false,
        already_exists: dest,
        message: "An item with this name already exists. The app asks the user.",
      };
    }
    await sendToRecycleBin(dest);
  }
  return null;
}

// Works out what a rename would do, without doing it
function planRename({ path: target, new_name }) {
  const from = resolveExisting(target);
  assertChangeAllowed(from, { self: true });
  if (typeof new_name !== "string" || !new_name.trim() || /[\\/:*?"<>|]/.test(new_name)) {
    throw new Error('The new name can\'t be empty or contain \\ / : * ? " < > |');
  }
  if (SECRET_FILES.test(from)) throw new Error("This file holds passwords or keys, so the agent doesn't rename it.");
  // Keep the old extension if the user didn't give one, e.g. "CV" -> "Ali-CV.pdf"
  let name = new_name.trim();
  const oldExt = path.extname(from);
  if (fs.statSync(from).isFile() && oldExt && !path.extname(name)) name += oldExt;
  const to = path.join(path.dirname(from), name);
  assertChangeAllowed(to);
  return { from, to, replaces: lower(to) !== lower(from) && fs.existsSync(to) };
}

async function renameItem(args) {
  const { from, to, replaces } = planRename(args);
  if (isSelf(from)) throw new Error("Moving the agent's own folder needs the user's Yes first.");
  if (replaces) {
    const conflict = await checkDestination(to, args.overwrite);
    if (conflict) return conflict;
  }
  fs.renameSync(from, to);
  logAction("RENAME", from, to);
  return { success: true, from, to };
}

// Works out what a move or copy would do, without doing it
function planMove(action, { path: target, destination_folder }) {
  const from = resolveExisting(target);
  if (action === "MOVE") assertChangeAllowed(from, { self: true });
  // Use the closest existing destination folder, or a new one if it doesn't exist
  let destFolder;
  try {
    destFolder = resolveExisting(destination_folder);
  } catch {
    destFolder = normalizePath(destination_folder);
    assertChangeAllowed(destFolder);
  }
  if (fs.existsSync(destFolder) && !fs.statSync(destFolder).isDirectory()) throw new Error(`${destFolder} is a file, not a folder.`);
  if (isInside(destFolder, from)) throw new Error("A folder can't be moved or copied into itself.");
  const to = path.join(destFolder, path.basename(from));
  assertChangeAllowed(to);
  if (lower(to) === lower(from)) throw new Error("The item is already in that folder.");
  return { from, to, destFolder, replaces: fs.existsSync(to) };
}

async function moveOrCopy(action, args) {
  const { from, to, destFolder } = planMove(action, args);
  if (action === "MOVE" && isSelf(from)) throw new Error("Moving the agent's own folder needs the user's Yes first.");
  const conflict = await checkDestination(to, args.overwrite);
  if (conflict) return conflict;
  if (!fs.existsSync(destFolder)) {
    fs.mkdirSync(destFolder, { recursive: true });
    logAction("CREATE_FOLDER", destFolder);
  }

  if (action === "MOVE") {
    try {
      fs.renameSync(from, to);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      // Moving to another drive: copy, then remove the original
      fs.cpSync(from, to, { recursive: true });
      fs.rmSync(from, { recursive: true, force: true });
    }
  } else {
    fs.cpSync(from, to, { recursive: true });
  }
  logAction(action, from, to);
  return { success: true, from, to };
}

function createFolder({ path: folder }) {
  const full = normalizePath(folder);
  if (fs.existsSync(full)) return { success: true, folder: full, note: "The folder already existed." };
  assertChangeAllowed(full);
  fs.mkdirSync(full, { recursive: true });
  logAction("CREATE_FOLDER", full);
  return { success: true, folder: full };
}

// Checks the items before a delete is confirmed. Returns full paths.
function prepareDelete({ paths }) {
  const list = Array.isArray(paths) ? paths : [paths];
  if (list.length === 0) throw new Error("No items to delete.");
  return list.map((p) => {
    const full = resolveExisting(p);
    assertChangeAllowed(full);
    return full;
  });
}

// ---------------------------------------------------------------------------
// Videos, sound and pictures (the original always stays; the result is a new file)
// ---------------------------------------------------------------------------
function existingFile(input) {
  const full = resolveExisting(input);
  if (!fs.statSync(full).isFile()) throw new Error(`${full} is a folder, not a file.`);
  if (SECRET_FILES.test(full)) throw new Error("This file holds passwords or keys, so the agent doesn't read or change it.");
  return full;
}

// Where to save the result: the wanted name, or "Name (edited).mp4" next to the original
function resultFile(original, wanted, types) {
  const { dir, name } = path.parse(original);
  let file;
  if (wanted) {
    file = /[\\/]/.test(wanted) ? normalizePath(wanted) : path.join(dir, wanted);
    if (!path.extname(file)) file += types[0];
    if (!types.includes(path.extname(file).toLowerCase())) throw new Error(`The new file must end in: ${types.join(", ")}.`);
  } else {
    file = path.join(dir, `${name} (edited)${types[0]}`);
    for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${name} (edited ${i})${types[0]}`);
  }
  assertWriteAllowed(file);
  return file;
}

async function makeMedia(originals, save, overwrite, work) {
  if (originals.some((file) => lower(file) === lower(save))) throw new Error("The original stays as it is. Save the result under another name.");
  if (!fs.existsSync(save)) {
    const details = await work(save);
    logAction("CREATE_MEDIA", originals.join(" + "), save);
    return { success: true, saved: save, ...details, note: "The original file was not changed." };
  }
  const conflict = await checkDestination(save, false);
  if (!overwrite) return conflict;
  // Make the new file first, so the old one goes to the Recycle Bin only if everything worked
  const fresh = path.join(path.dirname(save), `new-${Date.now()}${path.extname(save)}`);
  const details = await work(fresh);
  await sendToRecycleBin(save);
  fs.renameSync(fresh, save);
  logAction("CREATE_MEDIA", originals.join(" + "), save);
  return { success: true, saved: save, ...details, note: "The original file was not changed." };
}

async function editVideoFile({ clips, music, output, overwrite, ...options }) {
  if (!Array.isArray(clips) || clips.length === 0) throw new Error("Give at least one video or picture in clips.");
  const parts = clips.map((clip) => ({ ...clip, path: existingFile(clip.path) }));
  if (options.not_possible) {
    openFile({ path: parts[0].path });
    return {
      success: true, changed: false, opened: parts[0].path,
      message: `This change is not possible with the agent: ${options.not_possible}. The video was not changed; it is now open on the user's screen. Say both honestly, and offer to start the video editor Clipchamp (open_app).`,
    };
  }
  const song = music ? existingFile(music) : undefined;
  const originals = [...new Set([...parts.map((p) => p.path), ...(song ? [song] : [])])];
  const save = resultFile(parts[0].path, output, [".mp4"]);
  return makeMedia(originals, save, overwrite, (target) => media.editVideo({ ...options, clips: parts, music: song, save: target }));
}

async function saveAudioFile({ path: file, output, start, end, overwrite }) {
  const full = existingFile(file);
  const save = resultFile(full, output, [".mp3", ".m4a", ".wav"]);
  return makeMedia([full], save, overwrite, (target) => media.saveAudio({ file: full, start, end, save: target }));
}

async function editPictureFile({ path: file, output, overwrite, ...options }) {
  const full = existingFile(file);
  const own = path.extname(full).toLowerCase();
  const save = resultFile(full, output, [...new Set([media.PICTURES.includes(own) ? own : ".png", ...media.PICTURES])]);
  return makeMedia([full], save, overwrite, (target) => media.editPicture({ ...options, file: full, save: target }));
}

// ---------------------------------------------------------------------------
// Permission: these actions are only prepared. server.js runs them after the user's Yes.
// ---------------------------------------------------------------------------
const shortPath = (p) => path.normalize(String(p)).replace(os.homedir() + "\\", "");

// Returns what the user must agree to, or null if the action may run directly
function askFirst(name, args = {}) {
  if (name === "rename_item" || name === "move_item") {
    const plan = name === "rename_item" ? planRename(args) : planMove("MOVE", args);
    if (isSelf(plan.from)) {
      if (plan.replaces && !isEmptyFolder(plan.to)) throw new Error(`${plan.to} already exists and isn't empty. Choose another name or place.`);
      return [{
        name: "move_agent",
        args: { to: plan.to },
        label: `Move the agent's own folder to ${shortPath(plan.to)}`,
        detail: "The agent closes, moves its folder and starts again from the new place. The page reopens in about 15 seconds.",
      }];
    }
  }
  if (name === "delete_item") {
    return prepareDelete(args).map((full) => ({ name, args: { paths: [full] }, label: `Delete ${shortPath(full)} (to the Recycle Bin)` }));
  }
  if (name === "run_command") {
    const command = laptop.checkCommand(args.command);
    return [{ name, args: { command }, label: args.purpose || "Run a command on the laptop", detail: command }];
  }
  if (name === "open_file") {
    const full = resolveExisting(args.path);
    if (fs.statSync(full).isFile() && PROGRAMS.test(full)) return [{ name, args: { path: full }, label: `Start the program ${shortPath(full)}` }];
  }
  // A very long address could carry text from a file to a website
  if (name === "open_website" && String(args.url).length > 200) return [{ name, args, label: "Open this website", detail: String(args.url) }];
  return null;
}

// Runs one action the user has agreed to
async function runApproved({ name, args }) {
  if (name === "move_agent") return moveAgent(args.to);
  if (name === "delete_item") {
    await sendToRecycleBin(args.paths[0]);
    return { success: true, deleted: args.paths[0] };
  }
  if (name === "run_command") logAction("COMMAND", args.command.replace(/\s+/g, " "));
  return runTool(name, args);
}

const isEmptyFolder = (p) => { try { return fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0; } catch { return false; } };
const isSelf = (p) => lower(p) === lower(__dirname);

// Moves the agent's own folder. A running program can't move its own folder, so a small helper
// (started separately) closes the agent, moves the folder and starts start.bat from the new place.
// If the move fails, it starts the agent again from the old place.
function moveAgent(to) {
  const from = __dirname;
  if (isEmptyFolder(to)) fs.rmdirSync(to); // an empty folder with the same name is simply replaced
  if (fs.existsSync(to)) throw new Error(`${to} already exists.`);
  if (isInside(to, from)) throw new Error("A folder can't be moved into itself.");
  assertChangeAllowed(to);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Start-Sleep -Seconds 3", // lets the agent's answer reach the page
    // Find the black start.bat window that runs the agent (it holds the folder open too)
    "$top = [int]$env:AGENT_PID",
    "$chain = @($top)",
    "while ($true) {",
    "  $parent = (Get-CimInstance Win32_Process -Filter \"ProcessId=$top\").ParentProcessId",
    "  $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$parent\" -ErrorAction SilentlyContinue",
    "  if (-not $p -or ($p.Name -ne 'cmd.exe' -and $p.Name -ne 'node.exe')) { break }",
    "  $top = $parent",
    "  $chain += $top",
    "}",
    // Stop only the agent and its window (not this helper, which the agent started)
    "foreach ($id in $chain) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }",
    // Old start.bat windows of this folder (waiting at "Press any key") also hold the folder: close them
    "$bat = (Join-Path $env:AGENT_FROM 'start.bat').ToLower()",
    "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($bat) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "$moved = $false",
    "for ($i = 0; $i -lt 20 -and -not $moved; $i++) {",
    "  Start-Sleep -Seconds 1",
    "  try {",
    "    New-Item -ItemType Directory -Force -Path (Split-Path $env:AGENT_TO) | Out-Null",
    "    Move-Item -LiteralPath $env:AGENT_FROM -Destination $env:AGENT_TO",
    "    $moved = $true",
    "  } catch { $err = $_.Exception.Message }",
    "}",
    "$where = if ($moved) { $env:AGENT_TO } else { $env:AGENT_FROM }",
    // If it failed: which other programs work in this folder? (for the message to the user)
    "if (-not $moved) { $from = $env:AGENT_FROM.ToLower(); $users = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($from) -and $_.Name -ne 'cmd.exe' } | ForEach-Object { $_.Name } | Sort-Object -Unique; if ($users) { $err = $err + ' Programs using the folder: ' + ($users -join ', ') + '.' } }",
    "$tab = [char]9",
    "$line = (Get-Date).ToString('o') + $tab + $(if ($moved) { 'MOVE_AGENT' } else { 'MOVE_AGENT_FAILED ' + $err }) + $tab + $env:AGENT_FROM + ' -> ' + $env:AGENT_TO",
    "Add-Content -LiteralPath (Join-Path $where 'actions.log') -Value $line",
    "Start-Process -FilePath (Join-Path $where 'start.bat') -WorkingDirectory $where",
  ].join("\n");
  const scriptFile = path.join(os.tmpdir(), "laptop-agent-move.ps1");
  fs.writeFileSync(scriptFile, script);
  // Start-Process makes the helper independent of the agent, so it keeps running when the agent closes
  const starter = `Start-Process powershell.exe -WindowStyle Hidden -WorkingDirectory $env:TEMP -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $env:AGENT_SCRIPT + '"')`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", starter], {
    stdio: "ignore",
    windowsHide: true,
    cwd: os.tmpdir(),
    env: { ...process.env, AGENT_PID: String(process.pid), AGENT_FROM: from, AGENT_TO: to, AGENT_SCRIPT: scriptFile },
  });
  child.on("error", () => {});
  return {
    success: true,
    from,
    to,
    done: false,
    note: "NOT DONE YET. The move has only been started: the agent closes now, then tries to move its folder. Tell the user exactly this: the agent closes now and moves its folder; in about 15 seconds a new page opens and shows whether the move worked. Do not say that the folder has been moved.",
  };
}

// Sends one item to the Recycle Bin (runs only after the user clicks Yes)
function sendToRecycleBin(fullPath) {
  assertChangeAllowed(fullPath);
  const isFolder = fs.statSync(fullPath).isDirectory();
  const method = isFolder ? "DeleteDirectory" : "DeleteFile";
  // The path is passed as an environment variable, never inside the command text
  const script =
    "Add-Type -AssemblyName Microsoft.VisualBasic; " +
    `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}($env:AGENT_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, AGENT_TARGET: fullPath }, timeout: 60000 },
      (error, stdout, stderr) => {
        if (error || fs.existsSync(fullPath)) {
          return reject(new Error(stderr.trim() || `Could not delete ${fullPath}.`));
        }
        logAction("DELETE (Recycle Bin)", fullPath);
        resolve(fullPath);
      }
    );
  });
}

// ---------------------------------------------------------------------------
// Tool definitions sent to Gemini
// ---------------------------------------------------------------------------
const pathParam = (description) => ({ type: "string", description });

const toolDefinitions = [
  {
    type: "function",
    name: "list_drives",
    description: "List the drives on the laptop, such as C:\\ and D:\\.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "list_folder",
    description: "List the files and folders inside a folder, with type, size and last modified date.",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the folder, e.g. C:\\Users\\Name\\Desktop\\Files") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "search_files",
    description:
      "Search for files or folders whose name contains the query. Searches inside 'folder' if given, otherwise the whole laptop. Can filter by file extension.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of the file or folder name, e.g. 'cv' or 'salary'" },
        folder: pathParam("Optional full path of the folder to search in"),
        extension: { type: "string", description: "Optional file extension filter, e.g. 'pdf' or 'xlsx'" },
      },
    },
  },
  {
    type: "function",
    name: "read_file",
    description:
      "Read the text of any file that contains text: Word, PDF, Excel, PowerPoint, and all text and code files. Word paragraphs are returned with their numbers, which edit_word needs.",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the file") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "replace_text",
    description:
      "Replace or remove text in ANY file that contains text and save it: PDF, Word, Excel, PowerPoint, and every text or code file. Use this when the user says 'remove this and write that', 'change X to Y' or 'delete this word'. The design stays the same. Read the file first if you don't know the exact text. Put all changes in one call. A backup is made automatically.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the file"),
        replacements: {
          type: "array",
          items: {
            type: "object",
            properties: {
              find: { type: "string", description: "The old text, exactly as it is in the file. Every place where it occurs is changed, so include some words around it if only one place is meant." },
              replace: { type: "string", description: "The new text. Empty to only remove the old text." },
            },
            required: ["find", "replace"],
          },
        },
      },
      required: ["path", "replacements"],
    },
  },
  {
    type: "function",
    name: "edit_excel",
    description: "Write values or formulas into cells of an Excel file (.xlsx, .xlsm, .xls), also into empty cells, and save it. Read the file first to see the cells. A backup is made automatically.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the Excel file"),
        cells: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sheet: { type: "string", description: "Sheet name. Leave out for the first visible sheet." },
              cell: { type: "string", description: "Cell name, e.g. B5" },
              value: { type: "string", description: "The new value: text, a number like 1250.5, a date like 2026-12-31, or a formula like =SUM(B2:B9). Empty to clear the cell." },
            },
            required: ["cell", "value"],
          },
        },
      },
      required: ["path", "cells"],
    },
  },
  {
    type: "function",
    name: "edit_word",
    description:
      "Add, rewrite or delete whole paragraphs in a Word document (.docx). For changing only some words, use replace_text. The design (fonts, colors, bullets) stays the same. Always read_file first to get the paragraph numbers. Put ALL changes in one call. A backup is made automatically.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the .docx file"),
        edits: {
          type: "array",
          description: "The changes. All paragraph numbers are the numbers from the last read_file, even when you add or delete paragraphs.",
          items: {
            type: "object",
            properties: {
              action: { type: "string", enum: ["replace", "insert_after", "insert_before", "delete"] },
              paragraph: { type: "integer", description: "Number of the paragraph to change, or to insert next to" },
              text: {
                type: "string",
                description: "The new text (not for delete). Use **bold** for bold parts, as in the read_file result. To add a whole block, put all its lines in ONE insert_after edit: first the title line, then each bullet on a new line starting with '- '. Example for two projects: **Shop Bot** | Python\\n- Built a bot.\\n**Photo App** | React\\n- Built an app. The right design for titles and bullets is chosen automatically.",
              },
              format_like: {
                type: "integer",
                description: "Optional, for a single inserted line: number of an existing paragraph whose design to copy",
              },
            },
            required: ["action", "paragraph"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
  {
    type: "function",
    name: "write_file",
    description:
      "Create a new file with content you write: a Word document (.docx) or a text file (.txt, .md, .csv, .json). For .docx use '# ' title, '## ' heading, '- ' bullet and **bold**. Not for changing an existing Word file: use edit_word for that.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the new file, including the extension"),
        content: { type: "string", description: "The complete content of the file" },
      },
      required: ["path", "content"],
    },
  },
  {
    type: "function",
    name: "word_to_pdf",
    description: "Save a Word document (.docx) as a PDF with the same name in the same folder.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the .docx file"),
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "redo_edit",
    description: "Take back the last undo_edit of a file: the version from before the undo comes back. Not possible after a new edit of the file.",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the file") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "undo_edit",
    description: "Undo the last change you made to a file's content (replace_text, edit_excel, edit_word, write_file or word_to_pdf) by restoring its backup.",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the file") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "look_at_file",
    description: "Look at a picture, scanned PDF or video, or listen to a sound file, and answer a question about it: what is in it, which text is written on it, what is said. For normal documents use read_file.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the file (up to 14 MB)"),
        question: { type: "string", description: "What you want to know, e.g. 'Write down all text in this picture'" },
      },
      required: ["path", "question"],
    },
  },
  {
    type: "function",
    name: "video_info",
    description: "Length in seconds, width, height and sound of a video.",
    parameters: { type: "object", properties: { path: pathParam("Full Windows path of the video") }, required: ["path"] },
  },
  {
    type: "function",
    name: "edit_video",
    description:
      "Make a new MP4 video from one or more videos and pictures: cut, remove a part, join videos, make a slideshow, mute, add music, write text on it, turn, make smaller. The original stays. To keep only 0:10-0:30, give one clip with start and end. To remove a part from the middle, give the same video twice: once until the part, once from after it. Do all changes in one call. If the user wants something this tool can't do (speed, slow motion, transitions, effects, removing objects), call it with not_possible: it then opens the video for the user.",
    parameters: {
      type: "object",
      properties: {
        clips: {
          type: "array",
          description: "The videos and pictures in the order they should play",
          items: {
            type: "object",
            properties: {
              path: pathParam("Full Windows path of the video or picture"),
              start: { type: "string", description: "Video: start at this time, e.g. 0:10. Leave out for the beginning." },
              end: { type: "string", description: "Video: stop at this time, e.g. 1:30. Leave out for the end." },
              seconds: { type: "number", description: "Picture: how long it is shown (standard 4)" },
            },
            required: ["path"],
          },
        },
        output: { type: "string", description: "Name or full path of the new .mp4. Leave out for 'Name (edited).mp4' next to the original." },
        mute: { type: "boolean", description: "Remove the original sound" },
        volume: { type: "number", description: "Volume of the original sound, 0 to 1" },
        music: pathParam("Optional sound file to play in the background; short music is repeated"),
        music_volume: { type: "number", description: "Volume of the music, 0 to 1 (standard 0.5)" },
        text: { type: "string", description: "Text to write on the video, in any language" },
        text_position: { type: "string", enum: ["top", "middle", "bottom"] },
        text_start: { type: "string", description: "When the text appears, e.g. 0:02. Leave out for the beginning." },
        text_end: { type: "string", description: "When the text disappears. Leave out for the end." },
        rotate: { type: "integer", description: "Turn clockwise: 90, 180 or 270" },
        height: { type: "integer", description: "New height in pixels, e.g. 720 or 480, to make the file smaller" },
        not_possible: { type: "string", description: "The wished change that this tool can't do, e.g. 'double speed'. No new video is made; the video is opened on the screen instead." },
      },
      required: ["clips"],
    },
  },
  {
    type: "function",
    name: "save_audio",
    description: "Save the sound of a video or sound file as a new .mp3, .m4a or .wav, whole or only a part. The original stays.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the video or sound file"),
        output: { type: "string", description: "Name or full path of the new file. Leave out for 'Name (edited).mp3'." },
        start: { type: "string", description: "Start time, e.g. 0:10" },
        end: { type: "string", description: "End time, e.g. 1:30" },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "edit_picture",
    description: "Make a changed copy of a picture (jpg, png, bmp, gif): turn, crop, change the size, black and white, write text on it, or save as another type. The original stays.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the picture"),
        output: { type: "string", description: "Name or full path of the new picture; its ending sets the type, e.g. photo.png. Leave out for 'Name (edited)'." },
        rotate: { type: "integer", description: "Turn clockwise: 90, 180 or 270" },
        crop: {
          type: "object",
          description: "The part to keep, in pixels from the top left corner",
          properties: { x: { type: "integer" }, y: { type: "integer" }, width: { type: "integer" }, height: { type: "integer" } },
          required: ["x", "y", "width", "height"],
        },
        width: { type: "integer", description: "New width in pixels. With only width or height, the shape stays the same." },
        height: { type: "integer", description: "New height in pixels" },
        black_white: { type: "boolean" },
        text: { type: "string", description: "Text to write on the picture, in any language" },
        text_position: { type: "string", enum: ["top", "middle", "bottom"] },
      },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "open_app",
    description: "Start a program from the Start menu, e.g. Word, Chrome, Calculator, Settings, Clipchamp.",
    parameters: { type: "object", properties: { name: { type: "string", description: "Name of the program" } }, required: ["name"] },
  },
  {
    type: "function",
    name: "open_website",
    description: "Open a website in the browser. For a search, use an address like https://www.google.com/search?q=...",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
  {
    type: "function",
    name: "run_command",
    description:
      "Run a Windows PowerShell 5.1 command for anything the other tools can't do: ZIP files, system information, settings, volume, printing, closing a program, installed programs, network, and so on. The app shows the user the command and runs it only after Yes; then you get its output. Not for deleting: use delete_item. No administrator rights.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The complete command. It must not wait for input." },
        purpose: { type: "string", description: "One short sentence in the user's language that says honestly what the command does" },
      },
      required: ["command", "purpose"],
    },
  },
  {
    type: "function",
    name: "show_images",
    description:
      "Show pictures (jpg, png, gif, webp, bmp) inside the chat page as a gallery. Use this when the user asks to show, see or view pictures/images/photos here. Give a folder to show all its pictures, or a list of image paths.",
    parameters: {
      type: "object",
      properties: {
        folder: pathParam("Full Windows path of a folder whose pictures to show"),
        paths: { type: "array", items: { type: "string" }, description: "Full Windows paths of specific pictures to show" },
      },
    },
  },
  {
    type: "function",
    name: "open_file",
    description: "Open any file with its default Windows program (videos, music, pictures, documents, ...), or open a folder in File Explorer.",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the file or folder") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "rename_item",
    description: "Rename a file or folder (it stays in the same folder). The file extension is kept if the new name has none. If an item with the new name already exists, the app asks the user. Works for the agent's own folder too (the app asks, then moves itself and restarts).",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the file or folder to rename"),
        new_name: { type: "string", description: "The new name only, not a full path" },
      },
      required: ["path", "new_name"],
    },
  },
  {
    type: "function",
    name: "move_item",
    description: "Move a file or folder into another folder. The destination folder is created if it doesn't exist. If an item with the same name is already there, the app asks the user. Works for the agent's own folder too (the app asks, then moves itself and restarts).",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the file or folder to move"),
        destination_folder: pathParam("Full Windows path of the folder to move it into"),
      },
      required: ["path", "destination_folder"],
    },
  },
  {
    type: "function",
    name: "copy_item",
    description: "Copy a file or folder into another folder. The destination folder is created if it doesn't exist.",
    parameters: {
      type: "object",
      properties: {
        path: pathParam("Full Windows path of the file or folder to copy"),
        destination_folder: pathParam("Full Windows path of the folder to copy it into"),
      },
      required: ["path", "destination_folder"],
    },
  },
  {
    type: "function",
    name: "create_folder",
    description: "Create a new folder (parent folders are created too).",
    parameters: {
      type: "object",
      properties: { path: pathParam("Full Windows path of the new folder") },
      required: ["path"],
    },
  },
  {
    type: "function",
    name: "delete_item",
    description:
      "Delete files or folders by sending them to the Recycle Bin. The app first asks the user with Yes/No buttons.",
    parameters: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Full Windows paths of the items to delete" },
      },
      required: ["paths"],
    },
  },
];

// Short human-readable description of a tool call, shown in the chat
function describeCall(name, args = {}) {
  const short = (p) => (p ? path.normalize(String(p)).replace(os.homedir() + "\\", "") : "");
  switch (name) {
    case "list_drives": return "Checking the drives";
    case "list_folder": return `Opening ${short(args.path)}`;
    case "search_files":
      return `Searching for "${args.query || "*." + args.extension}"${args.folder ? " in " + short(args.folder) : " on the whole laptop"}`;
    case "read_file": return `Reading ${short(args.path)}`;
    case "edit_word":
    case "edit_excel":
    case "replace_text": return `Editing ${short(args.path)}`;
    case "write_file": return `Writing ${short(args.path)}`;
    case "word_to_pdf": return `Making a PDF of ${short(args.path)}`;
    case "undo_edit": return `Undoing the last change to ${short(args.path)}`;
    case "redo_edit": return `Taking back the undo of ${short(args.path)}`;
    case "show_images": return `Showing pictures${args.folder ? " from " + short(args.folder) : ""}`;
    case "open_file": return `Opening ${short(args.path)}`;
    case "rename_item": return `Renaming ${short(args.path)} to ${args.new_name}`;
    case "move_item": return `Moving ${short(args.path)} to ${short(args.destination_folder)}`;
    case "copy_item": return `Copying ${short(args.path)} to ${short(args.destination_folder)}`;
    case "create_folder": return `Creating folder ${short(args.path)}`;
    case "delete_item": return "Deleting";
    case "look_at_file": return `Looking at ${short(args.path)}`;
    case "video_info": return `Checking the video ${short(args.path)}`;
    case "edit_video": return args.not_possible ? `Opening ${short(args.clips?.[0]?.path)}` : `Making a video from ${[...new Set((args.clips || []).map((c) => short(c.path)))].join(", ")}`;
    case "save_audio": return `Saving the sound of ${short(args.path)}`;
    case "edit_picture": return `Editing a copy of ${short(args.path)}`;
    case "open_app": return `Starting ${args.name}`;
    case "open_website": return `Opening ${args.url}`;
    case "run_command": return args.purpose || "Running a command";
    default: return name;
  }
}

// Runs a tool by name (may return a promise). For actions that need a Yes, server.js calls askFirst() before.
function runTool(name, args = {}) {
  switch (name) {
    case "list_drives": return listDrives();
    case "list_folder": return listFolder(args);
    case "search_files": return searchFiles(args);
    case "read_file": return readFile(args);
    case "edit_word": return editWordFile(args);
    case "replace_text": return replaceTextInFile(args);
    case "edit_excel": return editExcel(args);
    case "write_file": return writeFile(args);
    case "word_to_pdf": return wordToPdf(args);
    case "undo_edit": return undoEdit(args);
    case "redo_edit": return redoEdit(args);
    case "show_images": return showImages(args);
    case "video_info": return media.videoInfo(existingFile(args.path));
    case "edit_video": return editVideoFile(args);
    case "save_audio": return saveAudioFile(args);
    case "edit_picture": return editPictureFile(args);
    case "open_app": return laptop.openApp(args);
    case "open_website": return laptop.openWebsite(args);
    case "run_command": return laptop.runCommand(args);
    case "open_file": return openFile(args);
    case "rename_item": return renameItem(args);
    case "move_item": return moveOrCopy("MOVE", args);
    case "copy_item": return moveOrCopy("COPY", args);
    case "create_folder": return createFolder(args);
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

module.exports = { KNOWN_FOLDERS, IMAGE_EXTENSIONS, toolDefinitions, runTool, describeCall, askFirst, runApproved, existingFile, forGemini: media.forGemini };
