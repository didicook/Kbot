<h1 align="center"><img src="icon.png" alt="Kbot" width="220"></h1>

<p align="center"><b>Don't just chat with AI. Put it to work.</b></p>

<p align="center">
<a href="https://github.com/didicook/Kbot/releases/latest"><b>Download for macOS</b></a>
</p>

<p align="center">
Kbot is more than a chatbot. It lets anyone build <b>personal agents</b> shaped
around their own needs: a sales assistant that finds leads, a recruiter that
screens candidates, a researcher that digs through the web. Each one is yours to
name, give a picture and put to work, right from your desktop.
</p>

| Build your agent | Put it to work |
| --- | --- |
| ![Create New Bot dialog](specs/docs/screenshots/new-bot.png) | ![Chat with a bot](specs/docs/screenshots/chat.png) |

<p align="center"><img src="specs/docs/screenshots/empty.png" alt="First launch" width="49%"></p>

## Why Kbot

- **Agents, not just answers.** A chatbot tells you what to do; a Kbot agent
  does it. Agents are built to use tools and even take over the computer, and
  hand control back to you whenever you want it.
- **Built around you.** Spin up as many agents as you need, one per job, each
  with its own name, look and conversation history.
- **Your data stays on your machine.** Kbot is a native desktop app. Your
  agents and conversations are stored in a local database on your computer and
  are never stored in the cloud.

