# Tags, filters and search

> Released in v1.0.3 · Group bots with colored tags, click a tag chip under Search to filter the sidebar, or search by bot or tag name.

## What it does
- Tags are shared by all bots. A tag has a name (unique ignoring case, up to 30 characters) and one of 11 colors.
- You manage tags in a bot's **Edit** dialog, **Tags** tab (see `edit-any-time.md` for the dialog itself). Every tag change saves right away; the footer says "Tag changes save automatically".
  - **On this bot**: the bot's tags as chips, then an "Add a tag…" field. Typing suggests up to 6 matching tags (those that start with the text come first), plus "Create tag “x”" when no tag has that exact name. Arrow keys move, Enter picks, Escape clears the text, Backspace on an empty field removes the last chip.
  - **All tags**: every tag with a checkbox for this bot and how many bots use it. "New tag" adds a tag that isn't on any bot. Each row's "…" menu has Rename, a Color radio group, and "Delete tag…", which asks first ("It will be removed from N bots.").
- A new tag gets the first palette color no tag uses yet, and cycles once all 11 are taken.
- Tags show tinted with their color: up to 3 on a sidebar row (then "+N", the rest named on hover), up to 5 next to the name in the chat header.
- Under Search, tag chips filter the sidebar. **All** shows every bot. A tag chip shows only bots with that tag. Clicking the picked chip again goes back to All.
- Search matches bot names, the preview line and tag names. Teams match on their name or preview, and a team stays listed if its orchestrator or any member matches.
- A team's tags are its orchestrator's tags. Team settings has a Tags tab for them (see `agent-teams.md`).

## How it works
1. **Loading tags.** `useTags` (`src/lib/hooks.ts`) calls `backend.listTags` → `list_tags` → `Store::tags` (sorted by name, case-insensitive). It then listens to `backend.onTags` (`kbot://tags`), which `events::tags_changed` emits with the full list after every add, rename, recolor or delete.
2. **Tags on bots.** Each `Bot` carries `tags: string[]` (tag ids in the order added). `Store::bots` / `Store::bot` read them through the `BOTS` query, which adds `tag_ids` as a `json_group_array` over `bot_tags` ordered by `added_at`. `bot_from_row` parses it. The UI resolves ids to tags with `tagsOf` (`src/components/tags.tsx`), which drops ids of deleted tags.
3. **Creating a tag.** `TagInput` (Enter or a click on "Create tag") calls `backend.createTag(name, bot.id)`; the "New tag" row calls `backend.createTag(name)`. Both go to `create_tag`, which runs `Tag::clean_name`, then `Store::insert_tag` (picks the color, maps the UNIQUE error to "A tag named “x” already exists" via `tag_err`). With a `bot_id` it also runs `Store::set_bot_tag`. It emits `kbot://tags`, and `kbot://bots` when a bot got the tag.
4. **Changing a tag.** `TagRow` / `TagMenu` call `backend.renameTag` → `rename_tag` (`Store::rename_tag`), `backend.setTagColor` → `set_tag_color` (`Tag::check_color`, `Store::set_tag_color`), and `backend.deleteTag` → `delete_tag` (`Store::delete_tag`; `ON DELETE CASCADE` takes it off every bot). Delete also emits `kbot://bots`.
5. **Putting a tag on a bot.** Chips, the checkbox and suggestions call `backend.setBotTag(botId, tagId, on)` → `set_bot_tag` → `Store::set_bot_tag` (`INSERT OR IGNORE` or `DELETE` on `bot_tags`). It emits `kbot://bots` only if something changed.
6. **Showing tags.** `BotRow` in `Sidebar.tsx` renders `TagLabels` (max 3). `TeamGroup` renders the lead's tags. `ChatView` renders `TagPills` (max 5) in the header, and `TeamChatView` the lead's (max 4). Both use the `tag-tint` CSS utility in `src/index.css`, colored through `tagStyle` (sets `--tag`); dark mode uses a stronger tint.
7. **Filter and search.** In `Sidebar`, the `visible` memo filters entries by `filter` (the picked tag) and `query` (lowercased). `TagFilter` renders the "All" chip and one chip per tag, with `aria-pressed` on the picked one.
8. **Remembering the picked chip (uncommitted).** `useSavedTagId` loads the saved pick with `backend.getSidebarTag` → `get_sidebar_tag` → `Store::sidebar_tag` and saves each pick with `backend.setSidebarTag` → `set_sidebar_tag` → `Store::set_sidebar_tag`. The value lives in `app_settings` under `sidebar_tag`; an empty string means All. A pick made before the saved value loads wins (the `picked` ref).
9. **Mock backend.** `mockBackend.ts` keeps `tags` in memory with `sortedTags`, `emitTags` and `cleanTagName` (mirrors `Tag::clean_name` plus the case-insensitive UNIQUE). `createTag` picks the first unused `TAG_COLORS` entry. `deleteTag` strips the id from every bot. `getSidebarTag` / `setSidebarTag` use a `sidebarTag` variable, so the pick isn't kept across reloads there.

