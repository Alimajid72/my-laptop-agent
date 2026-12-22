// media.js
// Edits videos, sound and pictures with media.ps1 (built into Windows, nothing to install).
// The original file is never changed: the result is always a new file.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const VIDEOS = [".mp4", ".mov", ".m4v", ".avi", ".wmv", ".mkv", ".webm", ".3gp"];
const SOUNDS = [".mp3", ".m4a", ".wav", ".wma", ".aac", ".flac"];
const PICTURES = [".jpg", ".jpeg", ".png", ".bmp", ".gif"];
const TIME_LIMIT_MS = 30 * 60 * 1000;
const MAX_LOOK_BYTES = 14 * 1024 * 1024; // bigger files can't be sent to Gemini in one message

// File types Gemini can see or hear
const LOOK_TYPES = {
  ".jpg": ["image", "image/jpeg"], ".jpeg": ["image", "image/jpeg"], ".png": ["image", "image/png"], ".webp": ["image", "image/webp"],
  ".heic": ["image", "image/heic"], ".bmp": ["image", "image/bmp"], ".pdf": ["document", "application/pdf"],
  ".mp3": ["audio", "audio/mp3"], ".wav": ["audio", "audio/wav"], ".m4a": ["audio", "audio/m4a"], ".aac": ["audio", "audio/aac"],
  ".flac": ["audio", "audio/flac"], ".ogg": ["audio", "audio/ogg"],
  ".mp4": ["video", "video/mp4"], ".mov": ["video", "video/mov"], ".avi": ["video", "video/avi"], ".webm": ["video", "video/webm"],
  ".wmv": ["video", "video/wmv"], ".mpg": ["video", "video/mpg"], ".3gp": ["video", "video/3gpp"],
};

const extension = (file) => path.extname(file).toLowerCase();

// Runs one job in a temporary folder. If "save" is given, the finished file is put there.
async function runMedia(job, save) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laptop-agent-"));
  try {
    const report = path.join(dir, "report.json");
    const out = save ? path.join(dir, `result${extension(save)}`) : undefined;
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ ...job, out, report }), "utf8");
    await new Promise((resolve, reject) => {
      execFile("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "media.ps1")],
        { env: { ...process.env, AGENT_JOB: path.join(dir, "job.json") }, timeout: TIME_LIMIT_MS },
        (error, stdout, stderr) => {
          if (!error && fs.existsSync(report)) return resolve();
          reject(new Error((stderr || "").trim().split(/\r?\n/)[0] || "Windows could not finish this job. The file may be damaged or of an unknown type."));
        });
    });
    if (save) {
      fs.mkdirSync(path.dirname(save), { recursive: true });
      const temp = `${save}.agent-tmp`;
      try {
        fs.copyFileSync(out, temp);
        fs.renameSync(temp, save);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
    return JSON.parse(fs.readFileSync(report, "utf8"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isEmpty = (value) => value === undefined || value === null || value === "";

// "1:30" -> 90, "12.5" -> 12.5
function seconds(value, name) {
  if (isEmpty(value)) return undefined;
  const text = String(value).trim();
  if (!/^(\d+:){0,2}\d+(\.\d+)?$/.test(text)) throw new Error(`${name} must be a time like 12.5, 1:30 or 1:02:30.`);
  return text.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
}

function choose(value, allowed, name, standard) {
  if (isEmpty(value)) return standard;
  const found = allowed.find((a) => String(a) === String(value).toLowerCase());
  if (found === undefined) throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  return found;
}

function between(value, low, high, name, standard) {
  if (isEmpty(value)) return standard;
  const number = Number(value);
  if (!(number >= low && number <= high)) throw new Error(`${name} must be between ${low} and ${high}.`);
  return number;
}

function mustBe(file, types, what) {
  if (!types.includes(extension(file))) throw new Error(`${path.basename(file)} is not a ${what} this tool can work with (${types.join(", ")}).`);
}

// clips: [{ path, start, end, seconds }], all paths already checked by tools.js
async function editVideo({ clips, music, save, ...options }) {
  const parts = clips.map((clip) => {
    mustBe(clip.path, [...VIDEOS, ...PICTURES], "video or picture");
    const picture = PICTURES.includes(extension(clip.path));
    return picture
      ? { path: clip.path, picture, seconds: between(clip.seconds, 0.5, 600, "seconds", 4) }
      : { path: clip.path, start: seconds(clip.start, "start") || 0, end: seconds(clip.end, "end") };
  });
  if (music) mustBe(music, SOUNDS, "sound file");
  return runMedia({
    action: "video",
    clips: parts,
    volume: options.mute ? 0 : between(options.volume, 0, 1, "volume", 1),
    music,
    music_volume: between(options.music_volume, 0, 1, "music_volume", 0.5),
    text: options.text || undefined,
    text_position: choose(options.text_position, ["top", "middle", "bottom"], "text_position", "bottom"),
    text_start: seconds(options.text_start, "text_start") || 0,
    text_end: seconds(options.text_end, "text_end"),
    rotate: choose(options.rotate, [0, 90, 180, 270], "rotate", 0),
    height: between(options.height, 144, 2160, "height", undefined),
  }, save);
}

async function saveAudio({ file, start, end, save }) {
  mustBe(file, [...VIDEOS, ...SOUNDS], "video or sound file");
  const from = seconds(start, "start") || 0;
  const to = seconds(end, "end");
  if (to !== undefined && to <= from) throw new Error("The start must be before the end.");
  return runMedia({ action: "audio", file, start: from, end: to, type: extension(save) }, save);
}

async function editPicture({ file, save, ...options }) {
  mustBe(file, PICTURES, "picture");
  if (options.crop && !["x", "y", "width", "height"].every((k) => Number.isFinite(Number(options.crop[k])))) {
    throw new Error("crop needs x, y, width and height in pixels.");
  }
  return runMedia({
    action: "picture",
    file,
    type: extension(save),
    rotate: choose(options.rotate, [0, 90, 180, 270], "rotate", 0),
    crop: options.crop,
    width: between(options.width, 1, 12000, "width", undefined),
    height: between(options.height, 1, 12000, "height", undefined),
    black_white: Boolean(options.black_white),
    text: options.text || undefined,
    text_position: choose(options.text_position, ["top", "middle", "bottom"], "text_position", "bottom"),
  }, save);
}

async function videoInfo(file) {
  mustBe(file, VIDEOS, "video");
  return runMedia({ action: "info", file });
}

// Prepares a file so that Gemini can look at it or listen to it
function forGemini(file) {
  const type = LOOK_TYPES[extension(file)];
  if (!type) throw new Error(`Looking at ${extension(file) || "this kind of"} files is not possible. Possible: ${Object.keys(LOOK_TYPES).join(", ")}.`);
  if (fs.statSync(file).size > MAX_LOOK_BYTES) {
    throw new Error("This file is too big to look at (limit 14 MB). For a video: make a short, small copy with edit_video (height 360) and look at that.");
  }
  return { type: type[0], mime_type: type[1], data: fs.readFileSync(file).toString("base64") };
}

module.exports = { PICTURES, editVideo, saveAudio, editPicture, videoInfo, forGemini };
