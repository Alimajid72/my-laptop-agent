# My Laptop Agent

![The agent creates a folder and moves two invoices into it](portfolio/upwork-1-cover.png)

An AI agent for your Windows laptop. Type or speak an instruction, and it decides by itself which steps to take: it finds, opens, reads, renames, moves, copies, creates and deletes files and folders. It also edits the text in PDF, Word, Excel, PowerPoint and all text files, writes new documents, turns Word files into PDFs, edits videos, sound and pictures, looks at pictures and scans, starts programs, opens websites, and runs Windows commands. Normal file and folder work it does directly; before it deletes or replaces something, starts a program file or runs a command, it asks you.

Built with Node.js, Express and the Google Gemini API.

## Screenshots

| Start screen, light | Start screen, dark |
|---|---|
| ![Start screen in light mode](screenshots/start-light.png) | ![Start screen in dark mode](screenshots/start-dark.png) |

| It shows every step it takes | It asks before it deletes |
|---|---|
| ![The agent creates a folder and moves two invoices](screenshots/chat-light.png) | ![Yes/No question before deleting a file](screenshots/delete-dark.png) |

| Changes the text inside a PDF | Asks before deleting, can undo an edit |
|---|---|
| ![Edits a PDF](portfolio/fiverr-2-edit-files.png) | ![Yes/No question, undo, Roman Urdu](portfolio/fiverr-3-safe.png) |

Narrow window, instruction in Roman Urdu:

<img src="screenshots/phone.png" width="280" alt="Narrow window with an instruction and answer in Roman Urdu">

The pictures show real replies of the agent on sample files.

