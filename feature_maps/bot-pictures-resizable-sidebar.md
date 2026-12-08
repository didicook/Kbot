# Bot pictures and a resizable sidebar

> Released in v1.0.1 · Pick one of 20 bot pictures when you create a bot, and drag the sidebar to the width you like (double-click its edge to reset it).

## What it does
- **Create New Bot** ("+" › New bot, or ⌘N) shows a large preview and a grid of 20 pictures (4 rows of 5). A random one is picked when the dialog opens, and you can click any other.
- The picture shows wherever the bot appears: sidebar row, team member row, chat header, the empty chat, the Edit dialog's side column, Plan card rows and the import preview.
- Pictures are chosen only at creation. The Edit dialog shows the picture but can't change it.
- In a team, "Create new agent" (`NewMemberDialog`) has the same 20-picture grid. The orchestrator gets a random picture you can't pick, and team views draw it with the crown `LeadAvatar` instead.
- Bots made before 1.0.1 keep their old avatar: a robot glyph or a shape, in a color. These are still drawn but no longer offered.
- **Sidebar width.** Drag the sidebar's right edge to resize it between 220 and 420 px. Double-click the edge to go back to 290 px. The width is remembered across launches.

## How it works
### Pictures
1. `NewBotModal` holds `image` (a `BotImage`, random from `BOT_IMAGES` at first). The "Picture" radiogroup renders each choice with `ImageAvatar`. Create calls `backend.createBot(name, image)`.
2. `api.ts` → `invoke("create_bot", { name, image })` → `create_bot` in `commands.rs`. It builds a `Bot` with `avatar: Avatar::Image { image }`, saves it with `Store::insert_bot`, emits `kbot://bots` (`events::bots_changed`) and starts onboarding with `setup::ensure` (see `setup-in-chat.md`).
3. `Store::insert_bot` stores a picture as `kind = 'icon'`, `icon = 'bot07'` (the serde name) and `color = ''`. The `bots.kind` CHECK in migration 0001 only allows `'icon'` and `'shape'`, so this avoids rebuilding the table. No migration was needed.
4. `bot_from_row` reads it back: `kind = 'icon'` with an empty color becomes `Avatar::Image`, with a color `Avatar::Icon`, and `'shape'` becomes `Avatar::Shape`.
5. The UI renders `bot.avatar` with `BotAvatar`, which switches on `avatar.kind` to `ImageAvatar`, `IconAvatar` or `ShapeAvatar`. `ImageAvatar` finds the PNG with `import.meta.glob("../../assets/bots/*.png")`.
6. Team members made in a team pass the picture through `create_team_member` or the `NewTeam.members[].image` / `leadImage` fields of `create_team`, both via `team_bot` (see `agent-teams.md`).
7. **Mock backend.** `mockBackend.createBot` stores `avatar: { kind: "image", image }` in memory.

### Sidebar resize
1. `Sidebar` gets `[width, setWidth]` from `useSidebarWidth` and sets it as the `<aside>` style width.
2. `useSidebarWidth` reads `localStorage["kbot.sidebarWidth"]` once (falls back to `DEFAULT_WIDTH` = 290), clamps every value with `clampWidth` (`MIN_WIDTH` 220, `MAX_WIDTH` 420), and writes it back to localStorage on every change. Errors from localStorage are ignored, so the width still applies for the session.
3. `ResizeHandle` is a 6 px `role="separator"` strip on the right edge. `onPointerDown` (left button only) captures the pointer and records the start x and width in a ref. `onPointerMove` calls `onResize(start.width + dx)`. `onPointerUp` / `onPointerCancel` end the drag. While dragging, `document.body.style.cursor` stays `col-resize`. `onDoubleClick` calls `onResize(DEFAULT_WIDTH)`.
4. No backend or Tauri command is involved, and the width is not in `kbot.db`.

