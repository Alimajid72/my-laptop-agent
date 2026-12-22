// laptop.js
// Everything on the laptop that has no tool of its own: start programs, open websites, run commands.
// Commands run only after the user has seen them and said Yes (see server.js).

const os = require("os");
const { execFile, spawn } = require("child_process");

const COMMAND_TIME_LIMIT_MS = 10 * 60 * 1000;
const MAX_OUTPUT = 12000;

// Never run, not even after a Yes. This is a safety net, not a perfect wall: the user's Yes is the main protection.
const FORBIDDEN = [
  [/\b(format-volume|clear-disk|initialize-disk|remove-partition|diskpart|bcdedit|vssadmin|wbadmin)\b|\bformat(\.com)?\s+[a-z]:|\bcipher\s+\/w/i, "it could destroy a drive or its backups"],
  [/set-mppreference|add-mppreference|disable-\w*(defender|firewall)|netsh\s+(advfirewall|firewall)|set-netfirewall/i, "it changes the virus protection or firewall"],
  [/\b(invoke-expression|iex)\b|\s-e(nc?|ncodedcommand)?\s|frombase64string/i, "it hides what it really runs"],
  [/\b(remove-item|rmdir|del|erase|rm|ri|rd|clear-recyclebin|clear-content)\b|(::|\.)delete\(|deletefile|deletedirectory/i, "it deletes without the Recycle Bin. Use delete_item instead"],
  [/(^|[\\/\s"'])\.env\b|id_(rsa|ed25519|ecdsa)|\.(pem|ppk|pfx|p12|kdbx)\b|[\\/]\.(ssh|aws|gnupg)\b|login data|cmdkey|get-credential|convertfrom-securestring|vaultcmd/i, "it could read passwords or keys"],
];

function checkCommand(command) {
  if (typeof command !== "string" || !command.trim()) throw new Error("A command is required.");
  if (command.length > 6000) throw new Error("This command is too long. Split the work into smaller steps.");
  // PowerShell ignores a ` inside words, so it is removed before checking
  const plain = command.replace(/`(?=\S)/g, "");
  for (const [pattern, why] of FORBIDDEN) {
    if (pattern.test(plain)) throw new Error(`This command is not allowed, because ${why}.`);
  }
  if (plain.toLowerCase().includes(__dirname.toLowerCase()) || /my_laptop_agent/i.test(plain)) {
    throw new Error("Commands can't work in the agent's own folder.");
  }
  return command.trim();
}

function runCommand({ command }) {
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\n$global:LASTEXITCODE = 0\n${checkCommand(command)}\nexit $LASTEXITCODE`;
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  return new Promise((resolve) => {
    execFile("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { cwd: os.homedir(), env, timeout: COMMAND_TIME_LIMIT_MS, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const output = stdout.trim();
        const problem = stderr.trim();
        resolve({
          success: !error && !problem,
          output: output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}\n(Only the first ${MAX_OUTPUT} characters are shown.)` : output,
          error: error?.killed
            ? "The command was stopped after 10 minutes."
            : problem.slice(0, 3000) || (error ? `The command ended with error code ${error.code}.` : undefined),
        });
      });
  });
}

// Finds a program in the Start menu and starts it
function openApp({ name }) {
  const want = String(name || "").trim().toLowerCase();
  if (!want) throw new Error("Which program should be opened?");
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress";
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 30000, maxBuffer: 5 * 1024 * 1024 }, (error, stdout) => {
      let apps;
      try {
        if (error) throw error;
        apps = [].concat(JSON.parse(stdout));
      } catch {
        return reject(new Error("The list of programs could not be read."));
      }
      const found = [
        apps.filter((a) => a.Name.toLowerCase() === want),
        apps.filter((a) => a.Name.toLowerCase().startsWith(want)),
        apps.filter((a) => a.Name.toLowerCase().includes(want)),
      ].find((list) => list.length) || [];
      if (!found.length) return reject(new Error(`No program called "${name}" was found in the Start menu. Try its English name.`));
      if (found.length > 1 && found[0].Name.toLowerCase() !== want) {
        return reject(new Error(`Several programs match: ${found.slice(0, 10).map((a) => a.Name).join(", ")}. Choose the one the user means, or ask.`));
      }
      spawn("explorer.exe", [`shell:AppsFolder\\${found[0].AppID}`], { detached: true, stdio: "ignore" }).unref();
      resolve({ success: true, opened: found[0].Name });
    });
  });
}

function openWebsite({ url }) {
  let address;
  try {
    address = new URL(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
  } catch {
    throw new Error(`"${url}" is not a website address.`);
  }
  if (!["http:", "https:"].includes(address.protocol)) throw new Error("Only http and https addresses can be opened.");
  spawn("rundll32.exe", ["url.dll,FileProtocolHandler", address.href], { detached: true, stdio: "ignore" }).unref();
  return { success: true, opened: address.href };
}

module.exports = { checkCommand, runCommand, openApp, openWebsite };
