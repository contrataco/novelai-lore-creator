# NovelAI Lore Creator

A NovelAI Script Plugin that automatically analyzes story content and generates lorebook entries. Uses a two-pass LLM architecture to identify lore-worthy elements and create structured entries with a preview/approve workflow.

## Features

- **Auto-scan** — Automatically detects lore-worthy elements (characters, locations, items, factions, concepts) as you write
- **Two-pass analysis** — First identifies elements, then generates detailed entries for each (optimized for GLM-4-6 token limits)
- **Smart deduplication** — Checks existing lorebook entries, pending queue, and rejected names to avoid duplicates
- **Preview workflow** — Review each entry with Accept/Reject/Edit controls before committing to the lorebook
- **Inline editing** — Edit entry text before accepting to refine LLM-generated content
- **Batch accept** — Accept all pending entries at once with rate-limited lorebook writes
- **Category filtering** — Enable/disable which element categories to scan for
- **Detail level control** — Brief (1-2 sentences), Standard (2-4), or Detailed (4-6)
- **Identity merging** — Detects when a new element is the same entity as an existing entry (e.g., a real name revealed for a described character) and proposes merging them
- **Relationship grouping** — Cross-references related entries via "Related:" text lines and shared activation keys
- **Auto-detect updates** — Scans existing lorebook entries for new story information and proposes updates
- **Rejected names tracking** — Remembers rejected names to avoid re-suggesting them
- **Auto-categorization** — All created entries filed under a "Lore Creator" lorebook category
- **Enrich Entry** — Update existing lorebook entries via natural language prompts with side-by-side preview

## Installation

1. Open NovelAI and navigate to a story
2. Open the Script Editor (Settings > Script Editor)
3. Copy the contents of `lore-creator.ts` into a new script
4. Save and enable the script
5. Grant the required permissions when prompted:
   - **Story Edit** — for reading story content
   - **Lorebook Edit** — for creating lorebook entries and categories

## Usage

### Automatic Scanning

With auto-scan enabled (default), the plugin tracks new content added to your story. Once you've written enough new content (default: 500 characters), it automatically scans for lore elements.

### Manual Scanning

Click **Scan Now** in the panel to perform a full-story scan. This analyzes the entire story text and identifies all lore-worthy elements.

### Reviewing Entries

Each detected element appears as a pending entry with:
- A color-coded category badge (Character, Location, Item, Faction, Concept)
- The entry's display name and trigger keys
- A preview of the generated text

For each entry you can:
- **Accept** — Write the entry to your lorebook
- **Edit** — Modify the text before accepting
- **Reject** — Dismiss the entry and remember the name to avoid re-suggesting

### Reviewing Identity Merges

When a scan detects that a new element is actually the same entity as an existing lorebook entry (e.g., "the wiry man" is later revealed to be "David Herbert"), merge proposals appear in the **Pending Merges** section (amber-themed). Each shows:
- The existing entry name and the new name
- Current entry data (name, keys, text)
- Proposed merged data (new display name, combined keys with old name as a key, updated text)