## Core files
| File | What to look at |
|---|---|
| `src/components/NewBotModal.tsx` | `NewBotModal`: random first pick, "Picture" radiogroup, `backend.createBot` |
| `src/components/avatars/BotAvatar.tsx` | `BotAvatar`: picks the renderer by `avatar.kind` |
| `src/components/avatars/ImageAvatar.tsx` | `ImageAvatar`, `SOURCES`: the 20 PNGs via `import.meta.glob` |
| `src/components/avatars/IconAvatar.tsx`, `botIcons.ts` | `IconAvatar`, `BOT_ICON_GLYPHS`: older robot glyphs |
| `src/components/avatars/ShapeAvatar.tsx` | `ShapeAvatar`, `SHAPES`, `FRAMES`: older shape avatars |
| `src/assets/bots/bot01.png` … `bot20.png` | the pictures (credits in `THIRD_PARTY_NOTICES.md`) |
| `src/components/teams/teamDialogs.tsx` | `randomImage`, `NewMemberDialog`: the picture grid for a new team agent |
| `src/components/Sidebar.tsx` | `useSidebarWidth`, `ResizeHandle`, `clampWidth`, `DEFAULT_WIDTH`/`MIN_WIDTH`/`MAX_WIDTH`/`WIDTH_KEY`; `BotRow` and `TeamMemberRow` avatars |
| `src/lib/types.ts` | `BOT_IMAGES`, `BotImage`, `Avatar`, `BOT_ICONS`, `BOT_SHAPES` |
| `src/lib/api.ts` | `createBot(name, image)` |
| `src-tauri/src/commands.rs` | `create_bot`, `team_bot` |
| `src-tauri/src/models.rs` | `BotImage`, `BotIcon`, `BotShape`, `Avatar` |
| `src-tauri/src/store.rs` | `insert_bot` (picture as icon with no color), `bot_from_row`; unit test `pictures_round_trip_next_to_older_avatars` |
| `src/lib/mockBackend.ts` | `createBot` |

## Data
- `bots.kind`, `bots.icon`, `bots.shape`, `bots.color` from `0001_create_bots_and_messages.sql`. A picture is `kind = 'icon'`, `icon = 'bot01'…'bot20'`, `color = ''`. No new migration.
- Rust `Avatar::Image { image: BotImage }` (serialized `{ "kind": "image", "image": "bot07" }`), next to `Avatar::Icon` and `Avatar::Shape`. TS mirror: `Avatar`, `BotImage`, `BOT_IMAGES`.
- Sidebar width: `localStorage` key `kbot.sidebarWidth` (a number in px) in the webview, not in SQLite.

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/create-bot.test.ts` | "a new bot is saved to SQLite and listed in the sidebar" | Picks `bot07` in Create New Bot, checks the sidebar row's `<img>` src, and checks the row is `kind 'icon'`, `icon 'bot07'`, `color ''` in `bots` |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="a new bot is saved" e2e/create-bot.test.ts
```

## Notes
- Every e2e test that makes a bot goes through `createBot` in `e2e/app.ts`, which clicks a picture (default `bot01`) in the "Picture" radiogroup. Renaming that `aria-label` breaks them all.
- **Untested:** the sidebar resize (drag, clamping, double-click reset, saving to localStorage) has no e2e or unit test. The random first pick and the old icon/shape avatars are only covered by the Rust unit test `pictures_round_trip_next_to_older_avatars`.
- Adding a picture means a new PNG in `src/assets/bots/`, a new `BotImage` variant in `models.rs`, and a new entry in `BOT_IMAGES` in `types.ts`. Keep the three in step, or `bot_from_row` fails to parse the row.
- The grid is laid out 5 per row by `rows(BOT_IMAGES, 5)`.
- Export and import keep a bot's avatar (`sharing.rs`); `ImportDialog` previews it with `BotAvatar`.
- Related: `personal-agents.md` (creating bots), `setup-in-chat.md` (what starts after Create), `local-data.md`.
