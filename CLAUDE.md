# NovelAI Lore Creator

## Overview

Single-file TypeScript plugin (`lore-creator.ts`) for NovelAI's Script API. Automatically analyzes story content and generates lorebook entries using a two-pass LLM architecture with GLM-4-6.

## Architecture

Single-file structure following the same pattern as sibling plugins (`novelai-auto-memory-manager`, `novelai-story-suggestions`, `novelai-scene-visualizer`):

```
1. JSDoc Header
2. CONFIGURATION & TYPES
3. STORAGE UTILITIES
4. LOREBOOK UTILITIES
5. JSON RECOVERY UTILITIES
6. LORE EXTRACTION ENGINE (two-pass: identify -> generate, plus detectEntryUpdate)
7. DEDUPLICATION (deduplicateElements + partitionElements)
8. ENRICH ENTRY ENGINE (two-pass: identify target -> generate update)
9. ENTRY MANAGEMENT (accept/reject/edit/batch for entries + updates)
10. MAIN PROCESSING (scanForLore with three phases: identify -> generate -> check updates)
11. UI PANEL
12. HOOK REGISTRATION
13. INITIALIZATION
```

## Key Design Decisions

- **Two-pass LLM**: GLM-4-6 has ~4000 char context. Pass 1 identifies element names+categories (~300 max tokens), Pass 2 generates one full entry per call (~200 max tokens). Max 5 elements per scan.
- **Input text cap**: 6000 chars to leave room for output tokens.
- **Inter-call delay**: 1 second between LLM calls to avoid rate limiting.
- **Deduplication / Partitioning**: `partitionElements()` splits identified elements into "new" (not in lorebook) and "existing" (match a lorebook entry). Elements matching pending entries, pending updates, rejected names, or dismissed update names are excluded from both lists.
- **Auto-detect updates**: After generating new entries, scans up to 3 existing entries per scan for new information in the story text. Single-pass LLM call (250 max tokens) per entry asks if story reveals new info. Proposed updates appear in "Pending Updates" UI with Apply/Edit/Dismiss controls. Toggled via `autoDetectUpdates` setting.
- **Storage key**: `loreCreatorData` via `api.v1.storyStorage`.
- **Permissions**: Requires both `storyEdit` and `lorebookEdit`.
- **Enrich Entry**: Two-pass LLM to update existing entries. Pass 1 (100 max tokens, temp 0.2) identifies which entry to update from a pre-filtered list. Pass 2 (350 max tokens, temp 0.3) generates updated text. Uses three-strategy fallback for lorebook writes: `updateEntry` API → direct mutation → delete+recreate.

## NovelAI Script API

The `api` global is provided by NovelAI's runtime. Key APIs used:
- `api.v1.storyStorage.get/set` — Persistent per-story storage
- `api.v1.document.scan/sectionIds` — Read story content
- `api.v1.generate` — LLM inference (GLM-4-6)
- `api.v1.lorebook.entries/createEntry/createCategory` — Lorebook CRUD
- `api.v1.permissions.request` — Request edit permissions
- `api.v1.hooks.register` — Register lifecycle hooks (onGenerationEnd)
- `api.v1.ui.*` — Script panel UI (register, update, parts)
- `api.v1.timers.setTimeout` — Timer for delays (required instead of native setTimeout)

## Reference Plugins

- `/Users/ryanrobson/git/novelai-auto-memory-manager/auto-memory-manager.ts` — Storage, hooks, UI, JSON recovery, processing locks, chunk processing
- `/Users/ryanrobson/git/novelai-story-suggestions/story-suggestions.ts` — UI patterns (loading/error states, button groups, settings, collapsible sections)
- `/Users/ryanrobson/git/novelai-scene-visualizer/script/scene-visualizer.ts` — Lorebook read API (`api.v1.lorebook.entries()`)
