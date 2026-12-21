# Motionshot

English | [简体中文](./README.zh-CN.md)

Open-source AI agent for motion video and motion graphics. One sentence becomes a film: each shot is code, the edit is a file, and human edits are never overwritten.

> The studio UI and CLI help are currently in Chinese. The agent replies in the language you use. Button names below are shown in Chinese so you can find them in the UI.

Three hard constraints:

- **The picture is code.** The agent writes `frame(t)` pages; the same timestamp always yields the same frame. Stock footage, images, and video are optional tools, not a prerequisite for a finished film.
- **Decisions live in files.** The edit is `film.html`, the treatment is `treatment.md`, and each shot is `shots/<id>.html`. The runtime stays thin.
- **Human edits are never overwritten by the agent.** Manual changes go into `overrides`; gates can only be approved by a person; the agent reviews itself at most twice and never loops forever.

## Architecture

```
capabilities (optional TTS / stock / images)
        │
guides ─┼─→ agent (tool loop) ──→ studio (chat + preview)
        │        │
protocol ────────┤
   │             ▼
   └──→ render (OpenFilm) ──→ review (health check)
```

| Package | Role |
| --- | --- |
| `packages/protocol` | Read and write `film.html` (the OpenFilm protocol) and shot pages; statically check film conventions; two-level library of workspaces and films |
| `packages/render` | Wrap the OpenFilm renderer behind a CLI: full film, stills, determinism checks, per-shot re-render; procedural music and sound effects; `pnpm render` |
| `packages/review` | Film health check: black frames, freezes, loudness, plus contact sheets for the agent and frame grabs for posters; loudness normalization on delivery |
| `packages/guides` | Reference registry: built-in method and style guides, film-local guides, our own cases, and a user-installed external style pack (Lemo, only when present on the machine). Knowledge is documentation and examples are readable projects; neither is binding |
| `packages/capabilities` | Narration TTS, speech check-back, stock search, image generation. No key means the tool reports itself unavailable; it does not block delivery |
| `packages/agent` | 45 atomic tools + an OpenAI-compatible tool loop + the film workspace (per-turn change set and undo, gates, asset index and render log, decision log). There are no approve or undo tools |
| `packages/studio` | Workbench: workspace → film, playback and live preview, timeline and targeted revision, undo, chat and confirmation cards, mid-run stop, reconnect, and a settings UI for keys (Node HTTP, zero build) |
| `packages/cli` | The `motionshot` command (what `npx` runs): `studio` / `agent` / `render` / `doctor` |