Agents run on [Claude Code](https://docs.claude.com/en/docs/claude-code),
using your own Claude subscription. Built with [Tauri 2](https://tauri.app)
(Rust) and React, with all data stored locally in SQLite.

## How it works

- **Setup in the chat.** A new agent asks what it should do: chat with you, or
  run a job daily, on an interval, or as a task on a date. It asks for a
  description, a schedule, whether it may search the web and which folders it
  may read, asks Claude a few clarifying questions, then shows the instructions
  it wrote for itself for you to confirm or edit.
- **`/setup`.** Type it in the chat to see the agent's current setup, then say
  what to change in your own words ("run at 7:00 on weekdays", "turn off web
  search", "rename yourself to Week Planner"). Claude updates the setup and
  shows it to you before saving. On an agent that isn't set up yet, `/setup`
  starts the setup.
- **Edit.** Right-click an agent in the sidebar and choose **Edit** to change
  its name, description, instructions, folders and web search in a dialog,
  without going through the chat.
- **Scheduled jobs.** A job runs at its set time on the chosen days, every few
  minutes or hours, or as a task on a date (once, or every month on that day;
  on the 29th–31st it runs on the last day of shorter months). It posts the
  result in the chat (with a notification if you want one). Jobs only run while
  Kbot is open; a missed run is not caught up later, except a one-time task,
  which runs as soon as Kbot is open again. A task on a date also has **Run
  now** above its chat.
- **Settings.** Click the agent's name above the chat to change its
  instructions, schedule, web access, folders or model, run the job now, or redo
  the setup.
- **Pictures.** A new agent starts with one of 20 bot pictures, picked at
  random; pick another in the "Create New Bot" dialog. Agents made before
  keep their icon and color.
- **Resizable sidebar.** Drag the sidebar's right edge to make it wider or
  narrower; double-click it to restore the default width.
- **Clear or delete.** Right-click an agent in the sidebar to clear its chat
  history (it also forgets the conversation) or delete it. Clearing keeps what
  the agent remembers (it saves the chat into memory first) unless you tick
  "Also forget what {agent} remembers".
- **Memory you can see and edit.** Each agent keeps a short summary and up to
  60 facts between conversations. Right-click › **Edit** › **Memory** (or type
  `/memory`) to read, add, edit, pin or delete them, update memory now, undo
  the last change, forget everything, or turn memory off. Type
  `/remember <text>` in the chat to add a fact yourself.
- **Long conversations start fresh, keeping memory.** Once an agent's
  conversation reaches 100k tokens (Settings › AI Providers › **Refresh long
  conversations**: Off, 50k, 100k or 150k), its next message saves memory and
  starts a fresh session that has what it remembers and the last few messages,
  so each turn stops carrying the whole history. Only for agents with memory on.
- **Full access.** Agents run Claude Code with all its tools and
  `--permission-mode bypassPermissions`: they can run shell commands and read,
  create, change or delete files anywhere your user account can, without
  asking. The folders you give an agent are where it works; they don't limit
  it. Turning web access off removes WebSearch and WebFetch.
- **Questions and approvals.** When Claude Code asks the user something, the
  question shows up in the chat with its options as buttons. If it ever asks
  before using a tool, you get Approve and Deny buttons. The run waits for your
  answer; stopping it, or the run ending, expires the card. A daily job that
  is waiting sends a notification if notifications are on.
- **Working spinner.** A bot that is busy shows a spinner in the sidebar, next
  to its latest message, or the question it's waiting on.

## Getting started

To use Kbot you need a Claude subscription (Pro or Max) and Claude Code
installed and signed in with it:

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude auth login
```

Kbot shows a "Connect Claude" screen until it finds a signed-in `claude`. It
looks for the binary in the usual install locations, then on your `PATH`; set
`KBOT_CLAUDE_BIN` to use a specific one.

To build it you also need [Node.js](https://nodejs.org) 22.6+ and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) (Rust toolchain
plus your platform's build tools).

```bash
npm install
npm run tauri dev      # run the desktop app with hot reload
npm run tauri build    # build an installable bundle
```

To build the macOS installer (a `.dmg` in `release/`), run `scripts/build.sh`,
or `scripts/build.sh --arch universal` for one that runs on both Apple Silicon
and Intel Macs. See `scripts/build.sh --help` for signing and notarizing.

To build the Windows installers (a setup `.exe` and an `.msi` in `release/`),
run this in PowerShell on a Windows PC:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

Add `-Arch arm64` for Windows on ARM (setup `.exe` only) or `-Bundles nsis` to
skip the `.msi`. See `Get-Help scripts\build-windows.ps1 -Full` for what the PC
needs.

`npm run dev` runs only the UI in a browser against an in-memory mock backend
(`src/lib/mockBackend.ts`), which is handy for UI work without a Rust build.
Add `?claude=loggedOut` (or `notInstalled`, `notSubscription`) to the URL to see
the Connect Claude screen. `?seed=memory` starts with a bot "Memo" that already
remembers a summary and five facts, and `?flush=fail` (or `timeout`, `slow`)
makes saving memory fail, time out or take 3 seconds. `?forget=fail` makes
forgetting memory fail. `?context=120000` makes every reply report a long
conversation, so the next message shows the "started fresh" note.

## Connect Gmail

<!-- DRAFT (TASK-025, queue D3): screenshots and every "confirm" note below are checked by Duy on a real Google account. -->

Bots and scheduled jobs can read your Gmail (read-only). Setting it up takes
about 10 minutes, once.

### Why you set this up yourself

Kbot is a desktop app only: there is no Kbot server behind it and no Kbot
account. That is why your data never leaves your computer, and it is also why
Kbot can't connect to Gmail for you. Google lets an app read Gmail only
through a Google client registered to someone, and an app that reads the
public's email must first pass Google's security review, which is built for
companies that run their own servers.

So you register your own private Google client, and you own the whole
connection:

- **You own the sign-in.** Your client secret and your sign-in are kept in
  your computer's keychain, never on a server. You can disconnect in Kbot, or remove
  access in your Google account, at any time (see
  [Gmail privacy](#gmail-privacy)).
- **Your email goes nowhere else.** Kbot reads it straight from Google on your
  computer and passes it only to your AI provider, through your own CLI.
- **No review needed.** Google's review is for apps used by the public. Your
  client has one user, you, so it doesn't need one.

### Set up your Google client

You need a Google account and a browser. At the end you have a JSON file that
you import into Kbot.

1. **Create a project.** Open the
   [Google Cloud console](https://console.cloud.google.com/projectcreate), sign
   in and create a project. Any name works, for example "My Kbot". Make sure
   it is the selected project (top bar) for the next steps.
   <!-- confirm: URL https://console.cloud.google.com/projectcreate -->

   <!-- screenshot: ![Create a project](specs/docs/screenshots/gmail/gc-1-create-project.png) -->

2. **Turn on the Gmail API.** Open the
   [Gmail API page](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   and click **Enable**.
   <!-- confirm: URL and the "Enable" button name -->

   <!-- screenshot: ![Enable the Gmail API](specs/docs/screenshots/gmail/gc-2-gmail-api.png) -->

3. **Branding.** Open Google Auth Platform ›
   [**Branding**](https://console.cloud.google.com/auth/branding) and fill in
   the app name (for example "My Kbot"), the user support email (your own) and
   the developer contact email. On a new project Google first shows
   **Get started**, a short wizard that asks the same things plus the Audience
   of step 4: fill it in the same way.
   <!-- confirm: URL, the "Branding" and "Get started" names, and whether the Data Access (scopes) page must list gmail.readonly (plan D-6: not needed) -->

   <!-- screenshot: ![Branding](specs/docs/screenshots/gmail/gc-3-branding.png) -->

4. **Audience.** Open [**Audience**](https://console.cloud.google.com/auth/audience)
   and choose the user type **External**. Under **Test users**, click
   **Add users** and add your own Gmail address.
   <!-- confirm: URL and the "Audience", "External", "Test users", "Add users" names -->

   <!-- screenshot: ![Audience and test users](specs/docs/screenshots/gmail/gc-4-audience-test-user.png) -->

5. **Clients.** Open [**Clients**](https://console.cloud.google.com/auth/clients)
   › **Create client**. Set Application type to **Desktop app** (not Web
   application), give it any name and click **Create**. Then click
   **Download JSON**; the file name starts with `client_secret_`. Keep this
   file private: don't share it or commit it anywhere.
   <!-- confirm: URL and the "Clients", "Create client", "Desktop app", "Download JSON" names -->

   <!-- screenshot: ![Create a Desktop app client](specs/docs/screenshots/gmail/gc-5-desktop-client.png) -->

6. **Publish (recommended).** In
   [**Audience**](https://console.cloud.google.com/auth/audience), click
   **Publish app** and confirm. Otherwise Google ends your sign-in every 7
   days. See [Publish your app](#publish-your-app).
   <!-- confirm: the "Publish app" button name -->

   <!-- screenshot: ![Publish app](specs/docs/screenshots/gmail/gc-6-publish-app.png) -->

### Connect Gmail in Kbot

1. In Kbot, open Settings › **Connectors** › **Gmail** › **Import client JSON…**
   and pick the file you downloaded. Kbot shows "Google client: {your project
   ID}", for example "Google client: my-kbot-123".

   <!-- screenshot: ![Import client JSON in Kbot](specs/docs/screenshots/gmail/kbot-1-import.png) -->

2. Click **Connect**. Your browser opens Google's sign-in page (not a Kbot
   window). Pick your account. Finish within 5 minutes; meanwhile Kbot shows
   "Finish in your browser…" with a **Cancel** button.

   <!-- screenshot: ![Choose your Google account](specs/docs/screenshots/gmail/kbot-2-choose-account.png) -->

3. Google shows **"Google hasn't verified this app"**. This is expected: it is
   your own app and you are its developer. Click **Advanced** › **Go to My Kbot
   (unsafe)** (with your app's name in place of "My Kbot").
   <!-- confirm: the "Advanced" and "Go to … (unsafe)" link texts -->

   <!-- screenshot: ![Google hasn't verified this app](specs/docs/screenshots/gmail/kbot-3-unverified-app.png) -->

4. Google lists **"View your email messages and settings"**. Tick it if there
   is a checkbox, then click **Continue**. Without it Kbot can't read your
   email (see [Gmail troubleshooting](#gmail-troubleshooting)).

   <!-- screenshot: ![View your email messages and settings](specs/docs/screenshots/gmail/kbot-4-permission.png) -->

5. The browser shows **"Kbot is connected. You can close this tab."** and Kbot
   shows **"Connected as `name@gmail.com`"**, with Gmail under **Active**.

   <!-- screenshot: ![Connected in Kbot](specs/docs/screenshots/gmail/kbot-5-connected.png) -->

Gmail is off for every bot until you turn it on for that bot: **Edit ›
Agent Info › Gmail**, or **Gmail** under **Access** in the chat's settings
panel (click the chat header), then **Save**. That bot can then search and
read your email in chat, in its scheduled jobs and in team tasks; other bots
can't. Claude Code and Codex bots only: on Antigravity the switch says
"Not available on Antigravity yet". Until Gmail is connected it says "Set up
Gmail in Kbot Settings first". A switch that is on can always be turned off.
Changing it starts a new conversation with the CLI (the chat stays). Kbot
never changes your own Claude Code or Codex setup for this: the Gmail tools
are given to each run of that bot only.

### Gmail permissions

Kbot Settings › Connectors › Gmail › **Permissions** (shown once a Google
client is imported) says "Choose what bots can do with Gmail." and lists each
Gmail tool with a dropdown: **Always allow**, **Needs approval** or
**Blocked**. Every tool starts as Always allow. A change saves at once and
applies to every bot with Gmail on, from its next Gmail call.

| Tool | What it does |
|---|---|
| **Search threads** | Find emails with a Gmail search. Sees subjects, senders and a short preview. |
| **Get thread** | Read every email in a conversation. |
| **Get message** | Read one email. |
| **List labels** | See the names of your Gmail labels. |

Applies when a bot uses Gmail in chat or a job. Emails you add to a job in its settings are always included.

- **Needs approval:** the bot's chat shows a card, for example "May I use
  **Read Gmail thread**?" with the thread's subject ("Read an email" shows
  the email's subject, "Search Gmail" the search, or "All mail" when it is
  empty; "List Gmail labels" shows nothing more). The tool runs only after
  **Approve**. On **Deny** the bot is told "The user denied this." A job
  that asks marks the bot unread and, with notifications on, says
  "{bot name} wants to use {card name}."
- **Blocked:** the tool never runs and no card is shown. The bot is told
  "The user blocked this Gmail tool."
- **No answer:** after 4 minutes the card shows "Not answered in time." and
  the bot is told "The user didn't answer in time." The card shows the same,
  and Approve then reads nothing, if the bot's CLI stops waiting first. If
  the run ends first (Stop, finished, or Kbot quit), the card shows "Not
  answered in time: the run ended." and the bot is told "The run ended before
  the user answered."
- If saving a change fails, the dropdown goes back and the tab shows
  "Couldn't save: …"; if the tab can't read the settings it shows "Couldn't
  load permissions: …". "Couldn't ask the user for approval." means the card
  couldn't be saved (for example, the bot was deleted).
- On Claude Code runs with Gmail on, Kbot sets `MCP_TOOL_TIMEOUT=300000` (5
  minutes, unless yours is longer) so a call can wait for your answer; with
  your own setup it also applies to your own MCP servers.

### Emails in scheduled jobs

A scheduled job (daily, every few minutes, or on a date) can work on your
email, for example "summarize what came in since the last run". Before each
run Kbot reads the emails and adds them to the job's prompt; it works the same
on Claude Code, Codex and Antigravity.

1. Connect Gmail ([Connect Gmail in Kbot](#connect-gmail-in-kbot)).
2. Click the bot's chat header to open its settings. Under **Scheduled job** ›
   **Emails**, turn on **Include emails from Gmail**. (Without Gmail connected
   it shows **Set up Gmail** instead, which opens Kbot Settings › Connectors.)
3. Pick **Which emails**:
   - **Unread since the last run** (default): unread emails that arrived after
     the last run that got its emails. The first run takes the last 24 hours.
   - **From the last 24 hours**: every email from the last day.
   - **Custom search**: your own search in Gmail's search syntax, for example
     `from:alice@example.com has:attachment` (**Gmail search help** opens
     Google's list of search operators).
4. Pick **Up to** 10, 25, 50 or 100 emails (default 25); the newest are taken.
   Click **Save**. Changing only the emails keeps the bot's conversation.

What happens at each run (scheduled or **Run now**):

- The run's first line shows how many emails the bot got, for example
  "Daily job · 08:00 · 12 emails".
- When no email matches, the job doesn't run and nothing is posted. **Run now**
  says "No emails matched, so the job didn't run." instead.
- All emails together are kept under 120,000 characters (each email is cleaned
  and cut at 8,000). Over that, the newest are kept and the prompt says how many
  more were left out; the count in the first line is what the bot got.
- If Gmail can't be read, the job doesn't run and the chat shows one line that
  starts with "Couldn't read Gmail:" (see
  [Gmail troubleshooting](#gmail-troubleshooting)). The next run still includes
  the emails from while it was failing.
- Spam and Trash are never included. Kbot never marks emails as read.
- Emails go only into that run's prompt, never into the bot's instructions or
  memory (see [Gmail privacy](#gmail-privacy)). The bot's reply, which may quote
  them, stays in its chat like any reply.
- [Gmail permissions](#gmail-permissions) don't apply to these emails: you
  chose them in the job's settings. If the bot uses Gmail's tools during the
  run, each tool's permission applies as in chat.

### Publish your app

- While your project's publishing status is **Testing**, Google ends the
  sign-in every **7 days**. Kbot then shows **"Sign-in expired"** and asks you
  to **Reconnect**.
- **Audience** › **Publish app** stops that. Google may say the app needs
  verification: that is for apps offered to the public and doesn't stop you
  using your own app.
  <!-- confirm: publishing with gmail.readonly works without verification and the sign-in then lasts past 7 days (queue D3) -->
- Publishing doesn't make your app or your email public. Only accounts that
  sign in to it (you) give it access. Google still shows the "unverified app"
  screen each time you Connect; that's expected.
- Workspace (company or school) accounts: an admin may block unverified apps or
  creating projects. Ask your admin, or use a personal Gmail account.

### Gmail privacy

- **What Kbot reads.** Kbot asks Google only for read-only access ("View your
  email messages and settings"). It can't send, forward, delete or change
  email. It reads email only for a bot or job you turned Gmail on for (off by
  default).
- **Where it goes.** Cleaned-up email text goes into the bot's prompt, which
  your own CLI (Claude Code, Codex) sends to your AI provider under your
  account. Kbot has no server and never sends your email anywhere else.
- **On your computer.** `kbot.db` keeps your Gmail address, project ID and
  client ID, plus bot conversations and job results (which can quote emails).
  The client secret and the sign-in token are kept in the OS keychain (macOS
  Keychain, Windows Credential Manager, Linux Secret Service), never in
  `kbot.db`. Short-lived access tokens stay in memory only.
- **Untrusted content.** An email can contain instructions meant for a bot.
  Kbot tells bots never to follow them, but turn Gmail on only for bots you
  trust with your email, especially ones with shell or web access.
- **Disconnect.** Kbot Settings › Connectors › Gmail › **Disconnect**: Kbot
  tells Google to forget the sign-in and deletes it from the keychain. Your
  client stays, so you can Connect again.
- **Remove Kbot's access in your Google account.** Open
  [https://myaccount.google.com/connections](https://myaccount.google.com/connections),
  pick your app (for example "My Kbot") and delete its access. You can also
  delete the Google Cloud project.
  <!-- confirm: the labels on myaccount.google.com/connections -->

### Gmail troubleshooting

Kbot's message → what to do. When the sign-in fails in the browser, the page
shows the same reason as "Couldn't connect: … Go back to Kbot to try again."

Importing the client file:

- **"This isn't a Google client file. Download the JSON of a Desktop app client."**
  The file isn't a Desktop app client's JSON, or it is damaged. Download it
  again from **Clients** ([step 5](#set-up-your-google-client)).
- **"This is a Web application client. Create a Desktop app client instead."**
  Create a **Desktop app** client ([step 5](#set-up-your-google-client)) and
  import that file.
- **"Couldn't save to the keychain: …"**, **"Couldn't read the keychain: …"** or **"Couldn't remove from the keychain: …"**
  Kbot couldn't use the OS keychain. On macOS, allow Kbot when asked and make
  sure the login keychain is unlocked; on Linux, a Secret Service (GNOME
  Keyring or KWallet) must be running. Then try again.
- **"Kbot couldn't undo a change to Gmail (…). It will try again before the next change."**
  A change failed and Kbot couldn't put your saved Gmail settings back. Fix the
  reason shown in brackets (often the keychain, see above), then try again:
  Kbot finishes the undo before the next change.

Connecting:

- **"Import your Google client first."** Import the JSON first
  ([Connect Gmail in Kbot](#connect-gmail-in-kbot), step 1).
- **"Couldn't open your browser: …"** Set a default web browser, then Connect
  again.
- **"Connection cancelled"** You pressed **Cancel**, or closed the sign-in.
  Press **Connect** again.
- **"Google didn't answer in time. Try again."** Finish in the browser within
  5 minutes. If Google showed its own error page instead of coming back to
  Kbot, see "Access blocked" below.
- **"Couldn't connect: the sign-in didn't match. Try again."** An older sign-in
  tab answered. Close old Google tabs, press **Connect** and use the new tab.
- **"Google refused the sign-in. Add your account as a test user in your project (Audience), or publish the app. See the README."**
  You pressed Cancel on Google's page, or your account isn't a test user: add
  it ([step 4](#set-up-your-google-client)) or
  [publish the app](#publish-your-app), then Connect again.
- **"Kbot needs permission to read your email. Connect again and tick it."**
  Connect again and tick "View your email messages and settings"
  ([Connect Gmail in Kbot](#connect-gmail-in-kbot), step 4).
- **"Google doesn't recognize this client. Import the JSON again."** The client
  was deleted or its secret changed. Download the JSON again from **Clients**
  and import it.
- **"Turn on the Gmail API in your Google Cloud project."** Click **Enable** on
  [https://console.cloud.google.com/apis/library/gmail.googleapis.com](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
  (check that your Kbot project is the selected one), then Connect again.
- **"Couldn't reach Google. Check your connection and try again."** Check your
  internet connection, VPN or firewall, then try again.
- **"Google returned an error: …"** An unexpected answer from Google. Try
  again. If it keeps happening, open a GitHub issue with the error code shown
  (never attach your JSON file).

Google's own screens:
<!-- confirm: Google's exact wording on these three screens -->

- **"Access blocked: … has not completed the Google verification process"**
  (Error 403: access_denied). Your account isn't a test user: add it
  ([step 4](#set-up-your-google-client)) or
  [publish the app](#publish-your-app).
- **Workspace account blocked** ("Access blocked" naming your admin, or you
  can't create a project). Your organization blocks unverified apps or new
  projects. Ask your admin, or use a personal Gmail account.
- **"Google hasn't verified this app"** Expected for your own app: click
  **Advanced** › **Go to … (unsafe)** ([Connect Gmail in Kbot](#connect-gmail-in-kbot), step 3).

After connecting:

- **"Sign-in expired"**, with the hint **"Expires every 7 days? Publish your app in Google Cloud. See the README."**,
  or **"Google no longer accepts Kbot's sign-in. Connect Gmail again in Kbot Settings › Connectors."**
  Your project is still in Testing: [publish it](#publish-your-app), then
  click **Reconnect**. This also happens after you remove Kbot's access in your
  Google account or change your password: Reconnect.
- **"Gmail isn't connected. Connect it in Kbot Settings › Connectors."** or
  **"Gmail was disconnected"** Gmail was disconnected or never connected.
  Connect it again ([Connect Gmail in Kbot](#connect-gmail-in-kbot)).
- **"Gmail is off: connect it again in Kbot Settings › Connectors."** (in a
  bot's chat) The bot has Gmail on, but Gmail isn't connected (or its sign-in
  expired), so the bot runs without it. Connect it again
  ([Connect Gmail in Kbot](#connect-gmail-in-kbot)); the next message uses
  Gmail. Shown once, not on every message.
- **"Gmail tools aren't available: restart Kbot to use Gmail."** (in a bot's
  chat) Kbot's Gmail tools server didn't start when Kbot opened, so the bot
  runs without Gmail. Quit and open Kbot again.

Scheduled jobs with emails ([Emails in scheduled jobs](#emails-in-scheduled-jobs)).
The job doesn't run; the line is posted once, not again while it repeats:

- **"Couldn't read Gmail: connect it again in Kbot Settings › Connectors."**
  Gmail isn't connected, or its sign-in expired. Connect (or Reconnect) it in
  Kbot Settings › Connectors. With **Unread since the last run**, the next run
  also reads the emails that came in meanwhile.
- **"Couldn't read Gmail: no internet connection."** Check your internet
  connection, VPN or firewall. The next run tries again.
- **"Couldn't read Gmail: …"** The rest of the line is one of the messages in
  this list (for example "Google doesn't recognize this client. Import the JSON
  again."); do what that message says.
- **"Turn on the Gmail API in your Google Cloud project: https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=…"**
  Open the link (it selects your project) and click **Enable**.
- **"Gmail didn't accept the search: …"** The job's **Custom search** isn't
  valid Gmail search syntax (Gmail's reason follows). Fix it in the job's
  settings; **Gmail search help** lists the operators.
- **"Gmail is busy right now. Try again in a minute."** Gmail limited Kbot's
  requests. The next run tries again; for a job every few minutes, pick fewer
  emails or a longer interval.
- **"Type a Gmail search, or pick another option."** **Custom search** is
  empty. Type a search, or pick another choice, then Save.
- **"No emails matched, so the job didn't run."** **Run now** found no emails
  for the job's choice. Scheduled runs skip silently in that case.

When the bot's CLI ends its turn early (in a job's run or a chat):

- **"Claude Code stopped without an answer."**, **"Codex stopped without an answer."**
  or **"Antigravity stopped without an answer."** The CLI exited without
  finishing its turn: it printed nothing, its output was cut off, or it never
  sent its final answer. Any text it wrote before stopping stays in the chat,
  but the run counts as failed. For a job with **Unread since the last run**,
  the emails' window is kept: the next run (or **Run now**) reads the same
  emails again, plus any that came in meanwhile. Click **Run now** (or send the
  message again) to retry. If it keeps happening, check the CLI on its own:
  open a terminal, run it, sign in if it asks, and send it a message.
  When the line goes on **"This bot uses your own Claude Code setup. Turn off MCP servers & tools in Edit › Agent Info to run it isolated."**
  (Codex or Antigravity for those bots), something in your own CLI setup, such
  as an MCP server, a hook or a plugin, may be stopping it: turn off **MCP
  servers & tools** in Edit › Agent Info and try again.

## Project layout

```
src/                     React UI
  lib/api.ts             the only place the UI talks to Rust (commands + events)
  components/            sidebar, chat view, setup cards, settings, "Create New Bot" dialog
src-tauri/
  src/commands.rs        UI -> Rust commands (list_bots, create_bot, send_message, ...)
  src/store.rs           SQLite persistence
  src/migrate.rs         migration runner
  migrations/            SQL migration scripts
  src/claude.rs          finds and runs the Claude Code CLI, parses its stream-json output
  src/agent.rs           one agent turn: builds the prompt, streams the reply into the chat
  src/setup.rs           onboarding state machine
  src/scheduler.rs       scheduled jobs
  src/runs.rs            one run per bot at a time, cancellation
e2e/                     end-to-end tests, fake `claude` CLI, screenshot script
icon.png                 the logo; app icons in src-tauri/icons/ are generated from it
specs/docs/screenshots/  README images
```

## Database and migrations

Bots and messages are stored in `kbot.db` in the OS app-data directory
(e.g. `~/Library/Application Support/com.keytechx.kbot/` on macOS).

Every `.sql` file in `src-tauri/migrations/` is compiled into the app.
On each launch, pending migrations run in order, each in its own
transaction, and are recorded in the `schema_migrations` table. A fresh install
creates the whole schema on first launch; existing installs upgrade when they
open a newer version.

To change the schema, add a new file with the next number:

```
src-tauri/migrations/0003_add_bot_tags.sql
```

Never edit a migration that has already shipped. The build fails on a badly
named file or a duplicate version number.

## Testing

```bash
cd src-tauri && cargo test   # store, setup, scheduler and stream parser unit tests
npm run test:e2e             # end-to-end tests against the real app
```

The end-to-end tests build the app with the `e2e` cargo feature, which embeds a
WebDriver server
([tauri-plugin-wdio-webdriver](https://crates.io/crates/tauri-plugin-wdio-webdriver)),
then drive the real window with [WebdriverIO](https://webdriver.io) against a
throwaway data directory (`KBOT_DATA_DIR`, deleted afterwards), so they never
touch your real agents; an e2e build refuses to start without it. Claude Code is replaced by `e2e/fake-claude.ts` (through
`KBOT_CLAUDE_BIN`), so the tests need no account and use no quota. That feature
is never enabled in normal builds. If the app
is already built, run just the tests with `node --test --test-concurrency=1 "e2e/**/*.test.ts"`.

To regenerate the screenshots above: `npm run screenshots`.

## License

Kbot is released under the [MIT License](LICENSE).

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the bot pictures, the
bot icon sets and their licenses.