## Core files
| File | What to look at |
|---|---|
| `src/components/EditBotDialog.tsx` | `TagsTab`, `TagInput`, `TagRow`, `TagMenu`, `NameInput`: the whole tag editing UI |
| `src/components/tags.tsx` | `TagDot`, `TagLabels`, `TagPills`, `tagStyle`, `tagsOf`: tag chips everywhere |
| `src/components/Sidebar.tsx` | `Sidebar` (`visible` memo), `TagFilter`, `useSavedTagId`, `ALL_COLOR`, `BotRow`, `TeamGroup` |
| `src/components/ChatView.tsx` | header `TagPills` |
| `src/components/teams/TeamChatView.tsx`, `TeamSettingsDialog.tsx` | the lead's tags in the team header; Tags tab reuses `TagsTab` with the lead |
| `src/lib/api.ts` | `listTags`, `createTag`, `renameTag`, `setTagColor`, `deleteTag`, `setBotTag`, `getSidebarTag`, `setSidebarTag`, `onTags` |
| `src/lib/hooks.ts` | `useTags` |
| `src/lib/types.ts` | `Tag`, `TAG_COLORS`, `MAX_TAG_NAME`, `Bot.tags` |
| `src-tauri/src/commands.rs` | `list_tags`, `create_tag`, `rename_tag`, `set_tag_color`, `delete_tag`, `set_bot_tag`, `get_sidebar_tag`, `set_sidebar_tag` |
| `src-tauri/src/lib.rs` | the commands in `invoke_handler` |
| `src-tauri/src/store.rs` | `BOTS`, `tag_from_row`, `tag_err`, `tags`, `insert_tag`, `update_tag`, `rename_tag`, `set_tag_color`, `delete_tag`, `set_bot_tag`, `sidebar_tag`, `set_sidebar_tag`; unit tests `tags_go_on_bots_in_order_and_come_off_when_deleted`, `tag_names_are_unique_ignoring_case`, `sidebar_tag_is_saved_and_cleared` |
| `src-tauri/src/models.rs` | `Tag` (`COLORS`, `MAX_NAME`, `clean_name`, `check_color`), `Bot::tags` |
| `src-tauri/src/events.rs` | `TAGS`, `tags_changed` |
| `src/index.css` | `@utility tag-tint` and the dark-mode `--tag-fill` / `--tag-text` values |
| `src/lib/mockBackend.ts` | `tags`, `sortedTags`, `emitTags`, `cleanTagName`, the tag methods, `sidebarTag` |

## Data
- Migration `0005_tags.sql`:
  - `tags (id, name UNIQUE COLLATE NOCASE, color, created_at)`.
  - `bot_tags (bot_id → bots ON DELETE CASCADE, tag_id → tags ON DELETE CASCADE, added_at, PRIMARY KEY (bot_id, tag_id))`, index `bot_tags_tag`.
- `app_settings` (from `0002_agent_config.sql`) row `key = 'sidebar_tag'`: the picked filter chip's tag id, `''` for All. No migration needed (uncommitted change).
- Rust `Tag { id, name, color }` and `Bot.tags: Vec<String>`. TS `Tag`, `Bot.tags`, `TAG_COLORS` (mirrors `Tag::COLORS`), `MAX_TAG_NAME` (mirrors `Tag::MAX_NAME`).

## Related e2e tests
| Test file | Test | Why |
|---|---|---|
| `e2e/tags.test.ts` | "tags are made, changed and put on bots from the Edit dialog, and filter the sidebar" | Creates tags from the field and "New tag", renames, recolors, deletes, checks chips in the sidebar row and header, the filter chips (including All), tag search, the pick surviving a relaunch, and the `tags`, `bot_tags` and `app_settings` rows |

Run only these:
```sh
npm run build:e2e
node --test --test-concurrency=1 --test-name-pattern="tags are made" e2e/tags.test.ts
```

## Notes
- **Uncommitted change on `dev`.** It adds the "All" chip and remembers the picked chip across launches (`get_sidebar_tag` / `set_sidebar_tag`, `Store::sidebar_tag`, `useSavedTagId`, the mock's `sidebarTag`, a store unit test). It also extends the e2e test with "All", a relaunch, and the `sidebar_tag` row check. Before it, the pick was plain React state, lost on quit.
- If the saved tag is deleted, `filter` is undefined and every bot shows, but the stale id stays in `app_settings` until the next pick.
- The palette has 11 colors. Teams use the same palette for their color (`Tag::check_color` in `create_team` / `update_team`).
- Export and import carry tags by name (`sharing::put_tags`, the mock's `putTags`): an imported bot reuses a tag with the same name or creates it. `sharing.test.ts` ("an agent is exported…") calls `create_tag` directly and checks this, but export/import isn't released yet.
- Related: `edit-any-time.md` (the Edit dialog's other tabs), `agent-teams.md` (team tags are the lead's), `local-data.md` (where `kbot.db` lives).