The render boundary is the [OpenFilm](https://www.npmjs.com/package/openfilm) CLI (MIT), pinned at `0.5.5`. Its JS API was reorganized wholesale between 0.4 and 0.5; only the CLI and the file format are a stable surface.

## Quick start

Use it directly (no clone; needs Node 22.18+ and ffmpeg):

```bash
npx motionshot doctor     # check Node, ffmpeg, and whether a model is configured, plus the renderer's own checks
npx motionshot studio     # chat workbench at http://127.0.0.1:8787; the library is created in .motionshot/ under the current directory
```

After the workbench opens, click 「设置」 (Settings) at the bottom left and fill in the model endpoint, key, and model name (any OpenAI-compatible API). Saving takes effect immediately: no restart, no hand-editing files. Config is written to `.env` in the current directory. To make a film from the CLI, use `npx motionshot agent --brief "…"`. To rebuild a finished film, use `npx motionshot render --dir <film folder>`. To import an existing film from a directory, use `npx motionshot import --source <directory>` (an export package with `state.json` is imported whole; a plain film folder without it is fine and only content is copied). The import button in the studio sidebar does the same thing.

> `motionshot` and `@motionshot/*` are **not yet published to npm**, so the commands above will work only after publish.
> The packages are already laid out for publish (`pnpm -r pack` shows what each package would include). See [Publish](#publish).

From source (development):

```bash
pnpm install
pnpm motionshot doctor   # the same command as npx motionshot doctor
pnpm example      # render examples/hello → out/hello.mp4 (7.5s, 1280×720, with a crossfade)
pnpm test         # offline tests; does not start a browser
pnpm test:ui      # browser smoke: open a film from home → send one line → refresh → undo (skipped by default; needs Chrome/Chromium)
pnpm typecheck    # strict TypeScript check
```

Real render cases (local Chromium + ffmpeg) are skipped by default:

```bash
MOTIONSHOT_NET=1 pnpm test
```

CI runs typecheck and offline tests on every commit and PR. The real-render smoke runs on merge to `main`, on a nightly schedule, and on manual trigger (`.github/workflows/ci.yml`); it does not block commits.
`pnpm test:ui` is a browser smoke and is not part of the default test run. If Chrome/Chromium is missing it only skips; set `MOTIONSHOT_CHROME=<absolute path>` to point at a browser.

## Make a film from one sentence

```bash
cp .env.example .env   # fill MOTIONSHOT_LLM_BASE_URL / KEY / MODEL: any OpenAI-compatible API
pnpm agent --brief "Make a 10-second landscape short that introduces Motionshot to developers" --workspace intro --film main
pnpm agent --brief "Same film, switch to portrait" --workspace intro --film vertical --variant-of main   # variant
pnpm agent --shots --workspace intro --film main --workers 3   # write shots in parallel: split the chosen storyboard across several writers
```

Films live under `<workspace>/<film>/` in the library root (`.motionshot/` under the current directory by default; `--root <directory>` can point elsewhere). A workspace is one brief, one style, and a shared asset set, and can hold several films.
If the workspace or film does not exist, it is created. A new film automatically gets a copy of the workspace-level shared assets (hard links, no extra space).
Gates, manual edits, and the decision audit live in the library (`.motionshot/db/library.db`), so a film must be in the library: a loose folder with no library cannot be used to make a film.

The agent reads the guides first, asks you one round of questions, recommends styles for you to pick, then continues. After that the CLI becomes interactive:
each revision note you type is a new turn; `exit` quits.

`--shots` uses the storyboard chosen in the film (or `--shots-file <list.json>`) and assigns shots in order to several writers (3 by default; `MOTIONSHOT_SHOT_WORKERS` can change this, capped at 8).
A writer only writes the shot pages it was given; out-of-bounds writes are rejected. The edit, narration, music, and render are still done by the main conversation after the writers finish. Undo rolls back that whole batch of writers together.

### Flow and gates

| Step | What the agent does | Output | Gate |
| --- | --- | --- | --- |
| 1 | Asks one round: facts, duration and aspect, assets you already have, who it is for | — | Waits for your answer |
| 2 | Recommends two or three styles | — | You choose |
| 3 | Writes the treatment: three candidate structures, pick one | `treatment.md` | Optional confirmation |
| 4 | Renders key-shot stills from real code and looks at them | Stills | — |
| 5 | Writes each shot page, synthesizes narration (shot length follows real duration), music and sound effects | `shots/`, `assets/` | — |
| 6 | Lays out the edit | `film.html` | — |
| 7 | Renders and health-checks (black frames, freezes, loudness, contact sheet) | Finished film | **look must be approved by you**; films longer than 30 seconds also need a sample approved first |
| 8 | Delivers: film, poster, subtitles, treatment, credits, build script | Everything | Self-review at most twice |

Gates are enforced at the tool layer: if `look` is not approved, `render_film` will only render a short segment. The agent can only *request* approval; it has no tool that grants approval.

### Deliverables

```
.motionshot/                  the whole library: library root = .motionshot/ under the directory you give (current directory by default)
├── db/library.db            library: workspace and film lists, gates and user decisions, manual edits, decision log, review rounds, asset index and render log
├── intro/                   workspace: brief, style, shared assets
│   ├── .state/workspace.json
│   ├── assets/              workspace-level shared assets; each film gets a copy (hard links)
│   ├── main/                one film = one complete OpenFilm project
│   │   └── … (the files below)
│   └── vertical/            another film; a variant copies the source film's edit, pages, and assets as-is
│
 .motionshot/intro/main/
├── film.html          edit: tracks, clips, sound, manual overrides
├── shots/<id>.html    one page per shot, exposing window.film = { duration, ready, frame(t) }
├── timeline.js         shared timeline; pages and music read the same copy
├── treatment.md        treatment
├── credits.md          third-party assets and licenses
├── build.sh            one-shot rebuild (same as pnpm render --dir <film>)
├── poster.png          poster
├── demo.mp4            finished film
├── assets/             narration (and word-level .vtt), music, sound effects, images
└── .state/             state: readable JSON and intermediate artifacts
    ├── credits.json        third-party asset registry
    ├── parts.json          production parts of a long film and each part's progress
    ├── objects/            pre-change content referenced by the change set, named by sha256 (undo restores from here)
    ├── conversation/        conversation shards: one <turn>.jsonl per turn, one event per line (full original + the human-facing half); source of truth for the model-side conversation and breakpoints
    │   └── prompts/         system prompts stored once by content address; events keep only the hash
    ├── stills/             keyframes and contact sheets
    ├── samples/            samples (a version that rendered only a range)
    ├── reference/          reference images and videos
    └── cache/
        ├── render/         segment cache: one video per shot segment; reused when content is unchanged
        └── staged/         external writers (renderer, poster) land here first, then are moved into the film after content is booked
```

The library root and state live in dot-directories: Finder / File Explorer hide them by default, and `rg` plus IDE global search skip them. To search state files, add `--hidden`.
Gates and user decisions (which stage was approved, which style/structure was chosen), manual edits, the decision log, review rounds, the asset index (call key → file in the film; contact sheets are keyed by shot id),
and the render log (the last successful full-film key and output, and the last full-film render failure) are not in the film's files. They live in `db/library.db`:
only a person can write them (the studio API, or a CLI reply). The agent can only read them.

Retention keeps a long-running film from growing without bound. It runs after each turn finishes and after undo:

- **Conversation shards**: the last 20 turns keep the full process (`MOTIONSHOT_CONVERSATION_KEEP_ROUNDS` can change this). Older turns are compressed to the first and last lines — what the user asked and what the agent finally answered stay;
  tool calls, model requests, and other process detail go with the shard. The `conversation` rows in the library (status and usage) are kept forever.
- **Pre-change content**: `.state/objects/` keeps only what the change set still references (turns that can still be undone). Unreferenced objects are deleted.
- **Segment cache**: segments in `.state/cache/render/` whose `mtime` is older than 14 days are deleted (`MOTIONSHOT_SEGMENT_KEEP_DAYS` can change this; 0 means clear as soon as render finishes). Eviction does not look at the current edit; old segments left by a version switch can still be reused.
- **Execution spans**: `spans.jsonl` and its archives under `.state/` whose `mtime` is older than 14 days are deleted (`MOTIONSHOT_SPAN_KEEP_DAYS` can change this; 0 means clear as soon as the turn finishes). Spans are only for debugging; nobody else reads them. Other state files are left alone.

### Revision

- **Locate from the edit**: find shots from `film.html`, not by guessing from the video.
- **Book the change before writing**: at the start of each turn, every write the agent makes to film files is first recorded in the library change set (pre-change content goes to `.state/objects/<sha256>`, with a row of before and after hashes), then the file is touched.
  Cache, stills, samples, conversation, references, and the renderer's internal directories are not in the change set — undo must not touch them.
- **One sentence can undo a turn**: undo marks that turn as voided in the library, then puts files back in reverse order (files created in that turn are deleted, changed files are restored), and voids that turn's conversation
  (the model will not think the change happened, and the UI will not treat a voided film as the finished film). Files you edited yourself in that turn keep your version; an untouched finished film stays. If a crash happens mid-undo, leftover rows in the change set are the unfinished rollback; the next time the film is opened, undo continues.
  Undoing the first production turn returns to the empty film from before work started. Confirmation is an inline bar above the input, not a native browser dialog.
- **Per-shot re-render**: the full film is rendered in segments at shot cuts. Each segment's cache key includes only the clips and assets used in that time range. Changing one shot re-renders only that segment;
  the other segments are concatenated (frame-identical to a full render). A manual edit to one clip likewise re-renders only that segment. Document-only changes do not trigger a re-render.
  On delivery, overall loudness is automatically brought to -14 LUFS (linear gain only; picture is untouched, no limiter), so the health check no longer stalls on loudness.
- **Variants**: make another version in the same workspace (aspect, copy, duration). `--variant-of` copies the source film as-is; the agent only redoes what you asked for,
  and unchanged shots reuse the segment cache.
- **Validate before write**: pages and the edit are written atomically. A write that would make the film invalid is rejected and rolled back.
- **Manual-edit protection**: human changes are stored as library patches (one row per clip and located element, with a write time). When `put_film` / `patch_film` writes, it merges those patches back into the edit cell by cell, so the agent cannot overwrite them.
  Merge is by time: if the patch is newer than the agent's last write of the edit, it is the latest intent and is applied. If it is older, it is applied only when that cell in the file is still the patch value —
  if you later changed the same cell in `film.html` to a new value, the old patch is not applied.

## Chat workbench

```bash
pnpm studio                                    # http://127.0.0.1:8787; library root defaults to the current directory (library in ./.motionshot/)
pnpm studio --root <another directory> --port 8787 --max-steps 24
```

- **Sidebar**: navigation on top, tools below. Under the brand is 「首页」 (Home), which starts something new. The middle is the workspace list; the current workspace expands its films, and films are switched here (the main area no longer has a film strip).
  The bottom has assets, guides, settings, and a model-status line. It can collapse to an icon rail.
- **Home**: opening the workbench lands here, and there is only one job — start. Above the input are two entries: 「做一支片子」 (Make a film: say the topic, audience, and length; the agent opens the film and takes you in) and
  「建一个项目」 (Create a project: several films share one set of constraints and a plan; this opens the workspace page). Below is a row of inspiration cards (real cases from `cases/` first; if those cannot be read, 16 built-in starters). Clicking one only fills the input.
  「全部灵感」 (All inspiration) expands the full set. When creating a project, that row becomes four project templates.
- **Workspace page**: click a workspace name in the sidebar. The header has the cover, name, one-liner, and 「编辑设定」 (Edit settings). On the left is the film list (thumbnail, title, duration, status); on the right is the overall plan,
  each row marked 「已开 / 未开」 (opened / not opened) and matching the films on the left. Below are the shared constraints (background, intent, goals, audience, platform, style). Fields you edited by hand are marked 「你改过」 (you changed this).
  「加一部」 (Add a film) explicitly opens one. You can also say "make a 20-second …" in the chat on the right; the agent opens the film and takes you there. A newly created workspace page is unsaved at first, and the page says so.
- **Overall plan**: a topic table in the right column of the workspace page: which films you intend to make, what each should say, and how long it should be. Row order is production order. It is a project-level reference and is not bound to any film.
  「改规划」 (Edit plan) adds, removes, edits, and reorders. Rows you changed are no longer overwritten by the agent. 「照这一行开一部」 (Open a film from this row) at the end of a row only fills the input; the agent expands it into that film's topic and narrative.
  The film page's 「概览」 (Overview) view has a read-only copy of the plan.
- **Workspace-level chat**: on the workspace page, the right column talks about shared constraints and the overall plan. The agent first writes its understanding for you to confirm, then writes back with `update_workspace` / `update_plan`. Saying
  "make a …" uses `create_film` to open a film. This layer does not change files inside a film. The conversation lives in the workspace directory, not in any film.
- **The film page is the video page**: the top bar is 「工作区 › 片子」 (workspace › film) plus the view switch 「成片 / 实时预览 / 概览」 (Film / Live preview / Overview). The main area is only the large picture and the timeline; there is no film strip, option strip, or step strip.
  「概览」 does not open a dialog; it replaces the picture area with this film's topic and narrative, the shot table (click a cell to jump to that shot), usage, and the plan reference. The timeline stays below.
  The player has two views, "finished film" and "live preview". If there is an edit but no finished film yet, it draws from the edit automatically. During playback the progress bar and on-picture tools fade out,
  and return when you move the mouse, press Tab, or pause. Clicking the picture also plays/pauses. The timeline has four tracks: picture, narration,
  subtitles (the narration vtt), and music plus sound effects. Drag the timeline to select a time range, click a shot or subtitle bar to pick a location, pin the current frame in the player, or box-select a region of the picture.
  Those locations hang above the chat input as revision targets; send them with your note to the agent, and click a chip to remove it. 「重新渲染」 (Re-render) at the bottom re-renders by shot;
  unchanged segments are reused.
- **Live progress while working**: during a turn, a progress card floats over the lower half of the picture: elapsed time this turn, five stages inferred from completed tool calls
  (choose a plan → make pictures → add sound → lay out the edit → render and deliver), the latest steps, and counts of shots, narration, stills, sound, and finished film already produced.
  Progress follows the real event stream and does not guess what the agent will do next. When the turn ends the card disappears and the picture is clean again.
  The top line names the step currently in flight (a tool starting, or a model request in flight) and counts seconds, so a long tool or slow request still looks alive instead of freezing on the previous sentence.
- **Workspace settings**: click 「编辑设定」 at the top right of the workspace page. Fields: name, one-liner, background, intent, goals (one per line), audience, platform, style, and cover. These are workspace-level
  constraints; every film in the workspace follows them, and the agent reads them every turn. Fields you change here are no longer overwritten by the agent. Leaving a field empty clears it.
- **Long films**: past 5 minutes, the agent only splits production into internal parts to order the work and record progress. Technical process such as splitting and advancing by part does not enter the product UI and is not confirmed with you.
  You only confirm creative checkpoints: style and narrative, storyboard and keyframes (each shot's number, duration, what the shot says, and at which second the keyframe sits), and the sample for a long film. Full-film render is gated by these confirmations.
- **Parallel shot writing**: the chosen-plan page has 「并行写镜头」 (Write shots in parallel) at the top: shots from this version are split across several writers (3 by default; `MOTIONSHOT_SHOT_WORKERS` can change this). It runs in the background; the UI polls status until they finish and reports the result.
  A writer only writes the shot pages it was given. The edit, narration, music, and render are still done by the main conversation after the writers finish. Writer turns do not enter the chat column; undo rolls back that whole batch together.
- **Right column**: the chat column follows the current layer: the workspace page talks about shared constraints, the film page talks about this film (Markdown text, compact tool rows, thumbnails). When you need to decide, the confirmation card appears in the chat column and
  also floats on the picture; both can be clicked. On a narrow screen the chat column is an overlay and opens automatically when a confirmation card is present.
  Undo restores files changed in that turn in reverse order from the library change set. Undo belongs only to films.
- **Stop mid-run**: during a turn the send button becomes 「停下」 (Stop). In-flight model requests and renders are interrupted; changes already written stay, and undo can restore the whole turn.
- **Input and model picker**: the input is text on top and a toolbar below: model button and 「托管」 (autopilot) switch on the left, send on the right (grey when there is no content or no model is configured).
  Clicking the model button opens a list (fetched from the API's `/models`, with search; if the API cannot list models you can type a model name). Switching models takes effect immediately and writes back to `.env`. Switching is blocked during a turn.
- **Disconnect does not lose progress**: each turn's progress is an event stream with sequence numbers. Refreshing the page or reconnecting after a drop replays the missing segment by sequence number; you do not start over.
  A turn started in another tab also streams in live. If the workbench cannot be reached, the chat column says it is retrying and continues when the workbench is back. Only if the workbench restarted
  (the turn really ended and the closing events cannot be replayed) does it close from the on-disk state.
- **Local only**: requests with a different `Host` (DNS rebinding) and requests from another page (`Origin` mismatch) get 403. Request body limit is 256 MiB.
- **Create does not write; an empty film is a full start page**: clicking 「＋」 on the workspace row in the sidebar does not open a form or write anything. It only opens an unsaved workspace page
  (shared constraints empty, no films). The workspace is actually created only when you chat, change settings, change the plan, add a film, upload a cover, or open the assets panel. Leaving without doing anything leaves no trace.
  If the library has no workspace at startup, it creates 「默认工作区」 (Default workspace) first, so the sidebar is not empty and you can start immediately.
  The empty-film start page uses the same inspiration as home (`cases/` first; if those cannot be read, the 16 built-in starters), at most 4 at a time, with "shuffle" or "all inspiration".
  Clicking one only fills the input. If the same workspace already has other films, you can also make a variant in one click. After the first sentence, an unnamed workspace is renamed from that sentence,
  and that sentence is kept as the workspace brief (display name only; the folder name does not change).
- **Choose a plan**: when several treatments are genuinely valid, the agent uses `propose_options` to offer 2–3 storyboard versions. The main area becomes the version page (version switch, plan title and notes,
  schematic picture, preview controls, and picture / subtitle / narration / music tracks). The chat column lists the plan cards and the confirmation card. Clicking a plan card switches the main area to that version; 「用这个方案」 (Use this plan) hands it to the agent.

The workbench can start without an LLM key; it is then read-only, and creation endpoints return 503. Finished films support Range seeking.
Token usage and duration for each chat turn are stored in the library `conversation` table (by turn, attributed to a film); the workbench reads them by turn. The shard also has a `usage` event that travels with the conversation.
Each film has one conversation ledger, sharded by turn:

- **`<film>/.state/conversation/<turn>.jsonl`**: one file per turn, one event per line — user messages, each model request (only the size of this view and a content-addressed reference to the system prompt; the message body is not stored), model responses, tool arguments and full results, images produced by tools (path only), system-injected messages, hangs, replies, delivery, exceptions, and usage, with time, process, and a film-wide incrementing sequence number. When a long film advances by part, events also carry `part:<id>`.
  Each line also carries the human-facing half `view` (what the user said, the agent's full reply, a trimmed tool row: tool name, argument shape, success or failure, one plain sentence; `null` when it should not be shown). The chat box reads only that — the two halves share one source, so they do not need to be aligned across files.
- **Which turns are still alive is decided by the library `conversation` table**: one row per turn (`running` / `committed` / `voided`). Undo and reset only mark that row `voided`; shard files stay and are not read. Turn numbers are not reused.
  When the workbench restarts or the CLI takes over, the **model-side** conversation and any hanging question are rebuilt from the still-live turns (an unfinished tool call gets a "did not finish" receipt so call and receipt stay paired), and work continues from the breakpoint.

The model's input at each step is not written to disk: it is rebuilt from the shards (the compressed view is derived, not the source of truth).
The workbench is only a frontend for `@motionshot/agent`: all state is derived from disk (`film.html` and `.state/`). It does not render and does not guess shot counts.

## Agent tools

| Tool | Role |
| --- | --- |
| `get_workspace` / `list_references` / `read_reference` | Read a status summary (shot count, duration, validation issues, gates, available capabilities, owning workspace and this film, including the one-shot rebuild command; use `read_file` for the full edit and file text). Search and read references — method guides, styles, and example write-ups return full text; example source lists files first, then reads one (read-only; external examples require a treatment first, and the read includes a contract-difference note) |
| `update_workspace` | Write workspace-level info back to `workspace.json`: name, one-liner, background, intent, goals, audience, platform, style. Fields the user edited in the workbench are not overwritten (listed in `skipped`) unless `force=true`. An empty string does not clear a field |
| `create_film` | Open a new film in the current workspace (usable from both workspace and film layers): write the gist of this sentence into `brief`; when opening from a plan row, write what that row should say into `topic` and how to tell it into `narrative`. After opening, this turn ends and the UI shows a 「去《片名》」 (Go to 《title》) card in chat; the user clicks it to enter. If `variantOf` is given, the new film is a variant of that film. At the film layer, this is refused while the current film is still empty: use `update_film` to change this film; a new film is opened only when the user explicitly asks (`force=true`) |
| `update_film` | Change this film's own name and brief (`title` / `brief` / `topic` / `narrative`): use it when the user describes what this film should do, rather than opening another. After the change the server sends a `title` event and the UI updates the title immediately. Offered only in a film conversation |
| `update_plan` | Write the workspace-level overall plan back to `series.json`: the summary and the full topic table (row order is production order). Offered only in workspace-level chat. Rows and the summary the user edited in the workbench are not overwritten (listed in `skipped`), and edited rows cannot be deleted (listed in `kept`), unless `force=true`. An empty string does not clear a field |
| `ask_user` / `request_approval` | Ask an open question or a simple text choice; request confirmation of a creative stage (`treatment` = style and narrative / `look` = storyboard and keyframes / `sample` = sample). The reply can only come from the user |
| `propose_options` | Offer 2–3 style or storyboard versions for the user to pick: structure writes title, notes, shots, subtitles, narration, music; style writes name, palette, type, and motion. The choice is the treatment decision, stored in `checkpoints`, so a separate treatment approval is not requested |
| `write_file` / `edit_file` / `read_file` / `list_files` / `recall` / `delete_file` / `put_film` / `patch_film` | Write shot pages, scripts, documents. `edit_file` replaces only those spans in an existing file (`old` must match the file text exactly and appear only once; multiple spans are applied in memory in order; if any span fails, nothing is written), so a few edits do not require rewriting the whole file. Read files inside the film (also files of other films in the same workspace, to reuse style; 12000 characters at a time by default; the receipt gives `total` and `nextOffset`; continue with `offset`). `list_files` lists files in the film (including assets under `assets/`, filterable by prefix or keyword — use it to find paths, do not guess). `recall` retrieves the original receipt from the execution trace after it was folded or truncated. Delete files this turn produced. Write the whole edit (manual edits are kept automatically). `patch_film` takes only the clips to change (upsert to add or replace, remove to delete); other clips stay — use it for long films or when only a few shots change, instead of rewriting every clip. `write_file` / `edit_file` and `delete_file` cannot touch the edit, `assets/lib`, `assets/fonts`, or hidden paths such as `.state/`: gates, manual edits, and the decision log belong to the user. `delete_file` also cannot delete things that already exist in the real folder (a delivered film, the user's own files) |
| `log_decision` | Append a decision-log entry |
| `add_research` / `read_research` / `check_facts` | Fact ledger: record a fact card (claim, source URL, publish date or data-as-of date; if there is no source, record it as unverified), read the ledger (optionally by keyword), and check whether numbers, amounts, and dates in the draft have matching ledger entries. The ledger stores claims and sources, not page bodies. It is a hint, not a gate |
| `add_memory` / `read_memory` | Short memory: record a name or phrasing (`term`), a settled style anchor (`style`), a visual technique already used (`technique`), or a promise not yet kept (`promise`). One sentence. Long films split internally append at the end of a part, and the next part pastes them into the first message. Terms, style anchors, and techniques are not reworded; to change one, write a new entry. Fact sources still go through the fact ledger |
| `generate_voice` | Synthesize one narration line; returns real duration and word timings (start and end seconds of each word in `words`; the matching `.vtt` holds the same data). The whole film uses one provider and voice (the first line that gives `provider` / `voice` is recorded in `film.json`). Optional speech check-back (when the voice API does not return word timings, timings heard by check-back are used as fallback; check-back language is inferred from the copy, and the first `language` given is reused). If unavailable, it reports that honestly and continues as a silent film |
| `list_voices` | List voices for the current or a named provider (id, name, language, gender, whether word timings are included), with search and language filters. Check this before changing voice or when the user asks which voices exist; do not invent voice ids |
| `get_media` | Fetch one asset into `assets/`: for `kind=image`, `query` uses stock search (with license) and `prompt` uses image generation; for `kind=video`, only `query` can search live-action video (passing `prompt` is an explicit error). Returns size and asset duration so the edit can write `start` / `end`. If unavailable, it reports that explicitly |
| `make_music` / `make_sfx` | Music or sound effects: with no source named, local samples / code synthesis are used. `elevenlabs-music`, `elevenlabs-sfx`, `stability`, `minimax`, `suno`, `fal`, and `replicate` are paid generative sources and must be named. Available sources and what each can do are in `get_workspace`'s `capabilities.audio.providers`. Music is generated by mood and section energy; long films are split by production part; over 2 minutes it is compressed to flac |
| `find_audio` / `use_audio` | Search existing assets on Freesound (sound effects and music) and Jamendo (music); returns duration, tags, license, and preview URL. After a candidate is chosen, fetch it by id into `assets/`; license and author go into credits |
| `use_lib` / `use_font` | Put third-party libraries the page needs (p5, three, gsap, lottie, katex) and open-source fonts (Google Fonts, OFL; Chinese fonts include only the glyphs used) into `assets/`, so render does not hit the network. Version and license go into `credits`. Changing a library version invalidates the segment cache and re-renders the whole film |
| `mix_audio` | Duck music under narration: lower music where there is voice, written as `volume` overrides on the edit (clips the user edited or locked are left alone), and report shots whose narration is longer than the picture |
| `check_plan` / `check_subtitles` / `check_cues` | Check the treatment (how far the total is from the target, whether each narration beat is long enough to speak at the speaking rate), subtitles (characters per line and whether dwell is long enough to read), and cuts versus beats (how many milliseconds each cut is from the nearest beat) |
| `check_film` | Check the edit and pages. One tool, three `aspect`s: `density` picture density (a single shot at most 10 seconds, at least 8 shots per minute); `sync` whether picture and sound line up (picture vs narration start, trim and speed, narration longer than picture, stale cue table, whether the page reads the cue table); `fonts` whether text falls outside a font subset (a Chinese font loaded with `text` by `use_font` includes only the glyphs used; new characters after a copy change silently fall back to another font). By default only `problems` and counts are returned; per-shot detail uses `detail=true` |
| `voice_cues` | Convert narration word timings into film time and local time on the owning shot page, and write `voice.js`. Pages read `window.VOICE` to pick nodes by word. Re-run after narration or the edit changes |
| `export_subtitles` | Collect word timings from each narration line onto the film timeline as `.srt` (can split lines by character count). Clips without word timings are reported |
| `plan_parts` / `mark_part` | Internal production parts of a long film (over 5 minutes can be split; each part 2–5 minutes; total at most 30 minutes) and update a part's progress (`making` / `rendered`). Used only for the agent to order work and record progress; not a user confirmation item, and full-film render does not require approving each part |
| `read_video` | Look at frames of this film's reference video at given times. Reference images enter the conversation with the user message; reference video keeps only the path, and this tool is called when frames need to be seen. At most 6 times per turn |
| `render_stills` / `render_film` / `review_film` / `make_poster` | Stills, finished film (gates enforced here; `range` or `part` can render a short sample without the gate; full-film render requires storyboard and keyframes confirmed, and films over 30 seconds also require the sample confirmed; per-shot re-render, returning reused and re-rendered segment counts; loudness normalized on delivery), health check and contact sheet (by default an independent review also looks), poster |

Tools run in order. Failure returns a readable `error` or `issues` for the model to fix. There is no task graph, no state machine, and no approve or undo tools.

## Shot page contract

```html
<script>
window.film = {
  duration: 4,
  ready: Promise.all([/* image decode, etc. */]),
  frame(t) { /* draw the complete picture at t seconds; redraw every time, do not accumulate state */ },
};
</script>
```

- A frame is a function of t: random numbers are seeded from t; do not advance with timers.
- Pages are self-contained: scripts and styles are inlined, only relative paths inside the film are used, and the network is not accessed. Project filenames are all lowercase (pages, edit, timeline.js, assets). The finished film and exported subtitles at the film root are exempt — their names follow the film title, and Chinese and mixed case are allowed.
- Give a stable `id` to any element you want the user to be able to edit by hand.

## Requirements and configuration

- Node ≥ 22.18 (required by the OpenFilm renderer; published packages enforce this). Source development uses an LTS of 22.18+ (24 recommended); the repo-root `.nvmrc` is 24
- ffmpeg / ffprobe ≥ 7 (on PATH, or `MOTIONSHOT_FFMPEG=<absolute path>`)
- Rendering needs Chromium: OpenFilm downloads it on first run, which needs network
- With a GPU the renderer automatically uses Vulkan / Metal / Direct3D. If the Browser line of `openfilm doctor` shows SwiftShader / llvmpipe, the GPU is not being used (common in containers: no `/dev/dri`, or Vulkan drivers missing). Render will be much slower; fix the driver or pass the GPU device into the container
- Source development also needs pnpm ≥ 10

There are two ways to configure; they change the same thing:

- **「设置」 (Settings) at the bottom left of the workbench**: save takes effect immediately, no restart. Keys are not echoed; leaving a field empty means leave it unchanged; 「清除」 (Clear) next to it is what clears it.
  Written to `.env` in the start directory (current directory by default; `--env` can point elsewhere). Changes are blocked during a turn. Values already present in the environment at startup
  cannot be overridden by `.env`; the UI points that out.
- **Edit `.env` by hand**: the template is `.env.example`; restart after changing it. `npx motionshot doctor` shows whether configuration is complete.

The LLM is required. Stock search, image generation, narration TTS, and speech check-back are optional;
if unset, the matching tool reports itself unavailable and does not block delivery. Narration defaults to keyless edge-tts (network only),
or you can configure an OpenAI-compatible API, MiniMax, Xiaomi MiMo, ElevenLabs, or Volcengine Doubao 3.0. Each film picks provider and voice separately in 「概览」 (Overview), after a preview. When the agent sets narration it also recommends one by topic. Model and keys are in `.env.example`.
The same protocol can hang multiple endpoints (for example MiniMax China and international sites): add a block in `.env` as `MOTIONSHOT_TTS_PROVIDER_<ID>_{TYPE,KEY,BASE_URL,MODEL,VOICE,LABEL}`,
then set `MOTIONSHOT_TTS_PROVIDER` to the lowercase endpoint name. Each has its own URL and model; the generic `MOTIONSHOT_TTS_*` keys apply only to the default endpoint.
The old form (generic keys + dedicated keys such as `MOTIONSHOT_MINIMAX_KEY`) still works; the endpoint id is the protocol name.
Model requests are streamed. Long output keeps returning packets while generating, so an idle timeout on an intermediate hop cannot cut the request just because response headers wait for the whole generation.
Timeouts are split three ways instead of one ruler: a total cap as fallback (30 minutes by default), a first-byte timeout (no bytes while the model is queued or thinking is normal; 10 minutes by default),
and an idle timeout (once output has started, a long gap with no new bytes counts as stuck; 120 seconds by default). Each received chunk resets the idle timer — a slow but healthy generation is never cut off.
Adjust with `MOTIONSHOT_LLM_TIMEOUT_MS` / `MOTIONSHOT_LLM_FIRST_BYTE_TIMEOUT_MS` / `MOTIONSHOT_LLM_IDLE_TIMEOUT_MS`.
If the stream is interrupted, content already written is not lost with the connection: if it is long enough, generation continues from it (at most `MOTIONSHOT_LLM_MAX_CONTINUATIONS` times, 3 by default);
only if continuation cannot pick up is the whole step resent. Failures retry 2 times (`MOTIONSHOT_LLM_RETRIES`; 429 / 408 / 5xx and network errors back off exponentially; config errors such as 401 / 403 / 400 and timeouts are not retried).
Stream progress for each step (time to first byte, bytes received, longest gap, continuation count) is written to the execution timeline, so the next slow run shows whether it was stuck or just slow.
Reasoning-model effort is set with `MOTIONSHOT_LLM_REASONING_EFFORT` (`low` / `medium` / `high` / `xhigh` / `max`); leave empty to omit it.
MiniMax-M4 runs at the highest `max` when omitted; dropping everyday work to `low` / `medium` saves a lot of output tokens.
Multiple providers can hang at once without code changes: add an endpoint block in `.env` as `MOTIONSHOT_LLM_PROVIDER_<ID>_BASE_URL` / `_KEY` / `_MODELS`
(`<ID>` uses only uppercase letters and digits; `_MODELS` is comma-separated). After that the model menu above the input only picks a model;
routing chooses the endpoint by model name (one switch records `MOTIONSHOT_LLM_PROVIDER`). The menu marks which provider each model uses.
A DeepSeek endpoint is built in: fill `MOTIONSHOT_LLM_PROVIDER_DEEPSEEK_KEY` to use it; URL defaults to `https://api.deepseek.com/v1`, models default to `deepseek-chat` / `deepseek-reasoner`.
Setting `MOTIONSHOT_LLM_PROVIDER` to `deepseek` also accepts the generic `MOTIONSHOT_LLM_KEY` / `_BASE_URL` / `_MODEL`; URL and models can still be overridden with `_BASE_URL` / `_MODELS`.
A gateway that speaks the Anthropic protocol can turn on `MOTIONSHOT_LLM_PROMPT_CACHE=anthropic`: it adds a `cache_control` breakpoint on the system message so the system prompt and tool definitions, which are the same every step, can be reused.
The field is omitted by default (most OpenAI-compatible APIs already cache the prefix; sending the extra field can be rejected with 400).
edge, MiniMax, ElevenLabs, and Doubao return word timings natively; OpenAI-compatible APIs and MiMo do not, and need speech check-back as fallback.

Music and sound effects are assembled the same way, from a source registry: local sample packs or code synthesis by default, no key required. Connected sources:
**generative** (billed per call, used only when named) — ElevenLabs Music, ElevenLabs sound effects, Stable Audio, MiniMax music (instrumental only, at most 5 minutes per call), Suno (third-party route),
fal (Stable Audio 3, model replaceable), Replicate (MusicGen);
**search** (find existing assets; license and author written into `credits` automatically) — Freesound (sound effects and music), Jamendo (music).
You can also point `MOTIONSHOT_MUSIC_URL` at your own music service. Suno has no official public API; the default route is Kunavo ($0.09 per call, failed calls not billed).
A third-party route has no first-party SLA or copyright backstop; confirm the channel terms before commercial use. Switching channels only changes `MOTIONSHOT_SUNO_BASE_URL`.
Adding a source only requires implementing one `AudioSource` and adding it to `createRemoteAudioSources()` or `audioSources()`;
tools, the settings page, and the availability summary will see it automatically.

Local sample packs live at `MOTIONSHOT_SAMPLE_PACK` (`~/.motionshot/samples` by default): one directory per instrument (`pad` / `bass` / `pluck` / `lead` / `bell` / `kick` / `hat` / `clap`), containing 16-bit PCM WAV files named by MIDI pitch (for example `60.wav`). `pack.json` at the pack root writes `name`, `license`, and `url`. Missing parts in the pack are skipped; the same score still plays on the instruments that are present. After placing a pack, the 「配乐 / 音效」 (Music / SFX) line of `motionshot doctor` should show `开 · sampler / synth`.

## References: knowledge and examples

`list_references` / `read_reference` is the model's only entry for "how this kind of film is made" and "what it looks like when made". The four sources are isomorphic; the model does not need to know where a reference came from:

| Source | What it has | How to read |
| --- | --- | --- |
| `builtin` | 5 method guides + 8 style guides | `read_reference(ref="guide:technique")` returns the full text |
| `film` | `.state/guides/*.md` that ship with the film | same, `guide:film-<name>` |
| `case` | our own example projects in `cases/` | `example:case-<id>`: list files first, then read one; if a treatment exists there is also `guide:case-<id>` |
| `pack:lemo` | a user-installed external style pack (`~/lemo-opuscar` by default, or `LEMO_LIB`) | `guide:lemo-style-<slug>`, `guide:lemo-demo-<slug>`, `example:lemo-<slug>` |

There are only three rules:

- **Retrieval injection**: only built-in methods and styles stay resident. External styles, example write-ups, and example source are large in number; find them with `list_references(query="topic, use, or style name")` (tags come from category, aliases, and uses in `style.json`).
- **Treatment before examples**: external example source requires this film to already have `treatment.md` — examples are for comparing approaches, not a starting point to copy.
- **Read-only, learn technique only**: when reading an external example, the tool appends a contract-difference note (its pages use `window.render(t) / READY / DUR`; this project always uses `window.film = { duration, ready, frame(t) }`). Every read is written to the decision log.

The external style pack is not distributed with this product — its documentation license is CC BY-NC-4.0, so users install it themselves on their own machine.

## Publish

Seven `@motionshot/*` packages plus the `motionshot` command package, eight in total, published to npm:

```bash
pnpm -r pack       # pack tarballs locally first and see what each package would include (source, no tests)
pnpm -r publish    # publish all eight; workspace:* is replaced with real versions; npm login first
```

Packages ship TypeScript source, executed at runtime by `tsx`. There is no build step; what is published is the same code that was tested in the repo.
Versions live in each package's `package.json`; bump them before publishing a new version.

## Known limitations

- **Sound is mixed to one track first**: you cannot adjust a single spot independently on the edit.
- **A variant copies the whole source film**: edit, pages, and assets all come over. Shared assets added later at the workspace layer are not backfilled into old films automatically (upload again to backfill).
- **Live preview is approximate**: it drives each page's `frame(t)` from the edit and does not include transition detail. The finished film is authoritative.
- **Picture quality depends on the model**: a weak model cannot produce a good picture; there is no fallback.
- **Time**: a film takes minutes to tens of minutes (depending on the model and local render speed).

## Roadmap

Requirements, priorities, and scheduling by milestone are in [docs/ROADMAP.md](./docs/ROADMAP.md).

## Contributing

Development environment, common commands, and commit conventions are in [CONTRIBUTING.md](./CONTRIBUTING.md). Report security issues privately as described in [SECURITY.md](./.github/SECURITY.md).

## License

[Apache-2.0](./LICENSE). Copyright notice and third-party component list are in [NOTICE.md](./NOTICE.md).

A few external licenses to note:

- The renderer [OpenFilm](https://www.npmjs.com/package/openfilm) (MIT) is pinned at `0.5.5`; `patches/openfilm@0.5.5.patch` is a local patch on it.
- The agent may copy p5 (LGPL-2.1), GSAP (GSAP Standard License, not an OSI-approved open-source license), and three, lottie-web, KaTeX (MIT) into a film. Licenses are in [NOTICE.md](./NOTICE.md).
- Open-source fonts the agent uses (Google Fonts) are OFL-1.1.
- Examples include subsets of several open-source fonts: Droid Sans / Droid Sans Fallback (Apache-2.0), JetBrains Mono and Noto Sans SC (OFL-1.1). The list and full license texts are in [NOTICE.md](./NOTICE.md).