**You need:** Windows 10 or 11, [Node.js](https://nodejs.org), a free Gemini API key, and Microsoft Office for Excel, PowerPoint and Word-to-PDF work.

## What I used and why

| Used | Reason |
|---|---|
| **Gemini API with tool calling** | The model can only pick from tools that I wrote, such as move or rename. My code runs them, so every step can be checked first. |
| **Node.js and Express** | One language for the server and the page, and a good fit for work that mostly waits for the AI and for files. |
| **MuPDF and JSZip** | They change text inside PDF and Office files directly, so the layout stays as it was. |
| **PowerShell** | It uses what is already on the computer: the Recycle Bin, Windows video editing, and Excel and Word if Microsoft Office is installed. |
| **Server on localhost only** | The agent can change files, so no other device on the network may talk to it. |

## Project files

| File | Purpose |
|---|---|
| `system-prompt.md` | The agent's identity, instructions and rules |
| `tools.js` | The tools the agent can use (search, open, rename, move, ...) |
| `documents.js` | Reading, editing and creating Word, PDF and text files |
| `editors.js`, `pdf-editor.js`, `find-text.js` | "Remove this, write that" for PDF, Word, Excel, PowerPoint and text files |
| `office.ps1` | Lets Excel, Word and PowerPoint work in the background (needs Microsoft Office) |
| `media.js`, `media.ps1` | Editing videos, sound and pictures with what is built into Windows |
| `laptop.js` | Starting programs, opening websites and running commands |
| `server.js` | The agent loop: talks to Gemini and runs the tools |
| `public/index.html` | The chat page, with voice input and spoken answers |
| `start.bat` | Double-click to start the agent |
| `actions.log` | Created automatically: a record of every change the agent makes |

## 1. Add your Gemini API key

1. Get a free key at https://aistudio.google.com/apikey
2. Copy `.env.example` to a new file named `.env`.
3. Open `.env` and replace `your_gemini_key_here` with your key.

## 2. Start the agent

Double-click **`start.bat`**. The first time, it installs the packages. If an older copy of the agent is still running, start.bat stops it first, so after an update you always get the new version. Then it opens **http://localhost:4000** in your browser.

Close the black `start.bat` window to stop the agent.

(For development you can also run `npm run dev`, which restarts the agent when you edit the code.)

## 3. Use it

- **Type** an instruction and press Enter, or
- **Speak**: choose the language at the top (English / Roman Urdu, or Urdu), press 🎤 and speak calmly; short pauses are fine. A level bar shows that the microphone hears you. **Your words appear in the message box at once while you speak** (the browser's own recognition, Chrome or Edge with internet). At each short pause Gemini writes that part again more exactly and its words replace the quick ones. When you have finished, press **Send**: the last words are written down and everything is sent, so the agent does it. Or press 🎤 again to stop and check or correct the text first. It also stops after 6 seconds of silence (then press Send), at most after 3 minutes.
- Tick **🔊 Speak** to hear the answers out loud.
- **New chat** starts a fresh conversation.

### Example commands

1. **Open:** "Open my Downloads folder"
2. **Step-by-step directions:** "Go to Desktop > Files and open the CV"
3. **Search:** "Find all PDF files with 'invoice' in the name"
4. **Rename:** "Rename the CV on my Desktop to Ali-CV-2026"
5. **Move:** "Move report.docx from Downloads to Documents > Reports"
6. **Copy:** "Copy the Photos folder from Desktop to D drive"
7. **Create folder:** "Create a folder called Projects 2026 in Documents"
8. **Delete:** "Delete old-notes.txt from the Desktop" (you confirm with Yes/No first)
9. **Show pictures here:** "Show me the images in Desktop > Warehouse Job" (they appear inside the chat; click one to see it big, use ← → to move between them)
10. **Edit a Word file:** "Add my laptop agent project to the CV in Desktop > CV" (close the file in Word first)
11. **Write a document:** "Write a cover letter from my CV and save it as a Word file on the Desktop"
12. **Make a PDF:** "Make a PDF of my CV" (needs Microsoft Word)
13. **Undo:** "Undo the last change to my CV"
14. **Change text in any file:** "In invoice.pdf on the Desktop, remove 'March 2026' and write 'April 2026'"
15. **Excel:** "In budget.xlsx write 500 in cell B4"

16. **Cut a video:** "Keep only 0:10 to 0:45 of trip.mp4", "Remove the part from 1:00 to 1:20"
17. **Join, music, text:** "Join these two videos, put song.mp3 behind them and write 'My Trip' at the bottom"
18. **Slideshow:** "Make a video from the pictures in Desktop > Party, 3 seconds each"
19. **Sound:** "Save the sound of lecture.mp4 as MP3"
20. **Pictures:** "Make photo.jpg 800 pixels wide and black and white", "Turn it to the right"
21. **Look at it:** "What is written in this scan?", "What is said in this voice note?" (files up to 14 MB)
22. **Programs and websites:** "Open Calculator", "Search Google for cheap flights"
23. **Anything else:** "Put the folder Reports into a ZIP file", "How much battery is left?" (you see the command and confirm first)

Not possible: changing the speed of a video, transitions and effects (the agent opens the video or a video editor for you instead); clicking and typing inside other programs or websites; anything that needs administrator rights. Text inside pictures, videos and scanned PDFs can be read but not changed. PDFs with a password or digital signature can't be edited. In a PDF the new text must fit in the old place, and Urdu or Hindi letters are not possible there.

## Safety

- **Editing:** before a file's content is changed, a copy is saved in the `backups` folder. Say "undo" to restore it, and "redo" if you want the undone version back.
- **Permission:** normal work (create, copy, rename, move, edit) happens directly when you ask. The agent always asks before it deletes or replaces something (also when a rename or move would replace a file), starts a program file, or runs a command. It shows exactly what will happen, with Yes/No buttons (or say "yes" / "haan"). Anything else you say means No.
- **Delete:** deleted items go to the **Recycle Bin**, so you can restore them.
- **Videos and pictures:** the original is never changed; the result is a new file.
- **Commands:** read what is shown before you press Yes. Commands that delete, format drives, switch off protection or could read passwords are blocked, but no such filter is perfect, so your Yes is the real protection.
- **Replacing a file** with the same name: the old file goes to the Recycle Bin, or is kept in `backups`.
- The agent never changes Windows system folders (`C:\Windows`, `C:\Program Files`, `C:\ProgramData`), whole drives, or your main folders (Desktop, Documents, ...) themselves. Its own folder can't be deleted and the files inside it can't be changed, but you can tell it to **move or rename its own folder**: it asks first, then closes, moves the folder and starts again from the new place (the page reopens after about 15 seconds).
- Every change is written to `actions.log`.
- The agent only accepts commands from this laptop (`localhost`), not from other devices on your Wi-Fi.
- **Privacy:** your instructions, file names, and the text of files the agent reads, your voice recordings, and pictures, sound or videos it looks at are sent to Google's Gemini API to decide what to do. Don't ask it to read files with passwords or bank details.
