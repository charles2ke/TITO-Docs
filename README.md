# TitoDocs

[![Sponsor](https://img.shields.io/badge/Sponsor-charles2ke-ea4aaa?logo=githubsponsors)](https://github.com/sponsors/charles2ke)

TitoDocs is a self-hosted editor that people use together in real time. It has three kinds of files:

- **Documents**, like Google Docs and Microsoft Word.
- **Code and text files**, like Notepad++.
- **Workspaces** of pages with live components, like Microsoft Loop.

Everyone who opens a file edits the same copy, sees the others' cursors, and changes are saved as you type.

![A document with a checklist and a table. Another editor's cursor shows his name, and a comment thread is open beside the page.](docs/screenshots/document.png)

## Features

### Documents

- **Formatting:** paragraph styles, fonts and sizes, bold, italic, underline, strikethrough, superscript, subscript, text and highlight colors, alignment, indentation, line spacing, capitalization, paint format and clear formatting.
- **Content:** bulleted, numbered and check lists, tables, images (uploaded or linked, with alt text), links, quotes, code blocks with syntax highlighting, collapsible sections, horizontal lines, page breaks, a table of contents, special characters and dates.
- **Quick insert:** type `/` at the start of a line for the commands menu, or `@` to mention someone.
- **Comments** on selected text, with replies and resolving.
- **Version history:** name versions and restore earlier ones.
- **Find and replace**, outline, word count, zoom, full screen, a viewing mode, non-printing characters, spell check (the browser's), page setup (paper size, orientation and margins) and printing.
- **Import** Word (.docx), Markdown, HTML and text files.
- **Download** as PDF, .docx, .html, .md or .txt. The PDF is made in the browser, with the document's formatting and page setup, bookmarks for its headings and page numbers in its table of contents.
- **Templates:** letter, meeting notes, project proposal, résumé, scrapbook and travel scrapbook.

### Code and text files

![A Python file in the code editor, in dark mode, with tabs for two other files and the document map.](docs/screenshots/code.png)

- **Syntax highlighting** for 143 languages, picked from the file name or from the Language menu.
- **Tabs:** open several files in tabs.
- **Templates:** text, Python, HTML, JavaScript and Markdown.
- **Search:**
  - Find and replace in normal, extended (`\n`, `\t`) or regular-expression mode, with match case and whole word.
  - List all matching lines, select all matches, or bookmark the matching lines.
  - Go to line and to the matching bracket.
- **Editing:**
  - Multiple cursors (Ctrl/⌘+click), rectangular selection (Alt/⌥+drag) and a column editor.
  - Line operations: sort, reverse, shuffle, join, move, duplicate and delete lines, and remove duplicate or empty lines.
  - Case conversion, comment and uncomment, trimming, TAB and space conversion, and inserting the date and time.
  - Auto-closing brackets and auto-completion.
- **Bookmarks:** toggle them, jump between them, invert them, and copy or remove the bookmarked lines.
- **View:** word wrap, visible spaces, tabs and line endings, indent guides, line numbers, folding, a document map, zoom, and light and dark themes.
- **Markdown preview:** for Markdown files, View → Markdown preview (or the book button on the toolbar) shows the rendered Markdown beside the editor, updating as anyone types. It supports GitHub-flavoured Markdown (tables, task lists, strikethrough). Raw HTML is sanitised: scripts, event handlers, forms and embeds are removed, and links open in a new tab.
- **Line endings and encodings:** line endings (Windows, Unix, classic Mac) and encodings (UTF-8 with or without BOM, UTF-16 LE and BE) are detected when you open a file and used when you download it.
- **Tools:**
  - SHA-1, SHA-256, SHA-384 and SHA-512 hashes.
  - Base64, URL and HTML encoding and decoding.
  - JSON format and minify.
  - A document summary.
  - Compare the file with another file, an earlier version, a file on your computer or pasted text.
- **Macros:** record one, then play it back once or many times.
- **Status bar:** language, length, cursor position, indentation, line ending, encoding and zoom.

### Workspaces and live components

![A workspace page with a task list, with assignees and due dates, and a voting table.](docs/screenshots/workspace.png)

- **Workspaces** hold a tree of pages and subpages. You can:
  - Add and rename pages.
  - Reorder pages by dragging them, or with Move up and Move down.
  - Move pages to "Recently deleted" and restore them.
- **Pages** are rich text, with the same `/` menu and `@` mentions as documents, and a drag handle for moving blocks. They can be downloaded as PDF, .md, .html or .txt.
- **Live components:** task list (with assignees and due dates), progress tracker, voting table, Q&A and paragraph.
  - Insert them from the `/` menu or the Insert menu.
  - Each component has its own link, so people can open just the component. Their changes show up live on the page.
  - Components made on a page share the workspace's access. Components made on their own are private until shared.
  - Search finds what's in the components of your pages. Page downloads include it, and so does a page's version history: restoring a version also restores the components on it that you can edit.
- **Phones:** on small screens the page tree moves into a drawer.

### Everywhere

![The home page, with templates and recent files. One file is starred, and one was shared by another person.](docs/screenshots/home.png)

- **Real-time collaboration:** live cursors with names, and the avatars of everyone in the file.
- **Offline editing:** files you've opened stay available without a connection, and your changes are merged with everyone else's when you're back online. Starting the app offline needs HTTPS (or localhost), because browsers only allow it there.
- **Sharing:** invite people as viewers, commenters or editors, or turn on link sharing for everyone signed in. Access changes apply to files that are already open, right away.
- **Home:** your recent files, your own files, files shared with you, starred files and the trash, with search by name and content.
- **AI assistant** (when the server has an AI provider set up, see [AI providers](#ai-providers)): in documents (**Tools > AI assistant…**) and workspace pages (**More options > AI assistant…**), or type `/ai`. Pick OpenAI, Anthropic Claude, Google Gemini or Microsoft 365 Copilot, then:
  - **Create:** write new text from an instruction, or continue the text.
  - **Read:** summarize the text, or ask a question about it.
  - **Update:** improve the writing, fix spelling and grammar, make it shorter or longer, translate it, or change it as you describe.

  It works on the selected text, or on the whole document when nothing is selected. Replace the selection with the reply, insert it below or copy it.
- **Accounts and settings:** accounts with a username and password, password resets by email or a link from an admin, an admin screen (accounts, storage, disabling), a light, dark or system theme, and a keyboard shortcuts list.

## Running it

TitoDocs needs [Node.js](https://nodejs.org/) 24 or later. Node runs the server's TypeScript directly and provides the SQLite database (`node:sqlite`), so nothing else needs to be installed.

### Development

```sh
npm install
npm run dev
```

Open <http://localhost:3000> and create an account. The client reloads as you edit it, and the server restarts. Data goes to `./data`.

### Production

```sh
npm ci
npm run build
npm start
```

### Docker

```sh
docker build -t titodocs .
docker run -d --name titodocs -p 3000:3000 -v titodocs-data:/data titodocs
```

The container runs as the unprivileged `node` user and keeps its data in the `/data` volume.

### Resetting a password

People can reset a forgotten password themselves in two ways:

- **By email**, if they saved an email address in their profile and the server can send email (`SMTP_URL`, `MAIL_FROM` and `PUBLIC_URL` below). The address isn't checked when it's saved, so a typo sends reset links to someone else.
- **With a link from an admin**, made on the admin screen. It works once, for 24 hours.

You can also do it on the server, with the same `DATA_DIR` as the server:

```sh
npm run reset-password -- <username>
# or, with Docker:
docker exec titodocs node server/reset-password.ts <username>
```

It prints a new random password and signs the account out everywhere. Pages they already have open keep their live connection until it reconnects. They can then choose a new password in their settings.

### Admins

The admin screen (in the account menu) lists accounts with their files and storage. Admins can make reset links, disable and enable accounts, and make others admins. Make the first admin from the command line, once they have an account:

```sh
npm run make-admin -- <username>
# or, with Docker:
docker exec titodocs node server/make-admin.ts <username>
```

### Configuration

Set these environment variables to configure the server:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `HOST` | `0.0.0.0` | Address to listen on. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where the SQLite database (`titodocs.db`) and uploaded images (`uploads/`) are kept. |
| `ALLOW_REGISTRATION` | `true` | Set to `false` to stop new sign-ups. |
| `SECURE_COOKIES` | `false` | Set to `true` when the site is served over HTTPS. |
| `TRUST_PROXY` | `false` | Set to `true` behind a reverse proxy. Rate limits then use the client address from `X-Forwarded-For`, and the same-origin check uses `X-Forwarded-Host`. |
| `ALLOWED_ORIGINS` | (none) | Comma-separated extra origins that may change data and open live-editing connections. |
| `MAX_UPLOAD_MB` | `10` | Largest image upload, in MB. |
| `SMTP_URL` | (none) | Mail server for password resets, such as `smtps://mail.example.com`, with a URL-encoded username and password before the host if it needs them. |
| `MAIL_FROM` | (none) | Sender of those emails. Needed with `SMTP_URL`. |
| `PUBLIC_URL` | (none) | The site's address for links in emails, such as `https://docs.example.com`. Needed with `SMTP_URL`. |
| `NODE_ENV` | | `production` serves the built client, like `npm start`. |

### AI providers

The AI assistant appears when at least one provider is set up. Requests go through the server, so keys never reach the browser.

| Variable | Default | Description |
| --- | --- | --- |
| `OPENAI_API_KEY` | (none) | Turns on OpenAI. |
| `OPENAI_MODEL` | `gpt-5-mini` | The model to use. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | API root, for compatible services (such as Azure OpenAI's v1 API). |
| `ANTHROPIC_API_KEY` | (none) | Turns on Anthropic Claude. |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-5` | The model to use. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com/v1` | API root. |
| `GEMINI_API_KEY` | (none) | Turns on Google Gemini. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | The model to use. |
| `GEMINI_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | API root. |
| `M365_COPILOT_ACCESS_TOKEN` | (none) | Turns on Microsoft 365 Copilot with a Microsoft Graph access token. It expires after about an hour, so it's only useful for trying it out. |
| `M365_REFRESH_TOKEN`, `M365_TENANT_ID`, `M365_CLIENT_ID` | (none) | Turn on Microsoft 365 Copilot and keep it working: the server gets new access tokens with the refresh token. |
| `M365_CLIENT_SECRET` | (none) | The app's client secret, for confidential (web) app registrations. |
| `M365_ALLOWED_USER_IDS` | (none) | Comma-separated TitoDocs user IDs permitted to use the configured Microsoft 365 Copilot account. |
| `M365_TIME_ZONE` | the server's | Time zone that Copilot uses for dates. |
| `AI_REQUESTS_PER_HOUR` | `100` | AI requests each user can make per hour. `0` turns the assistant off for everyone. |

**Microsoft 365 Copilot** uses the [Copilot Chat API](https://learn.microsoft.com/microsoft-365-copilot/extensibility/api/ai-services/chat/overview) in Microsoft Graph (beta). It needs a Microsoft 365 Copilot license and an app registration with these delegated permissions: `Sites.Read.All`, `Mail.Read`, `People.Read.All`, `OnlineMeetingTranscript.Read.All`, `Chat.Read`, `ChannelMessage.Read.All` and `ExternalItem.Read.All`. Get the refresh token by signing in to the app as a user with the `offline_access` scope as well. Requests run as that user, and Copilot can draw on what that user can see in Microsoft 365, so use an account made for the purpose.

Microsoft 365 Copilot uses one shared delegated Microsoft account, not each user's identity.
Only explicitly listed user IDs may use it; an empty list denies everyone. Obtain each ID
from the signed-in user's `/api/auth/me` response, and restart the server after changing the
list. Use a dedicated Microsoft account without access to sensitive mail or files: even an
authorized user or instructions embedded in a shared document can cause Copilot to disclose
data available to that account.

**Privacy.** The text the assistant works on (the selection, or the whole document) is sent to the chosen provider, under that provider's terms. Tell your users which providers are on.

**Sign-ups and rate limits.** Anyone who can reach the server can create an account. Once everyone has signed up, set `ALLOW_REGISTRATION=false`. The server allows:
- 10 sign-in attempts per user and address every 15 minutes.
- 30 sign-in attempts per address every 15 minutes, across all users.
- 20 sign-ups per address per hour.
- 60 authenticated upload attempts per user and 180 per address per hour, including rejected uploads.
- `AI_REQUESTS_PER_HOUR` AI requests per user (100 by default).

**Behind a reverse proxy:**
- Forward WebSocket upgrades on `/collab`, which live editing uses.
- Set `TRUST_PROXY=true`, and set `SECURE_COOKIES=true` for HTTPS.
- Requests that change data must come from the server's own origin. If the browser sees a different host name than the server does, add the public origin to `ALLOWED_ORIGINS`.

**Backups.** Everything is in the data directory. Stop the server before copying it: SQLite runs in WAL mode, so a copy taken while the server is running may be inconsistent.

## Tests

```sh
npm run typecheck
npm test                          # server tests
npx playwright install chromium   # once
npm run test:e2e                  # end-to-end tests in Chromium
```

The end-to-end tests build the app and serve it on port 4790 with an empty data directory. They save screenshots to `test-results/screenshots/`.

`npm run screenshots` takes the screenshots in this README the same way, and saves them to `docs/screenshots/`.

On every pull request, CI:
- Runs the typecheck and server tests on Node 24 and 26.
- Runs the end-to-end tests and uploads the screenshots and the Playwright report as artifacts.
- Builds the Docker image.
- Builds the website.

## How it's built

- `client/`: React and TypeScript, built with Vite. Documents and workspace pages use [TipTap](https://tiptap.dev/) (ProseMirror). Code files use [CodeMirror](https://codemirror.net/) 6.
- `server/`: an Express API, plus a [Hocuspocus](https://tiptap.dev/docs/hocuspocus) server that syncs [Yjs](https://yjs.dev/) documents for live editing. Data is stored in SQLite.
- `shared/`: types used by both.
- `e2e/`: [Playwright](https://playwright.dev/) tests, and the script that takes the README's screenshots.
- `_config.yml`: settings for [the website](https://charles2ke.github.io/TITO-Docs/), which shows this README. `.github/workflows/pages.yml` builds it with Jekyll and publishes it to GitHub Pages on every push to `main`.

## Known limitations

**Documents**
- There's no suggesting mode (tracked changes).
- There's no automatic pagination: page breaks are manual.
- The server checks that each comment's author is the account that posted it, but not the name and color saved with it, so a modified client could show a different name on its own comments.
- The .docx export hasn't been tested in Microsoft Word, and the PDF download has only been checked with pdf.js.
- The PDF download draws every font as Arimo, Tinos or Cousine (which have the widths of Arial, Times New Roman and Courier New), so other fonts look different. Code blocks are light, as in the .docx download. Images from other sites become links.
- The PDF download can't show characters that its fonts lack, such as Chinese, Japanese and Korean, and right-to-left text may come out in the wrong order. It warns about both and suggests printing to PDF instead.

**Code and text files**
- The Markdown preview doesn't scroll along with the editor, and images in it load from wherever they're hosted, so an image someone adds can tell its host when the file is viewed.

**Workspaces**
- Downloads show a link in place of a component that can't be opened, for example because the reader has no access to it. Versions saved before components were included in version history show links too, and restoring one leaves the components as they are.
- Text that someone types into a block while you drag it moves along with it. Some rarer cases don't work out: undoing the drag removes what others have typed in the block since, formatting that others applied at the same moment can be lost, and text they deleted can come back. When two people drag the same block at once, you may end up with two copies. Moving blocks by cutting and pasting still re-creates them.

**AI assistant**
- The server tests and end-to-end tests use stand-ins for the providers' APIs. The assistant hasn't been tried with real OpenAI, Anthropic, Gemini or Microsoft 365 Copilot accounts, and the default model names may need changing as providers retire models.
- The Microsoft 365 Copilot Chat API is in beta and may change. The users in `M365_ALLOWED_USER_IDS` share the one configured Microsoft 365 account.
- Replies arrive all at once, not word by word, and the assistant doesn't see comments, components or images.

**Offline editing**
- Only files you've opened before on that device are available offline. Creating, renaming, sharing and searching files, uploading images and the AI assistant need a connection.
- Edits you made offline are discarded if your access was lowered in the meantime. The app tells you when that happens.
- Offline copies are stored unencrypted in the browser until you sign out, and browsers may clear them when space runs out.

**Collaboration**
- An edit made at the very moment someone's access is lowered is not saved.
- Selecting text in read-only files depends on internals of `prosemirror-view`.

**Testing**
- Tested in Chromium only: on desktop, and in a phone-sized window for workspaces.
- Not tested: Firefox, Safari, real phones, the system clipboard and printing.

## License

[AGPL-3.0-or-later](https://github.com/charles2ke/TITO-Docs/blob/main/LICENSE)