For each merge you can:
- **Apply** — Update the existing lorebook entry with merged data
- **Edit** — Modify the proposed display name, keys, and text before applying
- **Reject** — Discard the merge (the pair is remembered so it won't be re-proposed)

Use **Apply All** to batch-apply all pending merges, or **Clear** to discard them all. Rejected merge pairs can be cleared in Settings to re-enable detection.

### Reviewing Entry Updates

When a scan detects that existing lorebook entries have new information in the story, proposed updates appear in the **Pending Updates** section (blue-themed to distinguish from new entries). Each shows:
- The entry name and category
- Current entry text (dimmed)
- Proposed updated text

For each update you can:
- **Apply** — Write the updated text to the lorebook entry
- **Edit** — Modify the proposed text before applying
- **Dismiss** — Discard the update and remember the name to avoid re-proposing

Use **Apply All** to batch-apply all pending updates, or **Clear** to discard them all. Dismissed names can be cleared in Settings to re-enable update detection for those entries.

### Enriching Existing Entries

Expand the **Enrich Entry** section in the panel to update existing lorebook entries using natural language:

1. Type a description of what to change (e.g., "Add that Alice has pink hair")
2. Click **Enrich** — the plugin identifies the matching entry and generates updated text
3. Review the side-by-side comparison (current vs. proposed)
4. Edit the proposed text if needed
5. **Accept** to apply the update or **Reject** to discard

### Batch Operations

- **Accept All** — Accept all pending entries at once
- **Clear** — Remove all pending entries without accepting or rejecting

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| Auto-scan | On | Automatically scan for new lore after AI generations |
| Detect entry updates | On | Check existing entries for new story information during scans |
| Min chars | 500 | Minimum new characters before triggering auto-scan |
| Creativity | 0.4 | LLM temperature (0.2 = precise, 0.8 = creative) |
| Detail Level | Standard | Entry length: Brief, Standard, or Detailed |
| Categories | All on | Toggle which element types to scan for |

## How It Works

### Two-Pass Architecture

GLM-4-6 has limited context (~4000 chars) and a safe output budget (~150-400 tokens). A single pass asking for multiple full entries would exceed the token budget. Instead:

1. **Pass 1 — Identify**: Scan story text, return just element names + categories (~150 output tokens)
2. **Pass 2 — Generate**: For each identified element, generate one full lorebook entry (~200 output tokens per call)

This approach caps at 5 elements per scan with 1-second delays between generation calls.

### Enrich Entry Architecture

The Enrich Entry feature also uses a two-pass approach:

1. **Pass 1 — Identify** (100 max tokens, temp 0.2): Matches the user's prompt to existing entries. Pre-filters by matching prompt words against entry names/keys to stay within context budget.
2. **Pass 2 — Generate** (350 max tokens, temp 0.3): Takes the matched entry's current text and the user's instruction, generates the complete updated text.

Lorebook updates use a three-strategy fallback: `updateEntry` API → direct mutation + save → delete + recreate.

### Identity Merging

During identification (Pass 1), the LLM receives names of existing lorebook entries and can flag new elements as aliases of existing entries via a `mergesWith` field. When detected:

1. The existing entry is looked up in the lorebook
2. `detectEntryUpdate` generates merged text incorporating new story information
3. Keys are combined (existing keys + old displayName as a new key, capped at 6)
4. A merge proposal is created for review before any lorebook changes are made

Rejected merges are stored as pairs (e.g., "david herbert->wiry man") so the same merge won't be re-proposed.

### Relationship Grouping

During entry generation (Pass 2), the LLM receives names of other tracked entries and can:
- Add a "Related:" line at the end of entry text linking to related entries
- Include related entry names as extra activation keys (capped at 6 total keys)

This enables cross-referencing between characters, factions, locations, and other related elements.

### Auto-Detect Updates

After processing merges, the scan checks remaining budget of existing lorebook entries for new information:

1. **Partition** — Identified elements are split into "new" (not in lorebook), "existing" (match a lorebook entry), and "merge" (alias of existing entry)
2. **Merge** — Process identity merges first (shares budget with update detection)
3. **Detect** (250 max tokens per call) — For remaining existing elements, asks if the story reveals new info not in the current entry
4. If new info is found, creates a pending update with the proposed text for review

The merge + update phases share a budget of 3 LLM calls. Worst-case scan: 1 (identify) + 5 (new entries) + 3 (merge/update checks) = 9 LLM calls, ~9s with delays.

### Deduplication & Partitioning

Before generating entries, the plugin partitions identified elements by checking:
1. Existing lorebook entries (by display name and keys) — routed to update detection
2. Elements with `mergesWith` pointing to valid existing entries — routed to merge processing
3. Pending entries, pending updates, and pending merges already in the queue — excluded
4. Previously rejected names, dismissed update names, and rejected merge pairs — excluded

All matching is case-insensitive.

## Troubleshooting

### "Required permissions not granted"
Make sure to grant both `storyEdit` and `lorebookEdit` permissions when prompted.

### "Not enough story content to analyze"
The plugin needs at least 100 characters of story text to perform analysis.

### "No new lore elements found"
Either the story doesn't contain identifiable lore elements, or all detected elements already exist in your lorebook/pending queue/rejected list. Try clearing the rejected names list in Settings.

### "Token budget exceeded"
This typically resolves on the next attempt. The plugin uses conservative token limits to avoid this, but very long story segments can occasionally trigger it.

### Entries seem inaccurate
Try lowering the Creativity setting for more precise entries, or use the Edit feature to correct entries before accepting.

## Category Colors

| Category | Color |
|----------|-------|
| Character | Blue (#4d96ff) |
| Location | Green (#6bcb77) |
| Item | Yellow (#ffd93d) |
| Faction | Red (#ff6b6b) |
| Concept | Purple (#a855f7) |
