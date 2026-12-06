# relaybot.

**One calm inbox for all your students' Gmail.**

relaybot. is for education agents who look after many students' Gmail accounts,
usually one Chrome profile per student. Instead of opening each profile to look for
updates, every student's important mail (offers, CAS / I-20 / CoE, visa decisions,
refunds) arrives in one searchable inbox, labelled by student and country, with the
full email text.

No student passwords and no paid services. _Made by [Arges](https://argesbd.com)._

---

## The four parts

```
 student Gmail ─┐  connector (Google Apps Script, runs on Google's servers
 student Gmail ─┤             every 15 min, even with Chrome closed)
 … 300 students ┘                     │
                                      ▼
                         relaybot. server  (Vercel + Postgres)
                         • keeps every student's mail for N days
                         • dashboard: students, on/off, names, setup
                                      │
                                      ▼
                     relaybot. Chrome extension (side-panel inbox)
                                      │  Open in Gmail
                                      ▼
                     profile helper → opens the mail in that student's profile
```

| Part | Folder | What it does |
| --- | --- | --- |
| **Server** | `server/` | Stores students, mail and read/handled ticks in Postgres. Dashboard with logins for your whole team. Deployed on Vercel. |
| **Connector** | `server/public/connector.gs` | A small Apps Script inside each student's Google account that sends new mail (inbox, all tabs, spam) to the server. Read-only. |
| **Extension** | `extension/` | The inbox: country tabs, search, day headings, reader, handled ticks, notifications. |
| **Profile helper** | `extension/helper/` | Optional. Lets **Open in Gmail** open the mail in the right student's Chrome profile. |

Because everything lives on the server, **updating or reinstalling the extension never
loses anything**: sign in again and your students, mail and ticks come back.

---

## Setup

### 1. Deploy the server on Vercel (once, about 10 minutes)

1. Go to [vercel.com](https://vercel.com), sign in with GitHub, and click **Add New › Project**.
2. Import the **relaybot.** repository. Before deploying:
   - **Root Directory:** click *Edit* and choose **`server`**.
   - **Framework Preset:** *Other*. Leave the build settings empty.
   - **Environment Variables:** add **`ADMIN_PASSWORD`** with the password you want to
     use for relaybot. (make it long; it protects all your students' mail).
   - Click **Deploy**.
3. Add a database: in the project open **Storage › Create Database**, choose
   **Neon (Postgres)**, the free plan, and connect it to this project. This adds
   `DATABASE_URL` for you.
4. Redeploy so the database is picked up: **Deployments › ⋯ › Redeploy**.
5. Open your project's address (for example `https://relaybot-yourname.vercel.app`)
   and sign in with your password. The tables are created automatically.

> Vercel deploys the **production** site from the repository's default branch (`main`).
> This repository keeps its code on `main`, so production deploys from it. If you use another branch, set
> *Settings › Git › Production Branch* to the branch you use. Preview deployments are
> password-protected by Vercel, so student connectors can't reach them.

### 2. Install the extension

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and
   choose the `extension/` folder. Pin relaybot.
2. Open relaybot. **Settings**, enter your server address, your email and password
   (the owner leaves the email empty), click **Sign in**, and allow Chrome to talk to
   that address.

### 3. Connect your students (dashboard › Connect)

- **Once:** create the connector sheet. Copy the connector script (your server address
  and secret are already filled in), paste it into a Google Sheet's
  **Extensions › Apps Script**, share the sheet as *Anyone with the link · Viewer*,
  and paste its link into the dashboard.
- **Per student, about a minute (anyone on the team):** in the student's Chrome
  profile open the copy link, click **Make a copy**, then
  **relaybot. › Connect this Gmail**, allow access (*Advanced › Go to relaybot.
  connector* on Google's "unverified app" screen; it's your own script), and type
  **your connect code** from the Connect page. The student is added to you. If they
  already belong to someone else, you get shared access instead.

Students appear on the dashboard's **Students** page as they connect. Their names are
picked up from their mail automatically; you can also edit them or paste a list as
`email, name, country`.

### 4. Add your team (dashboard › People)

1. Create your **teams**, for example *Italy*, *UK*, *Canada & USA*.
2. **Add person** for each colleague with their role and team. relaybot. shows a
   one-time password to send them; they can change it under *Settings*.
3. Give students to counselors: tick students on the **Students** page and use
   **Assign to**, or paste a list as `email, name, country, counselor`.

| Role | Sees | Can |
| --- | --- | --- |
| **Admin** (CEO, COO) | every student | everything: people, teams, settings, connector |
| **Team head** | every student in their team | turn students on/off, assign them within the team, add students to the team |
| **Counselor** | students assigned to them, or shared with them | read mail, tick it handled, add students (they become theirs), rename and share their own students |

- Each person's inbox and notifications only include the students they can see.
  Heads and admins also get a **Mine / My team / Everyone** switch, and can choose
  to be notified only about their own students.
- Ticks are shared, and the inbox shows **who** handled a mail and when.
- **Sharing:** a counselor can share their own student with any colleague (heads and
  admins can share any student they manage). The colleague can read and tick that
  student's mail; stop sharing any time.
- Moving a student to another counselor hands over their mail history as well.
- Deactivating someone, or resetting their password, signs them out everywhere at
  once. Their students stay where they are, unassigned.
- The owner login (`ADMIN_PASSWORD`, email left empty) always works, so nobody
  can be locked out. Day to day, add yourself as an admin and use your own login.

### 5. Optional: the profile helper (once per computer)

- **Windows:** `extension/helper/windows/install.bat` (double-click).
- **Mac:** `extension/helper/mac/install.command` (right-click › Open).

Then restart Chrome. relaybot. Settings shows whether it's installed and how many
students it matched to a Chrome profile.

---

## Day to day

- **Inbox:** Important / All / Finance / Unread, country tabs, search, grouped by day.
  Shows the last 10 days by default (*dashboard › Settings › Keep mail for*).
- **Students page:** turn any student **off** to hide their mail (turn them back on
  any time and their mail returns), **Edit** a name or country, or **Remove** them.
  Students who stop syncing for 2+ hours are flagged.
- **Updating:** replace the `extension/` folder with the new version and click
  **reload** on relaybot. in `chrome://extensions`. The extension has a fixed ID,
  so Chrome keeps its sign-in. Server updates deploy automatically from GitHub.
- **Passwords:** everyone can change their own under *Settings*. Admins can reset
  anyone's under *People*. The owner password is `ADMIN_PASSWORD` in Vercel; changing
  it and redeploying signs out every session.

## Good to know

- Each connector runs every 15 minutes, so new mail shows up within ~15–20 minutes.
- Spam folders are checked too; spam is labelled and never marked High.
- Google's free Apps Script limits and Neon's and Vercel's free plans are comfortably
  above what this needs.

---

## Development

```bash
cd server && npm install
DATABASE_URL=postgres://user:pass@localhost/relaybot ADMIN_PASSWORD=dev node dev.js
```

Tests run the real API, the real connector script and every role (admin, team
head, counselor) against a local Postgres (the test database is wiped):

```bash
cd server && TEST_DATABASE_URL=postgres://user:pass@localhost/relaybot npm test
```

### Layout

```
server/
  api/            login, ingest (connectors), sync + mail (extension), accounts (students),
                  users (people + teams), settings
  lib/            db (Postgres + schema), auth (password, signed tokens), engine (keywords)
  public/         dashboard (index.html, app.js, app.css) + connector.gs
  test/           end-to-end API tests
  dev.js          local server that runs api/ like Vercel does
extension/
  manifest.json   MV3, fixed extension ID
  src/            background (sync), panel (inbox), options (sign-in, helper)
  helper/         profile helper: windows/ (PowerShell), mac/ (Perl, also Linux)
```

Fonts: Inter and Source Serif 4 (SIL Open Font License).
