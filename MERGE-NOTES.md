# Merge notes: Snack Overflow (meal poll bot)

Merged on 2026-11-22 by Person A's Claude session, at Kishan's request (instead of a separate merge session).
Sources: `bot/` (Person A), `poll/` from `hackathon-personB.zip` (Person B), `task-split.md` v3.2 (Person B's latest copy, including the "no @mention on poll post" edit).

## 1. Contract check (before connecting anything)

Compared `poll/HANDOFF-B.md` "Functions provided" and `bot/HANDOFF-A.md` against `task-split.md` v3.2.

| Area | Result |
|---|---|
| Person B's 13 functions: names, params, returns, async (`startScheduler` sync), null vs throw | Match |
| Person A's 7 functions: async, throw on failure, `getMembers` → `[{ userId, name }]` | Match |
| Import paths | `require("../poll/poll")`, `require("../poll/scheduler")`, as stated in HANDOFF-B |
| Dates / times / time zone (Asia/Kolkata, no offset) | Match |
| weekStart rule (Monday on or after) | Same in `bot/dates.js` and `poll/scheduler.js` |
| `postPollCard` without @mention | Both sides agree (task-split v3.2 later edit) |

**No mismatches found**, so nothing needed resolving with the developers.

Person B's tests pass on Node 20.20.2 (Person B tested on Node 24).

## 2. What was connected / changed

| File | Change | Why |
|---|---|---|
| `poll/` | Copied in unchanged from the zip (minus `mocks/`) | Person B's half |
| `task-split.md` | Replaced with Person B's copy | It was newer (no-@mention edit) |
| `bot/app.js`, `bot/commands.js` | `require("./mocks/poll")` → `require("../poll/poll")` | Use the real logic |
| `bot/index.js` | Calls `startScheduler({ postPollCard, postSummary, postMenuCard, sendReminder, getMembers })` after the app starts. Real Teams: immediately. Playground: on the first incoming message. `POLL_SCHEDULER=off` disables it. | The scheduler must run inside the bot. In Playground the bot can't send until a message has arrived. |
| `bot/teamsActions.js` | `postSummary` now also flips the original poll card to "closed" | Scheduler-closed polls kept their vote buttons otherwise |
| `bot/teamsActions.js` | `app.api` fallback used only when `CLIENT_ID` is set; `onFirstActivity()` added | Avoid unauthenticated calls to Microsoft's endpoint from Playground |
| `bot/package.json` | `nodemonConfig.ignore: ["data/*"]` | Writing `bot/data/target.json` was restarting the bot under `npm run watch` |
| `bot/mocks/`, `poll/mocks/` | Deleted | Real functions connected; nothing references them |

## 3. How to run

No extra installs: `poll/` uses built-in Node only. Install the bot once with `cd bot && npm install`.

**Tests (all should pass):**
```bash
cd poll && node test.js && node test-menu.js && node test-scheduler.js
cd ../bot && node scripts/testDates.js && node scripts/testPollCard.js
```

**Playground:**
1. Terminal 1: `cd bot && npm run watch`
2. Terminal 2: `cd bot && npx @microsoft/m365agentsplayground`, which opens http://localhost:56150
3. In Group Chat, send `@Test Bot use this chat` (pick the bot from the @ list).
4. Run everything else from Personal Chat (`help` lists the commands).

**Scheduler demo (fast cycle: post → remind → close, repeating):**
```bash
cd bot && POLL_DEMO=1 POLL_DEMO_STEP_SECONDS=30 npm run watch
```
Then send any message in Playground; the scheduler starts on the first message. Polls and results appear in the chat set with `use this chat`.
Demo mode creates polls for future fake weeks. To keep them out of the real data, add `POLL_DATA_DIR=/tmp/polldemo`.

**Real Teams:** VS Code (open the `bot/` folder) → Run and Debug → "Debug in Teams (Chrome/Edge)". Then:
1. Add the bot to a group chat and send `@Snack Overflow use this chat` there.
2. Run commands from a 1:1 chat with the bot.

HR is checked by `HR_EMAIL` in `bot/env/.env.local` (currently Kishan's email).

## 3b. Current deployment (decided 2026-11-22)

- **Where it runs:** on Kishan's laptop, via VS Code **"Run bot (upload app manually in Teams)"** (dev tunnel; skips the toolkit's sideloading check). It only works while the laptop is awake and that run is active.
- **How Teams gets it (2026-11-23):** custom upload is still disabled for Kishan, so the app package (`bot/appPackage/build/appPackage.local.zip`) is **submitted to the org catalog** (Teams → Apps → Manage your apps → Upload an app → Submit an app to your org). The admin approves it in the Teams admin center, and it then appears under "Built for your org". Manifest changes (name, icon, commands) need re-submission and approval; code changes don't.
- **Permanent hosting:** postponed. It needs an always-on host with HTTPS, a persistent disk and a single instance (e.g. Azure App Service with Always On, or a small VM), then an org publish with admin approval.
- **While the laptop is off or asleep:**
  - posts and closes catch up when the bot starts again
  - reminder slots in that period are skipped
  - polls, votes and the target chat are kept on disk

## 4. Where data lives

| Data | File |
|---|---|
| Polls + votes | `poll/data/polls.json` |
| Menus | `poll/data/menus.json` |
| Schedule (after HR's first change) | `poll/data/schedule.json` |
| Target group chat | `bot/data/target.json` |

All are created on first write. No database is needed for one office. Person B's writes are atomic (temp file + rename).
Git: the project is in https://github.com/kishan4100/teams-bot (public). The root `.gitignore` excludes `node_modules/`, runtime data (`poll/data/`, `bot/data/`), and secrets/local settings (`bot/env/.env.local`, `bot/env/*.user`, `.localConfigs*`). After cloning, add `HR_EMAIL=...` to `bot/env/.env.local` yourself.

## 5. Verified vs not yet verified

**Verified:**
- All 5 test scripts.
- End-to-end against a fake Teams endpoint with the real `poll/` code: `use this chat`; manual start (re-posts the poll the scheduler had already created); votes saved to JSON; `remind` with @mentions; `set menu` using the real parser (sample menu → 5 days, 2 warnings) → Confirm → menu saved and posted; `show schedule`; `close poll` → results + card closed; late vote refused.
- Scheduler demo mode: both polls posted, reminders, close + results, cards flipped to closed, cycle repeats.
- Earlier, with mocks, in Playground: poll card, voting, start/close, `use this chat`.

**Not yet verified (needs Playground or real Teams):**
- The merged build in Playground.
- In real Teams:
  - the HR email check (`getMemberById` returning email/UPN)
  - the member list
  - @mentions actually notifying people
  - posting to the group using the API client from HR's 1:1 chat
  - the scheduler posting proactively via `app.api` after a restart
  - whether pasted menu text keeps its line breaks
- Whether custom app upload is allowed in the tenant. If not, use "Submit to org" + admin approval.

## 6. Known behaviour worth knowing

- **Catch-up posting:** the scheduler catches up. Starting the bot between Saturday 10:00 and Monday 10:00 creates that week's poll at once. If no group is set yet, or (in Playground) before the first message, the poll is created but not posted. HR's `start weekly poll` then posts it, with any votes kept.
- **Forgotten cards:** after a restart, the bot forgets which message holds each poll card. Votes still work (a click re-registers its card), and `start weekly poll` re-posts the card.
- **Weekly reminders:** they repeat every 30 minutes from the start time, but only between 09:00 and 21:00. Friday reminders have no time window.
- **Reminder grid:** reminders fire on an exact 30-minute grid, so a slot is skipped if the bot is down at that minute (Person B's known issue). Posts and closes do catch up.

## 7. AI features (Kompass), added 2026-11-23

The bot calls two workflows on Kompass, DotKonnekt's AI platform (dev, tenant `devtest`, project "Snack Overflow"). Code: `bot/kompass.js`, wired in `bot/commands.js` and `bot/app.js`.

| Feature | How to try it | Workflow |
|---|---|---|
| Food Q&A | "what's for lunch on Wednesday?", "did I vote?" | `SnackOverflow_Chat` |
| Plain-English HR commands | "push the friday cutoff to half past 12" → runs `set schedule friday close fri 12:30` (HR check still applies) | `SnackOverflow_Chat` |
| AI menu reading | `set menu` with a messy menu; AI is used only when the normal parser gives warnings | `SnackOverflow_Extract` (task `menu`) |
| Feedback themes | anyone: `feedback 👍 loved the biryani`; HR: `feedback summary` (last 7 days) | `SnackOverflow_Extract` (task `feedback`) |

**Setup:** create `bot/.env` (gitignored) with `KOMPASS_PROJECT_ID=<Snack Overflow project id>`. Ask the team for the id; the project id is the only credential, so don't commit it. Without it, AI is off and the bot behaves as before.

**Test:** `cd bot && node scripts/testKompass.js` (offline) or `node scripts/testKompass.js live` (calls Kompass).

**Notes:**
- Replies take about 3–5 s (menu: about 10 s). The bot shows no typing indicator while it waits.
- Feedback is stored anonymously (date + text only) in `bot/data/feedback.json`.
- Only the asking user's own vote and the saved menus go to the AI, never other people's names or votes.
- Cost per call is shown in Kompass Traces (about $0.008 per chat call in testing).

## 14. Agent remembers actions taken, 2026-11-24

Each message to the agent now carries `recent_actions` (inside `context`): the user's last 8 actions in the last 48 h as `{at, tool, args, status}` with status `done`, `failed: …` or `cancelled by user`. Saved per user in `bot/data/agent-actions.json` (gitignored), so it survives a restart. The short conversation also keeps what the bot just did (`[ran set_schedule {...}]`) instead of being cleared, and `today` now includes the current time (`2026-11-24 12:35 (Tuesday, Asia/Kolkata)`). Enables "do the same for the weekly poll" and "what did you just do?". "done" means the tool ran without an error. No prompt change was needed. There is no edit/undo tool, so "make it 7 pm instead" creates a new alert (delete the old one from `list alerts`).

## 15. Small talk and friendlier fallbacks, 2026-11-24

`bot/smalltalk.js`: greetings (hi/hello/good morning…), how are you, thanks/ok/great, bye, "who are you", emoji-only messages and "what can you do?" are answered in code before the AI (instant, free, works if Kompass is down). It only matches when the whole message is small talk, so "hi, close the poll" still reaches the agent. "What can you do?" and the greeting show example sentences for that person's role (HR sees the HR ones); the examples live in `EXAMPLES` in `bot/agent.js`, one per tool (a test fails if a tool has none). The "I didn't understand" reply now shows 3 examples instead of just "type help". Tests: `node bot/scripts/testSmallTalk.js`.

## 16. Several groups, 2026-12-10

The bot can now be attached to more than one group chat / channel. Each group has its own polls, menu, schedule, alerts, reminder delivery setting and Secret Santa; HR (HR_EMAIL / HR_USER_ID) is still global.

- `poll/scope.js`: AsyncLocalStorage "current group". Every poll module (`poll.js`, `settings.js`, `announce.js`, `santa.js`, `scheduler.js`) reads its files from `scope.dir()`; with no group active that is the base folder, so older data and all older tests work unchanged. The first group keeps the base folder (`dir: ""`); later ones use `poll/data/groups/<id>/`.
- `bot/groups.js`: registry in `bot/data/groups.json` (migrates the old `target.json` into the first group, id `main`). `use this chat` attaches the chat it's sent in; `name this group <n>`, `remove this group` (detach, data kept, comes back on re-attach), `groups`.
- `bot/groupRouter.js`: picks the group per message. Group chat → that chat's group (unattached chats only accept `use this chat` / `help`). 1:1 chat → `… in <group name>` at the end, else the group last used (sticky, with a 📍 note), else the only group, else (employees) the one group they belong to, else a "Which group?" card that then runs the original message. Card buttons carry `_g` (added in `teamsActions.cardMessage`), so a click in a 1:1 chat acts on the right group.
- Scheduler: `bot.listGroups()` makes each 30 s tick run once per group inside its scope (a failing group doesn't stop the others). Without `listGroups` (tests) it behaves as before.
- In-memory maps keyed by poll id (poll cards, card-refresh timers, last-reminded) now use `scope.key(pollId)`, because the same weekly poll id exists in every group.
- Not per-group: anonymous feedback (`bot/data/feedback.json`), the agent's recent-actions memory, HR identity, Kompass settings. Demo mode (`POLL_DEMO=1`) still runs against one group.
- Test: `bot/scripts/testGroups.js` (in `npm test`, now 16 suites).

## 17. MongoDB storage, 2026-12-10

All data goes through `poll/store.js`. With `MONGODB_URI` unset it still uses JSON files exactly as before (local dev, offline tests); with it set, everything is in MongoDB (`MONGODB_DB`, default `snackoverflow`). `index.js` connects at startup and exits if the database can't be reached.

- API (async): `store.col(name, {global})` → `get / all / put / remove / update(id, fn)`; `store.doc(name, {global})` → `get / set / update(fn)`. `update` is an atomic read-modify-write (in-process lock + version check in MongoDB), so 40 people voting at once never overwrite each other. Records belong to the current group (`scope.js`); `global: true` for groups, 1:1 chats, tenant, feedback, agent action logs.
- MongoDB layout: one collection per name; document `{ _id: "<groupKey>|<id>", g, k, v, d }` (`d` = the record, `v` = version). The base group has group key `""`.
- Moved onto the store: polls, menus, schedule, settings, announcements, Secret Santa (poll/), groups, active group, tenant id, 1:1 chats, agent action log, feedback (bot/). Side effects: `groups.*`, `useThisChat`, `noteActivity`, `recentActions`, `announce.list` are async now; `announce.loadAllSync` is gone; agent tool `confirm` may be async.
- Local MongoDB: `docker compose up -d` (see `docker-compose.yml`). Import existing JSON data once: `MONGODB_URI=… node bot/scripts/migrateJsonToMongo.js` (dry run) then `--yes`.
- Tests: `npm test` runs every suite on JSON files; with `MONGODB_URI_TEST=mongodb://localhost:27017` it runs them all again on MongoDB (a throwaway database per suite). `poll/test-store.js` covers the storage contract, 40 concurrent voters, and three server processes updating one record.
- Still single-instance: the scheduler has no lock, so two running copies would both post. Run one instance.

## 18. No selected group any more, 2026-12-23

Replaces the sticky group from section 16. In a 1:1 chat nothing is remembered between requests: `use group X`, the 📍 note and the agent's `switch_group` tool are gone (`use group X` now just explains this). Data stays separate per group; nothing to migrate. The old `active-groups` record is no longer read.

- `bot/groupRouter.js` returns one `group` (named with `… in <group name>`, a card button, the only group, or an employee's only group) or `choices`, the groups the person may mean. Employees only ever get groups they're a member of (`[]` = none).
- `bot/groupChoice.js`: what happens with `choices`. Each command (`COMMANDS`) and agent tool (`TOOLS`) has `group: "none" | "all" | "one"` (default `one`) and an optional `test` (is it relevant in this group?). `all` = shown for every group, labelled. `one` = narrowed with `test`, then a dropdown on the confirm / preview card, or the "Which group is this for?" card for commands without one.
- The dropdown's `groupId` overrides the card's `_g` for `agent_confirm` and `cpoll_post` only. Confirming without a group does nothing.
- The agent gets an optional `group` arg on its tools (only when several groups are possible), so "in Group 2 start the weekly poll" works; menu, votes and open polls in its context are labelled by group. No Kompass prompt change was needed.
- **Adding a command or tool:** set `group: "all"` if it only shows something, `"none"` if it isn't about a group.

## 19. Admin reset API, 2026-12-23

`POST /api/admin/reset` with header `x-admin-key: <ADMIN_RESET_KEY>` deletes all stored data of all groups and clears what the bot holds in memory (`bot/adminReset.js`, `store.clearAll()`). No undo. It exists only when `ADMIN_RESET_KEY` has at least 32 hex characters (else 404); a wrong key gets 401. Messages already posted in Teams stay, and their old buttons stop working. After a reset, send `use this chat` in each group again.

**Storing something new?** Add its name to `GROUP_DATA` or `GLOBAL_DATA` in `poll/store.js`, or the reset will miss it (`bot/scripts/testReset.js` fails until you do).

## 20. Health check, 2026-12-23

`GET /api/health` returns `200 {"status":"ok"}` while the bot is running (`bot/health.js`). No login. The bot starts listening only after the database is connected.

## 21. Groups use their Teams name, 2026-12-23

Teams doesn't send a group chat's name with its messages, so new groups were called "Group 1", "Group 2". `groups.refreshNames()` now reads the name from Microsoft Graph (`GET /chats/{id}`, `topic`): when a chat is attached, at startup, hourly, and when HR sends `groups`. Existing "Group N" names are replaced too. A name HR sets in the bot is never overwritten. Two chats with the same name become "X" and "X 2".

**Needs** the application permission `Chat.ReadBasic.WhereInstalled` (Microsoft Graph) on the bot's Entra app, with admin consent (granted 2026-12-23). That alone is not enough: tried on the real chats the same day, Graph answered 403 "no apps with Azure AD App ID … were found installed in the chat", although the bot is in both. Most likely the installed app isn't linked to the Entra app because `appPackage/manifest.json` has no `webApplicationInfo.id` (= the bot's client id); that needs a new package version and admin approval, and is not confirmed yet. Until it works, or if the chat has no name in Teams, "Group N" stays and `name this group <name>` works as before.

Built 2026-12-28, not uploaded yet: `bot/appPackage/build/snack-overflow-1.0.4-main-company.zip` = 1.0.3 plus `"webApplicationInfo": { "id": "<client id>", "resource": "https://RscBasedStoreApp" }`. For our own company only, so it isn't in `appPackage/manifest.json`. Changing `webApplicationInfo` makes existing users accept the update (Microsoft's "apps update experience" page), and a forum post reports a bot that got no messages after an update until it was removed and added again. Try it at a quiet time.

## 22. People from other companies, 2026-12-28

People from other companies can be in the group chat as external users, and use the bot once their own admin has uploaded our app package in their Teams. Not yet tried with a real second company.

- **Sign-in stays as it is** (`TENANT_ID` = our company). Tried on the real chats: a token from our own tenant works, one from `botframework.com` gets 401, so don't switch the bot to a "MultiTenant" sign-in. Microsoft's [agent tenancy page](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/agent-tenancy): the "Single Tenant" bot type doesn't control where the app can be installed; the Entra app's `signInAudience` does (`AzureADMultipleOrgs`, set in `m365agents.local.yml`).
- Every chat has its own Teams server address and company. `teamsActions.js` remembers them per chat (`chat-servers`) and `apiFor(conversationId)` picks the right client, also after a restart. Send through `apiFor`, not through "the latest message's client".
- A private message to someone new needs that person's own tenant id; `getMembers()` returns it.
- Someone from another company is only served, in a 1:1 chat, for groups they're a member of, even when only one group is attached. `… in <group>` is refused for groups an employee isn't in.
- HR by `HR_EMAIL` only counts for accounts of our own company, because another company's admin decides which emails their accounts have.
- Test: `bot/scripts/testCompanies.js`.
