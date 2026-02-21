/**
 * NovelAI Lore Creator
 *
 * Automatically analyzes story content and generates lorebook entries.
 * Uses a two-pass LLM architecture: first identifies lore-worthy elements,
 * then generates detailed entries for each. Provides a preview/approve
 * workflow before committing entries to the lorebook.
 *
 * @version 1.0.0
 * @author ryanrobson
 */

// ============================================================================
// CONFIGURATION & TYPES
// ============================================================================

type LoreCategory = 'character' | 'location' | 'item' | 'faction' | 'concept';

interface PendingLoreEntry {
  id: string;
  category: LoreCategory;
  displayName: string;
  keys: string[];
  text: string;
  confidence: number; // 1-5
  createdAt: number;
}

interface ExistingLoreEntry {
  displayName: string;
  keys: string[];
  text: string;
}

interface PendingLoreUpdate {
  id: string;
  displayName: string;
  keys: string[];
  category: LoreCategory;
  originalText: string;
  updatedText: string;
  createdAt: number;
}

interface PendingLoreMerge {
  id: string;
  newName: string;
  newCategory: LoreCategory;
  existingDisplayName: string;
  existingKeys: string[];
  existingText: string;
  proposedDisplayName: string;
  proposedKeys: string[];
  proposedText: string;
  createdAt: number;
}

interface EnrichResult {
  entryDisplayName: string;
  entryKeys: string[];
  originalText: string;
  updatedText: string;
  rawEntry: any;
}

interface ScriptSettings {
  autoScan: boolean;
  autoDetectUpdates: boolean;
  minNewCharsForScan: number; // default 500
  temperature: number;        // default 0.4
  detailLevel: 'brief' | 'standard' | 'detailed';
  enabledCategories: Record<LoreCategory, boolean>;
}

interface ScriptStorage {
  settings: ScriptSettings;
  pendingEntries: PendingLoreEntry[];
  pendingUpdates: PendingLoreUpdate[];
  pendingMerges: PendingLoreMerge[];
  acceptedEntryIds: string[];
  rejectedNames: string[];
  dismissedUpdateNames: string[];
  rejectedMergeNames: string[];
  lastProcessedSectionId: number | null;
  charsSinceLastScan: number;
  loreCategoryId: string | null;
}

const CATEGORY_COLORS: Record<LoreCategory, string> = {
  character: '#4d96ff',
  location: '#6bcb77',
  item: '#ffd93d',
  faction: '#ff6b6b',
  concept: '#a855f7',
};

const CATEGORY_LABELS: Record<LoreCategory, string> = {
  character: 'CHARACTER',
  location: 'LOCATION',
  item: 'ITEM',
  faction: 'FACTION',
  concept: 'CONCEPT',
};

const ALL_CATEGORIES: LoreCategory[] = ['character', 'location', 'item', 'faction', 'concept'];

const DEFAULT_SETTINGS: ScriptSettings = {
  autoScan: true,
  autoDetectUpdates: true,
  minNewCharsForScan: 500,
  temperature: 0.4,
  detailLevel: 'standard',
  enabledCategories: {
    character: true,
    location: true,
    item: true,
    faction: true,
    concept: true,
  },
};

const DEFAULT_STORAGE: ScriptStorage = {
  settings: DEFAULT_SETTINGS,
  pendingEntries: [],
  pendingUpdates: [],
  pendingMerges: [],
  acceptedEntryIds: [],
  rejectedNames: [],
  dismissedUpdateNames: [],
  rejectedMergeNames: [],
  lastProcessedSectionId: null,
  charsSinceLastScan: 0,
  loreCategoryId: null,
};

// Processing state
let isScanning = false;
let editingEntryId: string | null = null;
let editingText: string = '';
let lastScanError: string = '';

// Enrich entry state
let isEnriching = false;
let enrichPrompt = '';
let enrichResult: EnrichResult | null = null;
let enrichError = '';
let enrichEditedText = '';

// Update detection state
let editingUpdateId: string | null = null;
let editingUpdateText: string = '';
let scanPhase: '' | 'identifying' | 'generating' | 'processing-merges' | 'checking-updates' = '';

// Merge editing state
let editingMergeId: string | null = null;
let editingMergeDisplayName: string = '';
let editingMergeKeys: string = '';
let editingMergeText: string = '';

// Maximum characters to send to the LLM per call
const MAX_INPUT_TEXT = 6000;
// Maximum elements to identify per scan
const MAX_ELEMENTS_PER_SCAN = 5;
// Delay between LLM calls (ms)
const INTER_CALL_DELAY = 1000;
// Maximum existing entries to check for updates per scan
const MAX_UPDATES_PER_SCAN = 3;

const LOG_PREFIX = '[LoreCreator]';

// ============================================================================
// STORAGE UTILITIES
// ============================================================================

async function getStorage(): Promise<ScriptStorage> {
  try {
    const stored = await api.v1.storyStorage.get('loreCreatorData');
    if (stored) {
      const parsed = JSON.parse(stored);
      // Deep merge enabledCategories to handle new categories added later
      if (parsed.settings && parsed.settings.enabledCategories) {
        parsed.settings.enabledCategories = {
          ...DEFAULT_SETTINGS.enabledCategories,
          ...parsed.settings.enabledCategories,
        };
      }
      return { ...DEFAULT_STORAGE, ...parsed };
    }
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error loading storage:`, e);
  }
  return { ...DEFAULT_STORAGE };
}

async function saveStorage(data: ScriptStorage): Promise<void> {
  try {
    await api.v1.storyStorage.set('loreCreatorData', JSON.stringify(data));
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error saving storage:`, e);
  }
}

async function getSettings(): Promise<ScriptSettings> {
  const storage = await getStorage();
  return storage.settings;
}

async function updateSettings(updates: Partial<ScriptSettings>): Promise<void> {
  const storage = await getStorage();
  storage.settings = { ...storage.settings, ...updates };
  await saveStorage(storage);
}

// ============================================================================
// LOREBOOK UTILITIES
// ============================================================================

/**
 * Reads all existing lorebook entries for deduplication.
 */
async function getExistingLoreEntries(): Promise<ExistingLoreEntry[]> {
  try {
    const entries = await api.v1.lorebook.entries();
    return entries.map((entry: any) => ({
      displayName: entry.displayName || '',
      keys: entry.keys || [],
      text: entry.text || '',
    }));
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error reading lorebook:`, e);
    return [];
  }
}

/**
 * Returns raw lorebook entry objects (with id, category, etc.) for enrich matching.
 */
async function getRawLoreEntries(): Promise<any[]> {
  try {
    return await api.v1.lorebook.entries();
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error reading raw lorebook entries:`, e);
    return [];
  }
}

/**
 * Ensures the "Lore Creator" category exists in the lorebook, creating it if needed.
 * Returns the category ID.
 */
async function ensureLoreCategory(storage: ScriptStorage): Promise<string | null> {
  if (storage.loreCategoryId) {
    return storage.loreCategoryId;
  }

  try {
    const category = await (api.v1.lorebook as any).createCategory({
      name: 'Lore Creator',
      enabled: true,
    });
    const categoryId = (category && category.id) ? category.id : category;
    storage.loreCategoryId = categoryId;
    await saveStorage(storage);
    api.v1.log(`${LOG_PREFIX} Created lorebook category: ${categoryId}`);
    return categoryId;
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error creating lorebook category:`, e);
    return null;
  }
}

/**
 * Writes a pending entry to the lorebook.
 */
async function writeLoreEntry(entry: PendingLoreEntry, categoryId: string | null): Promise<string | null> {
  try {
    const lorebookEntry: any = {
      displayName: entry.displayName,
      text: entry.text,
      keys: entry.keys,
      enabled: true,
    };

    if (categoryId) {
      lorebookEntry.category = categoryId;
    }

    const result = await (api.v1.lorebook as any).createEntry(lorebookEntry);
    const entryId = (result && result.id) ? result.id : result;
    api.v1.log(`${LOG_PREFIX} Created lorebook entry: ${entry.displayName} (${entryId})`);
    return entryId;
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error creating lorebook entry for ${entry.displayName}:`, e);
    return null;
  }
}

/**
 * Updates an existing lorebook entry's text using a three-strategy fallback.
 * 1. Try updateEntry API
 * 2. Try direct mutation + save
 * 3. Fall back to delete + recreate
 */
async function updateLorebookEntry(rawEntry: any, newText: string): Promise<boolean> {
  const entryId = rawEntry.id;

  // Strategy 1: Try updateEntry API
  try {
    await (api.v1.lorebook as any).updateEntry(entryId, { text: newText });
    api.v1.log(`${LOG_PREFIX} Updated entry via updateEntry API: ${rawEntry.displayName}`);
    return true;
  } catch (_) {
    api.v1.log(`${LOG_PREFIX} updateEntry API not available, trying direct mutation`);
  }

  // Strategy 2: Try direct mutation + save
  try {
    rawEntry.text = newText;
    if (typeof rawEntry.save === 'function') {
      await rawEntry.save();
      api.v1.log(`${LOG_PREFIX} Updated entry via direct mutation: ${rawEntry.displayName}`);
      return true;
    }
  } catch (_) {
    api.v1.log(`${LOG_PREFIX} Direct mutation failed, falling back to delete + recreate`);
  }

  // Strategy 3: Delete + recreate
  try {
    await (api.v1.lorebook as any).deleteEntry(entryId);

    const recreated: any = {
      displayName: rawEntry.displayName,
      text: newText,
      keys: rawEntry.keys || [],
      enabled: rawEntry.enabled !== false,
    };
    if (rawEntry.category) {
      recreated.category = rawEntry.category;
    }

    await (api.v1.lorebook as any).createEntry(recreated);
    api.v1.log(`${LOG_PREFIX} Updated entry via delete+recreate: ${rawEntry.displayName}`);
    return true;
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} All update strategies failed for ${rawEntry.displayName}:`, e);
    return false;
  }
}

/**
 * Updates an existing lorebook entry's displayName, keys, AND text using a three-strategy fallback.
 * Used for identity merges where all fields need updating.
 */
async function updateLorebookEntryFull(
  rawEntry: any,
  newDisplayName: string,
  newKeys: string[],
  newText: string
): Promise<boolean> {
  const entryId = rawEntry.id;

  // Strategy 1: Try updateEntry API
  try {
    await (api.v1.lorebook as any).updateEntry(entryId, {
      displayName: newDisplayName,
      keys: newKeys,
      text: newText,
    });
    api.v1.log(`${LOG_PREFIX} Updated entry (full) via updateEntry API: ${newDisplayName}`);
    return true;
  } catch (_) {
    api.v1.log(`${LOG_PREFIX} updateEntry API not available for full update, trying direct mutation`);
  }

  // Strategy 2: Try direct mutation + save
  try {
    rawEntry.displayName = newDisplayName;
    rawEntry.keys = newKeys;
    rawEntry.text = newText;
    if (typeof rawEntry.save === 'function') {
      await rawEntry.save();
      api.v1.log(`${LOG_PREFIX} Updated entry (full) via direct mutation: ${newDisplayName}`);
      return true;
    }
  } catch (_) {
    api.v1.log(`${LOG_PREFIX} Direct mutation failed for full update, falling back to delete + recreate`);
  }

  // Strategy 3: Delete + recreate
  try {
    await (api.v1.lorebook as any).deleteEntry(entryId);

    const recreated: any = {
      displayName: newDisplayName,
      text: newText,
      keys: newKeys,
      enabled: rawEntry.enabled !== false,
    };
    if (rawEntry.category) {
      recreated.category = rawEntry.category;
    }

    await (api.v1.lorebook as any).createEntry(recreated);
    api.v1.log(`${LOG_PREFIX} Updated entry (full) via delete+recreate: ${newDisplayName}`);
    return true;
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} All full update strategies failed for ${newDisplayName}:`, e);
    return false;
  }
}

// ============================================================================
// JSON RECOVERY UTILITIES
// ============================================================================

/**
 * Attempts to recover valid JSON from a potentially truncated LLM response.
 * Uses bracket-counting to close unclosed structures.
 */
function recoverJSON(raw: string): any | null {
  // Try to find a JSON object in the response
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  let jsonStr = jsonMatch[0];

  // First try parsing as-is
  try {
    return JSON.parse(jsonStr);
  } catch (_) {
    // Continue with recovery
  }

  // Count brackets
  const openBraces = (jsonStr.match(/\{/g) || []).length;
  const closeBraces = (jsonStr.match(/\}/g) || []).length;
  const openBrackets = (jsonStr.match(/\[/g) || []).length;
  const closeBrackets = (jsonStr.match(/\]/g) || []).length;

  // Fix unclosed strings
  const quoteCount = (jsonStr.match(/"/g) || []).length;
  if (quoteCount % 2 !== 0) {
    jsonStr += '"';
  }

  // Close unclosed brackets
  for (let i = 0; i < openBrackets - closeBrackets; i++) {
    jsonStr += ']';
  }
  // Close unclosed braces
  for (let i = 0; i < openBraces - closeBraces; i++) {
    jsonStr += '}';
  }

  try {
    return JSON.parse(jsonStr);
  } catch (_) {
    return null;
  }
}

function generateId(): string {
  return `lore_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

// ============================================================================
// LORE EXTRACTION ENGINE
// ============================================================================

/**
 * Pass 1: Identify lore-worthy elements in the story text.
 * Returns a list of element names and categories.
 */
async function identifyLoreElements(
  text: string,
  settings: ScriptSettings,
  existingEntryNames: string[] = []
): Promise<Array<{ name: string; category: LoreCategory; mergesWith?: string }>> {
  // Build existing entries line for prompt (cap at 30 names)
  const existingLine = existingEntryNames.length > 0
    ? `\nEXISTING ENTRIES: ${existingEntryNames.slice(0, 30).join(', ')}\n`
    : '';

  // Cap input text, reducing budget by existing entries list size
  const textBudget = MAX_INPUT_TEXT - existingLine.length;
  let processText = text;
  if (text.length > textBudget) {
    processText = text.slice(-textBudget);
    api.v1.log(`${LOG_PREFIX} Text truncated to ${textBudget} chars for identification`);
  }

  // Build category list from enabled settings
  const enabledCats = ALL_CATEGORIES.filter(c => settings.enabledCategories[c]);
  if (enabledCats.length === 0) return [];

  const mergeInstruction = existingEntryNames.length > 0
    ? `\nIf an element is the same entity as an existing entry (e.g., a real name revealed for a described character), set "mergesWith" to that existing entry name. Otherwise set "mergesWith" to null.`
    : '';

  const mergeField = existingEntryNames.length > 0
    ? ',"mergesWith":"existing entry name or null"'
    : '';

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: 'You are an expert story analyst. Identify important lore-worthy elements from story text. Output ONLY valid JSON.'
    },
    {
      role: 'user',
      content: `Analyze this story text and identify the most important elements that should be tracked in a lorebook.

Categories to look for: ${enabledCats.join(', ')}
${existingLine}
STORY TEXT:
${processText}

List up to ${MAX_ELEMENTS_PER_SCAN} elements. For each, provide the name and category.${mergeInstruction}
Output ONLY this JSON format, no other text:
{"elements":[{"name":"Element Name","category":"character"${mergeField}}]}`
    }
  ];

  try {
    const response = await api.v1.generate(messages, {
      model: 'glm-4-6',
      max_tokens: 300,
      temperature: settings.temperature,
    });

    if (response.choices && response.choices.length > 0) {
      const content = response.choices[0].text || '';
      const parsed = recoverJSON(content);

      if (parsed && Array.isArray(parsed.elements)) {
        return parsed.elements
          .filter((el: any) =>
            typeof el.name === 'string' &&
            el.name.length > 0 &&
            enabledCats.includes(el.category)
          )
          .slice(0, MAX_ELEMENTS_PER_SCAN)
          .map((el: any) => ({
            name: el.name,
            category: el.category as LoreCategory,
            mergesWith: (typeof el.mergesWith === 'string' && el.mergesWith !== 'null' && el.mergesWith.length > 0)
              ? el.mergesWith
              : undefined,
          }));
      }
    }
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (errMsg.includes('token budget')) {
      api.v1.log(`${LOG_PREFIX} Token budget exceeded during identification`);
    } else {
      api.v1.error(`${LOG_PREFIX} Error identifying elements:`, e);
    }
  }

  return [];
}

/**
 * Pass 2: Generate a full lorebook entry for a single element.
 */
async function generateLoreEntryFromElement(
  name: string,
  category: LoreCategory,
  text: string,
  settings: ScriptSettings,
  existingEntryNames: string[] = []
): Promise<PendingLoreEntry | null> {
  // Use recent text focused on the element
  let contextText = text;
  if (text.length > MAX_INPUT_TEXT) {
    contextText = text.slice(-MAX_INPUT_TEXT);
  }

  // Detail level instructions
  let detailInstructions = '';
  switch (settings.detailLevel) {
    case 'brief':
      detailInstructions = 'Write 1-2 concise sentences.';
      break;
    case 'standard':
      detailInstructions = 'Write 2-4 informative sentences.';
      break;
    case 'detailed':
      detailInstructions = 'Write 4-6 comprehensive sentences.';
      break;
  }

  const otherEntriesLine = existingEntryNames.length > 0
    ? `\nOther tracked entries: ${existingEntryNames.slice(0, 20).join(', ')}\n`
    : '';

  const relationshipInstruction = existingEntryNames.length > 0
    ? ' If this element has clear relationships to other tracked entries, add a brief "Related:" line at the end of the text and include related entry names as extra keys.'
    : '';

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: 'You are a lorebook entry writer for interactive fiction. Create accurate, well-structured lorebook entries based only on information from the story. Output ONLY valid JSON.'
    },
    {
      role: 'user',
      content: `Create a lorebook entry for this ${category}: "${name}"
${otherEntriesLine}
Based on this story context:
${contextText}

${detailInstructions} Include only information established in the story. Provide 2-4 short keywords or aliases that would trigger this entry.${relationshipInstruction}

Output ONLY this JSON format, no other text:
{"displayName":"Full Name","keys":["key1","key2"],"text":"Entry text here.","confidence":3}`
    }
  ];

  try {
    const response = await api.v1.generate(messages, {
      model: 'glm-4-6',
      max_tokens: 200,
      temperature: settings.temperature,
    });

    if (response.choices && response.choices.length > 0) {
      const content = response.choices[0].text || '';
      const parsed = recoverJSON(content);

      if (parsed && typeof parsed.displayName === 'string') {
        const keys = Array.isArray(parsed.keys)
          ? parsed.keys.filter((k: any) => typeof k === 'string').slice(0, 6)
          : [name];
        return {
          id: generateId(),
          category,
          displayName: parsed.displayName || name,
          keys,
          text: typeof parsed.text === 'string' ? parsed.text : '',
          confidence: typeof parsed.confidence === 'number' ? Math.min(5, Math.max(1, parsed.confidence)) : 3,
          createdAt: Date.now(),
        };
      }
    }
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (errMsg.includes('token budget')) {
      api.v1.log(`${LOG_PREFIX} Token budget exceeded generating entry for: ${name}`);
    } else {
      api.v1.error(`${LOG_PREFIX} Error generating entry for ${name}:`, e);
    }
  }

  return null;
}

/**
 * Detect if story text contains new information about an existing lorebook entry.
 * Returns updated text string if update needed, or null if no update.
 */
async function detectEntryUpdate(
  displayName: string,
  currentText: string,
  storyText: string,
  settings: ScriptSettings
): Promise<string | null> {
  // Budget: ~600 chars prompt + ~500 chars entry + ~2900 chars story = ~4000
  const safeCurrentText = currentText || '';
  const maxStoryChars = 4000 - safeCurrentText.length - 600;
  const contextText = storyText.length > maxStoryChars
    ? storyText.slice(-maxStoryChars)
    : storyText;

  const truncatedEntry = safeCurrentText.length > 500
    ? safeCurrentText.slice(0, 500)
    : safeCurrentText;

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: 'You analyze story text to detect new information about existing lorebook entries. Output ONLY valid JSON.',
    },
    {
      role: 'user',
      content: `Does this story text reveal new information about "${displayName}" that is NOT already in the current entry?

Current entry:
${truncatedEntry}

Story text:
${contextText}

If the story reveals new details not in the entry, return updated entry text that incorporates the new info while keeping existing info.
If NO new information is found, return noUpdate.

Output ONLY one of these JSON formats:
{"updatedText":"Complete updated entry text here."}
{"noUpdate":true}`,
    },
  ];

  try {
    const response = await api.v1.generate(messages, {
      model: 'glm-4-6',
      max_tokens: 250,
      temperature: settings.temperature,
    });

    if (response.choices && response.choices.length > 0) {
      const content = response.choices[0].text || '';
      const parsed = recoverJSON(content);

      if (parsed) {
        if (parsed.noUpdate === true) return null;
        if (typeof parsed.updatedText === 'string' && parsed.updatedText.length > 0) {
          return parsed.updatedText;
        }
      }
    }
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    if (errMsg.includes('token budget')) {
      api.v1.log(`${LOG_PREFIX} Token budget exceeded checking update for: ${displayName}`);
    } else {
      api.v1.error(`${LOG_PREFIX} Error detecting update for ${displayName}:`, e);
    }
  }

  return null;
}

// ============================================================================
// DEDUPLICATION
// ============================================================================

/**
 * Filters out elements that already exist in the lorebook, pending queue, or rejected list.
 */
async function deduplicateElements(
  elements: Array<{ name: string; category: LoreCategory }>,
  storage: ScriptStorage
): Promise<Array<{ name: string; category: LoreCategory }>> {
  // Get existing lorebook entries
  const existingEntries = await getExistingLoreEntries();

  // Build a set of known names (lowercase for case-insensitive matching)
  const knownNames = new Set<string>();

  // From existing lorebook
  for (const entry of existingEntries) {
    if (entry.displayName) knownNames.add(entry.displayName.toLowerCase());
    for (const key of entry.keys) {
      knownNames.add(key.toLowerCase());
    }
  }

  // From pending entries
  for (const pending of storage.pendingEntries) {
    knownNames.add(pending.displayName.toLowerCase());
    for (const key of pending.keys) {
      knownNames.add(key.toLowerCase());
    }
  }

  // From rejected names
  for (const rejected of storage.rejectedNames) {
    knownNames.add(rejected.toLowerCase());
  }

  return elements.filter(el => !knownNames.has(el.name.toLowerCase()));
}

interface PartitionResult {
  newElements: Array<{ name: string; category: LoreCategory }>;
  existingElements: Array<{ name: string; category: LoreCategory; entry: ExistingLoreEntry }>;
  mergeElements: Array<{ name: string; category: LoreCategory; mergeTarget: string; entry: ExistingLoreEntry }>;
}

/**
 * Partitions identified elements into "new" (not in lorebook), "existing" (match a lorebook entry),
 * and "merge" (LLM detected as same entity as an existing entry).
 * Elements matching pending entries, pending updates, pending merges, rejected names,
 * or dismissed update names are excluded from all lists.
 */
async function partitionElements(
  elements: Array<{ name: string; category: LoreCategory; mergesWith?: string }>,
  storage: ScriptStorage
): Promise<PartitionResult> {
  const existingEntries = await getExistingLoreEntries();

  // Build sets of names to exclude entirely (pending, rejected, dismissed, pending updates, pending merges)
  const excludeNames = new Set<string>();

  for (const pending of storage.pendingEntries) {
    excludeNames.add(pending.displayName.toLowerCase());
    for (const key of pending.keys) {
      excludeNames.add(key.toLowerCase());
    }
  }

  for (const update of storage.pendingUpdates) {
    excludeNames.add(update.displayName.toLowerCase());
    for (const key of update.keys) {
      excludeNames.add(key.toLowerCase());
    }
  }

  // Build set of existing entries already targeted by pending merges
  const pendingMergeTargets = new Set<string>();
  for (const merge of storage.pendingMerges) {
    excludeNames.add(merge.newName.toLowerCase());
    pendingMergeTargets.add(merge.existingDisplayName.toLowerCase());
  }

  for (const rejected of storage.rejectedNames) {
    excludeNames.add(rejected.toLowerCase());
  }

  for (const dismissed of storage.dismissedUpdateNames) {
    excludeNames.add(dismissed.toLowerCase());
  }

  // Build set of rejected merge pairs for lookup
  const rejectedMergePairs = new Set<string>(
    storage.rejectedMergeNames.map(p => p.toLowerCase())
  );

  // Build a map of lorebook entry names/keys to their entry for matching
  const entryByName = new Map<string, ExistingLoreEntry>();
  for (const entry of existingEntries) {
    if (entry.displayName) {
      entryByName.set(entry.displayName.toLowerCase(), entry);
    }
    for (const key of entry.keys) {
      if (!entryByName.has(key.toLowerCase())) {
        entryByName.set(key.toLowerCase(), entry);
      }
    }
  }

  const newElements: Array<{ name: string; category: LoreCategory }> = [];
  const existingElements: Array<{ name: string; category: LoreCategory; entry: ExistingLoreEntry }> = [];
  const mergeElements: Array<{ name: string; category: LoreCategory; mergeTarget: string; entry: ExistingLoreEntry }> = [];

  for (const el of elements) {
    const nameLower = el.name.toLowerCase();

    // Skip if in any exclude list
    if (excludeNames.has(nameLower)) continue;

    // Check if mergesWith is set and points to a valid existing entry
    if (el.mergesWith) {
      const mergePairKey = `${nameLower}->${el.mergesWith.toLowerCase()}`;

      // If this merge pair was rejected, treat as new element instead
      if (rejectedMergePairs.has(mergePairKey)) {
        newElements.push({ name: el.name, category: el.category });
        continue;
      }

      // Look up the merge target in existing entries
      const mergeTarget = entryByName.get(el.mergesWith.toLowerCase());
      if (mergeTarget) {
        // Skip if this target already has a pending merge
        const targetName = (mergeTarget.displayName || el.mergesWith).toLowerCase();
        if (pendingMergeTargets.has(targetName)) {
          newElements.push({ name: el.name, category: el.category });
          continue;
        }
        mergeElements.push({
          name: el.name,
          category: el.category,
          mergeTarget: mergeTarget.displayName || el.mergesWith,
          entry: mergeTarget,
        });
        continue;
      }
    }

    // Check if it matches an existing lorebook entry (exact match)
    const matchedEntry = entryByName.get(nameLower);
    if (matchedEntry) {
      existingElements.push({ name: el.name, category: el.category, entry: matchedEntry });
    } else {
      newElements.push({ name: el.name, category: el.category });
    }
  }

  return { newElements, existingElements, mergeElements };
}

// ============================================================================
// ENRICH ENTRY ENGINE
// ============================================================================

/**
 * Pass 1: Identify which lorebook entry the user wants to update.
 * Pre-filters entries by matching prompt words against names/keys to stay within context budget.
 */
async function identifyTargetEntry(
  prompt: string,
  rawEntries: any[]
): Promise<{ entry: any; confidence: number } | null> {
  if (rawEntries.length === 0) return null;

  // Pre-filter: match prompt words against entry names/keys
  const promptWords = prompt.toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const scored = rawEntries.map(entry => {
    const name = (entry.displayName || '').toLowerCase();
    const keys = (entry.keys || []).map((k: string) => k.toLowerCase());
    let score = 0;
    for (const word of promptWords) {
      if (name.includes(word)) score += 2;
      for (const key of keys) {
        if (key.includes(word)) score += 1;
      }
    }
    return { entry, score };
  });

  // Sort by score descending, take top 20 to fit context budget
  scored.sort((a, b) => b.score - a.score);
  const candidates = scored.slice(0, 20);

  // Build compact list for LLM
  const entryList = candidates.map(({ entry }, i) => {
    const name = entry.displayName || '(unnamed)';
    const keys = (entry.keys || []).slice(0, 3).join(', ');
    return `${i}: ${name} [${keys}]`;
  }).join('\n');

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: 'You match user requests to lorebook entries. Output ONLY valid JSON.',
    },
    {
      role: 'user',
      content: `The user wants to update a lorebook entry. Which entry matches their request?

User request: "${prompt}"

Entries:
${entryList}

Output ONLY this JSON: {"index":0,"confidence":4}
- index: the entry number from the list above
- confidence: 1-5 how sure you are this is the right entry`,
    },
  ];

  try {
    const response = await api.v1.generate(messages, {
      model: 'glm-4-6',
      max_tokens: 100,
      temperature: 0.2,
    });

    if (response.choices && response.choices.length > 0) {
      const content = response.choices[0].text || '';
      const parsed = recoverJSON(content);

      if (parsed && typeof parsed.index === 'number') {
        const idx = parsed.index;
        const confidence = typeof parsed.confidence === 'number'
          ? Math.min(5, Math.max(1, parsed.confidence))
          : 3;

        if (idx >= 0 && idx < candidates.length) {
          return { entry: candidates[idx].entry, confidence };
        }
      }
    }
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error identifying target entry:`, e);
  }

  return null;
}

/**
 * Pass 2: Generate updated entry text based on the user's prompt.
 * Returns plain text (no JSON wrapping).
 */
async function generateEnrichedText(
  prompt: string,
  currentText: string,
  displayName: string
): Promise<string | null> {
  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    {
      role: 'system',
      content: 'You update lorebook entries for interactive fiction. Return ONLY the updated entry text, no JSON or extra formatting.',
    },
    {
      role: 'user',
      content: `Update this lorebook entry for "${displayName}" based on the user\'s instruction.

Current entry text:
${currentText}

User instruction: "${prompt}"

Write the complete updated entry text. Keep existing information and incorporate the requested changes. Return ONLY the updated text, nothing else.`,
    },
  ];

  try {
    const response = await api.v1.generate(messages, {
      model: 'glm-4-6',
      max_tokens: 350,
      temperature: 0.3,
    });

    if (response.choices && response.choices.length > 0) {
      const text = (response.choices[0].text || '').trim();
      if (text.length > 0) return text;
    }
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error generating enriched text:`, e);
  }

  return null;
}

/**
 * Orchestrator: runs both LLM passes and stores the result for preview.
 */
async function enrichEntry(prompt: string): Promise<void> {
  if (isEnriching) return;
  if (!prompt.trim()) {
    enrichError = 'Please enter a description of what to change.';
    if (panelUpdateFn) await panelUpdateFn();
    return;
  }

  isEnriching = true;
  enrichError = '';
  enrichResult = null;
  if (panelUpdateFn) await panelUpdateFn();

  try {
    // Get all raw lorebook entries
    const rawEntries = await getRawLoreEntries();
    if (rawEntries.length === 0) {
      enrichError = 'No lorebook entries found. Create some entries first.';
      return;
    }

    // Pass 1: Identify target entry
    const match = await identifyTargetEntry(prompt, rawEntries);
    if (!match || match.confidence < 2) {
      enrichError = match
        ? 'Low confidence match. Try being more specific about which entry to update.'
        : 'Could not identify which entry to update. Try mentioning the entry name.';
      return;
    }

    const targetEntry = match.entry;
    const currentText = targetEntry.text || '';
    const displayName = targetEntry.displayName || '(unnamed)';

    // Delay between LLM calls
    await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), INTER_CALL_DELAY));

    // Pass 2: Generate updated text
    const updatedText = await generateEnrichedText(prompt, currentText, displayName);
    if (!updatedText) {
      enrichError = 'Failed to generate updated text. Please try again.';
      return;
    }

    enrichResult = {
      entryDisplayName: displayName,
      entryKeys: targetEntry.keys || [],
      originalText: currentText,
      updatedText,
      rawEntry: targetEntry,
    };
    enrichEditedText = updatedText;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    enrichError = errMsg;
    api.v1.error(`${LOG_PREFIX} Error during enrichment:`, e);
  } finally {
    isEnriching = false;
    if (panelUpdateFn) await panelUpdateFn();
  }
}

/**
 * Accept the enrichment: write updated text to the lorebook entry.
 */
async function acceptEnrichment(): Promise<void> {
  if (!enrichResult) return;

  const textToWrite = enrichEditedText || enrichResult.updatedText;
  const success = await updateLorebookEntry(enrichResult.rawEntry, textToWrite);

  if (success) {
    api.v1.ui.toast(`Updated "${enrichResult.entryDisplayName}"`, { autoClose: 2000, type: 'success' });
  } else {
    api.v1.ui.toast(`Failed to update "${enrichResult.entryDisplayName}"`, { autoClose: 3000, type: 'error' });
  }

  enrichResult = null;
  enrichEditedText = '';
  enrichError = '';
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Reject the enrichment: discard the proposed changes.
 */
async function rejectEnrichment(): Promise<void> {
  enrichResult = null;
  enrichEditedText = '';
  enrichError = '';
  if (panelUpdateFn) await panelUpdateFn();
}

// ============================================================================
// ENTRY MANAGEMENT
// ============================================================================

/**
 * Accept a pending entry: write it to the lorebook and remove from pending.
 */
async function acceptEntry(entryId: string): Promise<void> {
  const storage = await getStorage();
  const entryIndex = storage.pendingEntries.findIndex(e => e.id === entryId);

  if (entryIndex === -1) {
    api.v1.ui.toast('Entry not found', { autoClose: 2000, type: 'error' });
    return;
  }

  const entry = storage.pendingEntries[entryIndex];

  // If currently editing this entry, apply the edited text
  if (editingEntryId === entryId && editingText) {
    entry.text = editingText;
    editingEntryId = null;
    editingText = '';
  }

  // Ensure category exists
  const categoryId = await ensureLoreCategory(storage);

  // Write to lorebook
  const lorebookId = await writeLoreEntry(entry, categoryId);

  if (lorebookId) {
    storage.pendingEntries.splice(entryIndex, 1);
    storage.acceptedEntryIds.push(lorebookId);
    await saveStorage(storage);
    api.v1.ui.toast(`Added "${entry.displayName}" to lorebook`, { autoClose: 2000, type: 'success' });
  } else {
    api.v1.ui.toast(`Failed to write "${entry.displayName}"`, { autoClose: 3000, type: 'error' });
  }

  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Reject a pending entry: remove from pending and add name to rejected list.
 */
async function rejectEntry(entryId: string): Promise<void> {
  const storage = await getStorage();
  const entryIndex = storage.pendingEntries.findIndex(e => e.id === entryId);
  if (entryIndex === -1) return;

  const entry = storage.pendingEntries[entryIndex];
  storage.pendingEntries.splice(entryIndex, 1);
  storage.rejectedNames.push(entry.displayName);
  await saveStorage(storage);

  // Clear editing state if rejecting the edited entry
  if (editingEntryId === entryId) {
    editingEntryId = null;
    editingText = '';
  }

  api.v1.ui.toast(`Rejected "${entry.displayName}"`, { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Accept all pending entries with rate-limited lorebook writes.
 */
async function acceptAllEntries(): Promise<void> {
  const storage = await getStorage();
  if (storage.pendingEntries.length === 0) {
    api.v1.ui.toast('No pending entries', { autoClose: 2000 });
    return;
  }

  const categoryId = await ensureLoreCategory(storage);
  let accepted = 0;
  let failed = 0;

  api.v1.ui.toast(`Accepting ${storage.pendingEntries.length} entries...`, { autoClose: 2000 });

  // Apply any pending edits before batch accepting
  const entries = [...storage.pendingEntries];
  if (editingEntryId) {
    const editIdx = entries.findIndex(e => e.id === editingEntryId);
    if (editIdx !== -1 && editingText) {
      entries[editIdx] = { ...entries[editIdx], text: editingText };
    }
  }

  // Process entries with delay to avoid rate limiting
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];

    if (i > 0) {
      await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), 500));
    }

    const lorebookId = await writeLoreEntry(entry, categoryId);
    if (lorebookId) {
      storage.acceptedEntryIds.push(lorebookId);
      accepted++;
    } else {
      failed++;
    }
  }

  storage.pendingEntries = [];
  editingEntryId = null;
  editingText = '';
  await saveStorage(storage);

  const msg = failed > 0
    ? `Accepted ${accepted}, failed ${failed}`
    : `Accepted ${accepted} entries`;
  api.v1.ui.toast(msg, { autoClose: 3000, type: failed > 0 ? 'error' : 'success' });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear all pending entries without accepting or rejecting.
 */
async function clearPendingEntries(): Promise<void> {
  const storage = await getStorage();
  storage.pendingEntries = [];
  editingEntryId = null;
  editingText = '';
  await saveStorage(storage);
  api.v1.ui.toast('Pending entries cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear the rejected names list.
 */
async function clearRejectedNames(): Promise<void> {
  const storage = await getStorage();
  storage.rejectedNames = [];
  await saveStorage(storage);
  api.v1.ui.toast('Rejected names cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Accept a pending update: apply updated text to the lorebook entry.
 */
async function acceptUpdate(updateId: string): Promise<void> {
  const storage = await getStorage();
  const updateIndex = storage.pendingUpdates.findIndex(u => u.id === updateId);
  if (updateIndex === -1) {
    api.v1.ui.toast('Update not found', { autoClose: 2000, type: 'error' });
    return;
  }

  const update = storage.pendingUpdates[updateIndex];

  // Use edited text if currently editing this update
  const textToWrite = (editingUpdateId === updateId && editingUpdateText)
    ? editingUpdateText
    : update.updatedText;

  // Look up raw entry at accept-time
  const rawEntries = await getRawLoreEntries();
  const rawEntry = rawEntries.find((e: any) => {
    const name = (e.displayName || '').toLowerCase();
    return name === update.displayName.toLowerCase();
  });

  if (!rawEntry) {
    api.v1.ui.toast(`Entry "${update.displayName}" no longer exists in lorebook`, { autoClose: 3000, type: 'error' });
    storage.pendingUpdates.splice(updateIndex, 1);
    await saveStorage(storage);
    if (editingUpdateId === updateId) {
      editingUpdateId = null;
      editingUpdateText = '';
    }
    if (panelUpdateFn) await panelUpdateFn();
    return;
  }

  const success = await updateLorebookEntry(rawEntry, textToWrite);

  if (success) {
    storage.pendingUpdates.splice(updateIndex, 1);
    await saveStorage(storage);
    if (editingUpdateId === updateId) {
      editingUpdateId = null;
      editingUpdateText = '';
    }
    api.v1.ui.toast(`Updated "${update.displayName}"`, { autoClose: 2000, type: 'success' });
  } else {
    api.v1.ui.toast(`Failed to update "${update.displayName}"`, { autoClose: 3000, type: 'error' });
  }

  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Dismiss a pending update: remove from pending and add name to dismissed list.
 */
async function rejectUpdate(updateId: string): Promise<void> {
  const storage = await getStorage();
  const updateIndex = storage.pendingUpdates.findIndex(u => u.id === updateId);
  if (updateIndex === -1) return;

  const update = storage.pendingUpdates[updateIndex];
  storage.pendingUpdates.splice(updateIndex, 1);
  storage.dismissedUpdateNames.push(update.displayName);
  await saveStorage(storage);

  if (editingUpdateId === updateId) {
    editingUpdateId = null;
    editingUpdateText = '';
  }

  api.v1.ui.toast(`Dismissed update for "${update.displayName}"`, { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Accept all pending updates with rate-limited writes.
 */
async function acceptAllUpdates(): Promise<void> {
  const storage = await getStorage();
  if (storage.pendingUpdates.length === 0) {
    api.v1.ui.toast('No pending updates', { autoClose: 2000 });
    return;
  }

  api.v1.ui.toast(`Applying ${storage.pendingUpdates.length} updates...`, { autoClose: 2000 });

  let applied = 0;
  let failed = 0;

  const updates = [...storage.pendingUpdates];
  for (let i = 0; i < updates.length; i++) {
    const update = updates[i];

    if (i > 0) {
      await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), 500));
    }

    // Use edited text if editing this update
    const textToWrite = (editingUpdateId === update.id && editingUpdateText)
      ? editingUpdateText
      : update.updatedText;

    const rawEntries = await getRawLoreEntries();
    const rawEntry = rawEntries.find((e: any) => {
      const name = (e.displayName || '').toLowerCase();
      return name === update.displayName.toLowerCase();
    });

    if (rawEntry) {
      const success = await updateLorebookEntry(rawEntry, textToWrite);
      if (success) {
        applied++;
      } else {
        failed++;
      }
    } else {
      failed++;
    }
  }

  const processedIds = new Set(updates.map(u => u.id));
  const s = await getStorage();
  s.pendingUpdates = s.pendingUpdates.filter(u => !processedIds.has(u.id));
  await saveStorage(s);
  editingUpdateId = null;
  editingUpdateText = '';

  const msg = failed > 0
    ? `Applied ${applied}, failed ${failed}`
    : `Applied ${applied} updates`;
  api.v1.ui.toast(msg, { autoClose: 3000, type: failed > 0 ? 'error' : 'success' });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear all pending updates without applying.
 */
async function clearPendingUpdates(): Promise<void> {
  const storage = await getStorage();
  storage.pendingUpdates = [];
  editingUpdateId = null;
  editingUpdateText = '';
  await saveStorage(storage);
  api.v1.ui.toast('Pending updates cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear the dismissed update names list.
 */
async function clearDismissedUpdateNames(): Promise<void> {
  const storage = await getStorage();
  storage.dismissedUpdateNames = [];
  await saveStorage(storage);
  api.v1.ui.toast('Dismissed update names cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Accept a pending merge: update the existing lorebook entry with merged data.
 */
async function acceptMerge(mergeId: string): Promise<void> {
  const storage = await getStorage();
  const mergeIndex = storage.pendingMerges.findIndex(m => m.id === mergeId);
  if (mergeIndex === -1) {
    api.v1.ui.toast('Merge not found', { autoClose: 2000, type: 'error' });
    return;
  }

  const merge = storage.pendingMerges[mergeIndex];

  // Use edited values if in edit mode
  const displayName = (editingMergeId === mergeId && editingMergeDisplayName)
    ? editingMergeDisplayName
    : merge.proposedDisplayName;
  const keys = (editingMergeId === mergeId && editingMergeKeys)
    ? editingMergeKeys.split(',').map(k => k.trim()).filter(k => k.length > 0)
    : merge.proposedKeys;
  const text = (editingMergeId === mergeId && editingMergeText)
    ? editingMergeText
    : merge.proposedText;

  // Look up raw lorebook entry by existingDisplayName (fallback: search keys)
  const rawEntries = await getRawLoreEntries();
  let rawEntry = rawEntries.find((e: any) => {
    const name = (e.displayName || '').toLowerCase();
    return name === merge.existingDisplayName.toLowerCase();
  });

  if (!rawEntry) {
    // Fallback: search by keys in case a prior merge renamed it
    rawEntry = rawEntries.find((e: any) => {
      const entryKeys = (e.keys || []).map((k: string) => k.toLowerCase());
      return entryKeys.includes(merge.existingDisplayName.toLowerCase());
    });
  }

  if (!rawEntry) {
    api.v1.ui.toast(`Entry "${merge.existingDisplayName}" no longer exists in lorebook`, { autoClose: 3000, type: 'error' });
    storage.pendingMerges.splice(mergeIndex, 1);
    await saveStorage(storage);
    if (editingMergeId === mergeId) {
      editingMergeId = null;
      editingMergeDisplayName = '';
      editingMergeKeys = '';
      editingMergeText = '';
    }
    if (panelUpdateFn) await panelUpdateFn();
    return;
  }

  const success = await updateLorebookEntryFull(rawEntry, displayName, keys, text);

  if (success) {
    storage.pendingMerges.splice(mergeIndex, 1);
    await saveStorage(storage);
    if (editingMergeId === mergeId) {
      editingMergeId = null;
      editingMergeDisplayName = '';
      editingMergeKeys = '';
      editingMergeText = '';
    }
    api.v1.ui.toast(`Merged "${merge.newName}" into "${displayName}"`, { autoClose: 2000, type: 'success' });
  } else {
    api.v1.ui.toast(`Failed to merge "${merge.newName}"`, { autoClose: 3000, type: 'error' });
  }

  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Reject a pending merge: store the pair to prevent re-proposal.
 */
async function rejectMerge(mergeId: string): Promise<void> {
  const storage = await getStorage();
  const mergeIndex = storage.pendingMerges.findIndex(m => m.id === mergeId);
  if (mergeIndex === -1) return;

  const merge = storage.pendingMerges[mergeIndex];
  storage.pendingMerges.splice(mergeIndex, 1);
  storage.rejectedMergeNames.push(`${merge.newName.toLowerCase()}->${merge.existingDisplayName.toLowerCase()}`);
  await saveStorage(storage);

  if (editingMergeId === mergeId) {
    editingMergeId = null;
    editingMergeDisplayName = '';
    editingMergeKeys = '';
    editingMergeText = '';
  }

  api.v1.ui.toast(`Rejected merge for "${merge.newName}"`, { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Accept all pending merges with rate-limited lorebook writes.
 */
async function acceptAllMerges(): Promise<void> {
  const storage = await getStorage();
  if (storage.pendingMerges.length === 0) {
    api.v1.ui.toast('No pending merges', { autoClose: 2000 });
    return;
  }

  api.v1.ui.toast(`Applying ${storage.pendingMerges.length} merges...`, { autoClose: 2000 });

  let applied = 0;
  let failed = 0;

  const merges = [...storage.pendingMerges];
  for (let i = 0; i < merges.length; i++) {
    const merge = merges[i];

    if (i > 0) {
      await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), 500));
    }

    const rawEntries = await getRawLoreEntries();
    let rawEntry = rawEntries.find((e: any) => {
      const name = (e.displayName || '').toLowerCase();
      return name === merge.existingDisplayName.toLowerCase();
    });

    if (!rawEntry) {
      rawEntry = rawEntries.find((e: any) => {
        const entryKeys = (e.keys || []).map((k: string) => k.toLowerCase());
        return entryKeys.includes(merge.existingDisplayName.toLowerCase());
      });
    }

    if (rawEntry) {
      // Use edited values if editing this merge
      const displayName = (editingMergeId === merge.id && editingMergeDisplayName)
        ? editingMergeDisplayName
        : merge.proposedDisplayName;
      const keys = (editingMergeId === merge.id && editingMergeKeys)
        ? editingMergeKeys.split(',').map(k => k.trim()).filter(k => k.length > 0)
        : merge.proposedKeys;
      const text = (editingMergeId === merge.id && editingMergeText)
        ? editingMergeText
        : merge.proposedText;

      const success = await updateLorebookEntryFull(
        rawEntry,
        displayName,
        keys,
        text
      );
      if (success) {
        applied++;
      } else {
        failed++;
      }
    } else {
      failed++;
    }
  }

  const processedIds = new Set(merges.map(m => m.id));
  const s = await getStorage();
  s.pendingMerges = s.pendingMerges.filter(m => !processedIds.has(m.id));
  await saveStorage(s);
  editingMergeId = null;
  editingMergeDisplayName = '';
  editingMergeKeys = '';
  editingMergeText = '';

  const msg = failed > 0
    ? `Applied ${applied}, failed ${failed}`
    : `Applied ${applied} merges`;
  api.v1.ui.toast(msg, { autoClose: 3000, type: failed > 0 ? 'error' : 'success' });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear all pending merges without applying.
 */
async function clearPendingMerges(): Promise<void> {
  const storage = await getStorage();
  storage.pendingMerges = [];
  editingMergeId = null;
  editingMergeDisplayName = '';
  editingMergeKeys = '';
  editingMergeText = '';
  await saveStorage(storage);
  api.v1.ui.toast('Pending merges cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

/**
 * Clear the rejected merge names list.
 */
async function clearRejectedMergeNames(): Promise<void> {
  const storage = await getStorage();
  storage.rejectedMergeNames = [];
  await saveStorage(storage);
  api.v1.ui.toast('Rejected merge names cleared', { autoClose: 2000 });
  if (panelUpdateFn) await panelUpdateFn();
}

// ============================================================================
// MAIN PROCESSING
// ============================================================================

/**
 * Scan story content for lore-worthy elements.
 * @param fullScan - If true, scan entire story. If false, scan only new content since last scan.
 */
async function scanForLore(fullScan: boolean = false): Promise<void> {
  if (isScanning) {
    api.v1.log(`${LOG_PREFIX} Already scanning, skipping...`);
    return;
  }

  isScanning = true;
  lastScanError = '';
  if (panelUpdateFn) await panelUpdateFn();

  try {
    const storage = await getStorage();
    let storyText = '';

    if (fullScan) {
      // Collect all story text
      const scanResults = await api.v1.document.scan();
      for (const { section } of scanResults) {
        if (section.text) {
          storyText += section.text + '\n';
        }
      }
    } else {
      // Collect only new text since last scan
      const sectionIds = await api.v1.document.sectionIds();
      if (sectionIds.length === 0) return;

      let startProcessing = storage.lastProcessedSectionId === null;
      const scanResults = await api.v1.document.scan();

      for (const { sectionId, section } of scanResults) {
        if (startProcessing) {
          if (section.text) {
            storyText += section.text + '\n';
          }
        } else if (sectionId === storage.lastProcessedSectionId) {
          startProcessing = true;
        }
      }

    }

    if (storyText.trim().length < 100) {
      api.v1.ui.toast('Not enough story content to analyze', { autoClose: 2000 });
      return;
    }

    api.v1.log(`${LOG_PREFIX} Scanning ${storyText.length} chars for lore elements...`);
    api.v1.ui.toast('Scanning for lore elements...', { autoClose: 2000 });

    // Fetch existing entry names once for the entire scan
    const existingEntries = await getExistingLoreEntries();
    const existingEntryNames = existingEntries
      .map(e => e.displayName)
      .filter(n => n.length > 0);

    // Pass 1: Identify elements
    scanPhase = 'identifying';
    if (panelUpdateFn) await panelUpdateFn();
    const elements = await identifyLoreElements(storyText, storage.settings, existingEntryNames);

    if (elements.length === 0) {
      api.v1.log(`${LOG_PREFIX} No elements identified`);
      api.v1.ui.toast('No new lore elements found', { autoClose: 2000 });
      return;
    }

    api.v1.log(`${LOG_PREFIX} Identified ${elements.length} elements, partitioning...`);

    // Partition into new vs existing vs merge
    const { newElements, existingElements, mergeElements } = await partitionElements(elements, storage);

    if (newElements.length === 0 && existingElements.length === 0 && mergeElements.length === 0) {
      api.v1.log(`${LOG_PREFIX} All elements already known or excluded`);
      api.v1.ui.toast('No new lore elements (all already tracked)', { autoClose: 2000 });
      return;
    }

    // Pass 2: Generate entries for each new element
    let generated = 0;
    if (newElements.length > 0) {
      scanPhase = 'generating';
      if (panelUpdateFn) await panelUpdateFn();
      api.v1.log(`${LOG_PREFIX} Generating entries for ${newElements.length} new elements...`);

      let callCount = 0;
      for (let i = 0; i < newElements.length; i++) {
        const element = newElements[i];

        // Delay between calls (except first)
        if (callCount > 0) {
          await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), INTER_CALL_DELAY));
        }
        callCount++;

        const entry = await generateLoreEntryFromElement(
          element.name,
          element.category,
          storyText,
          storage.settings,
          existingEntryNames
        );

        if (entry && entry.text.length > 0) {
          // Re-read storage to avoid stale data between calls
          const currentStorage = await getStorage();
          currentStorage.pendingEntries.push(entry);
          await saveStorage(currentStorage);
          generated++;

          // Update panel to show progress
          if (panelUpdateFn) await panelUpdateFn();
        }
      }
    }

    // Merge phase: Process identity merges (shares budget with update detection)
    let mergesFound = 0;
    const mergeCount = Math.min(mergeElements.length, MAX_UPDATES_PER_SCAN);
    if (mergeCount > 0) {
      scanPhase = 'processing-merges';
      if (panelUpdateFn) await panelUpdateFn();
      api.v1.log(`${LOG_PREFIX} Processing ${mergeCount} identity merges...`);

      for (let i = 0; i < mergeCount; i++) {
        const { name, category, mergeTarget, entry } = mergeElements[i];

        // Delay between calls
        await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), INTER_CALL_DELAY));

        // Use detectEntryUpdate to get merged text
        const updatedText = await detectEntryUpdate(
          entry.displayName || mergeTarget,
          entry.text,
          storyText,
          storage.settings
        );

        // Build merged keys: existing keys + old displayName as key (deduped)
        const mergedKeysSet = new Set<string>(entry.keys.map(k => k.toLowerCase()));
        if (entry.displayName) {
          mergedKeysSet.add(entry.displayName.toLowerCase());
        }
        const mergedKeys = Array.from(mergedKeysSet).map(k => {
          // Preserve original casing from existing keys where possible
          const original = entry.keys.find(ek => ek.toLowerCase() === k);
          return original || (k === entry.displayName?.toLowerCase() ? entry.displayName : k);
        }).slice(0, 6);

        const pendingMerge: PendingLoreMerge = {
          id: generateId(),
          newName: name,
          newCategory: category,
          existingDisplayName: entry.displayName || mergeTarget,
          existingKeys: entry.keys,
          existingText: entry.text,
          proposedDisplayName: name,
          proposedKeys: mergedKeys,
          proposedText: updatedText || entry.text,
          createdAt: Date.now(),
        };

        const currentStorage = await getStorage();
        currentStorage.pendingMerges.push(pendingMerge);
        await saveStorage(currentStorage);
        mergesFound++;

        if (panelUpdateFn) await panelUpdateFn();
      }
    }

    // Pass 3: Detect updates for existing entries (budget reduced by merge count)
    let updatesFound = 0;
    const updateBudget = Math.max(0, MAX_UPDATES_PER_SCAN - mergeCount);
    if (existingElements.length > 0 && storage.settings.autoDetectUpdates && updateBudget > 0) {
      scanPhase = 'checking-updates';
      if (panelUpdateFn) await panelUpdateFn();
      api.v1.log(`${LOG_PREFIX} Checking ${Math.min(existingElements.length, updateBudget)} existing entries for updates...`);

      const toCheck = existingElements.slice(0, updateBudget);
      for (let i = 0; i < toCheck.length; i++) {
        const { name, category, entry } = toCheck[i];

        // Delay between calls
        await new Promise<void>(resolve => api.v1.timers.setTimeout(() => resolve(), INTER_CALL_DELAY));

        const updatedText = await detectEntryUpdate(
          entry.displayName || name,
          entry.text,
          storyText,
          storage.settings
        );

        if (updatedText) {
          const pendingUpdate: PendingLoreUpdate = {
            id: generateId(),
            displayName: entry.displayName || name,
            keys: entry.keys,
            category,
            originalText: entry.text,
            updatedText,
            createdAt: Date.now(),
          };

          const currentStorage = await getStorage();
          currentStorage.pendingUpdates.push(pendingUpdate);
          await saveStorage(currentStorage);
          updatesFound++;

          if (panelUpdateFn) await panelUpdateFn();
        }
      }
    }

    // Summary toast
    const parts: string[] = [];
    if (generated > 0) parts.push(`${generated} new entries`);
    if (mergesFound > 0) parts.push(`${mergesFound} merges`);
    if (updatesFound > 0) parts.push(`${updatesFound} updates`);

    if (parts.length > 0) {
      api.v1.ui.toast(`Found ${parts.join(' and ')}`, { autoClose: 3000, type: 'success' });
    } else {
      api.v1.ui.toast('No new entries or updates found', { autoClose: 2000 });
    }

    // Update last processed section after successful scan
    const finalSectionIds = await api.v1.document.sectionIds();
    if (finalSectionIds.length > 0) {
      const s = await getStorage();
      s.lastProcessedSectionId = finalSectionIds[finalSectionIds.length - 1];
      s.charsSinceLastScan = 0;
      await saveStorage(s);
    }

  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    lastScanError = errMsg;
    api.v1.error(`${LOG_PREFIX} Error during scan:`, e);
    api.v1.ui.toast('Lore scan failed', { autoClose: 3000, type: 'error' });
  } finally {
    isScanning = false;
    scanPhase = '';
    if (panelUpdateFn) await panelUpdateFn();
  }
}

/**
 * Called after each generation to accumulate chars and trigger auto-scan.
 */
async function processNewContent(): Promise<void> {
  const storage = await getStorage();
  if (!storage.settings.autoScan) return;

  // Calculate total new chars since last scan point
  const sectionIds = await api.v1.document.sectionIds();
  if (sectionIds.length === 0) return;

  let newChars = 0;
  let startCounting = storage.lastProcessedSectionId === null;
  const scanResults = await api.v1.document.scan();

  for (const { sectionId, section } of scanResults) {
    if (startCounting) {
      if (section.text) {
        newChars += section.text.length;
      }
    } else if (sectionId === storage.lastProcessedSectionId) {
      startCounting = true;
    }
  }

  // Store the total new chars (not accumulated — recalculated each time)
  storage.charsSinceLastScan = newChars;
  await saveStorage(storage);

  // Check if we've accumulated enough new content for auto-scan
  if (storage.charsSinceLastScan >= storage.settings.minNewCharsForScan) {
    api.v1.log(`${LOG_PREFIX} Auto-scan triggered (${storage.charsSinceLastScan} chars since last scan)`);
    await scanForLore(false);
  }
}

// ============================================================================
// UI PANEL
// ============================================================================

let panelUpdateFn: (() => Promise<void>) | null = null;

async function createUIPanel(): Promise<void> {
  const buildPanel = async () => {
    const storage = await getStorage();
    const { pendingEntries, settings } = storage;

    const content: any[] = [
      // Header
      api.v1.ui.part.text({
        text: 'Lore Creator',
        style: { fontWeight: 'bold', fontSize: '16px', marginBottom: '4px' }
      }),
      api.v1.ui.part.text({
        text: 'Auto-detect story lore elements',
        style: { fontSize: '11px', color: '#888', marginBottom: '12px' }
      }),
    ];

    // Action buttons row
    content.push(
      api.v1.ui.part.row({
        content: [
          api.v1.ui.part.button({
            text: isScanning ? 'Scanning...' : 'Scan Now',
            callback: async () => {
              if (!isScanning) await scanForLore(true);
            },
            style: {
              flex: '1',
              marginRight: '4px',
              backgroundColor: isScanning ? '#555' : undefined,
            }
          }),
          api.v1.ui.part.button({
            text: 'Accept All',
            callback: async () => {
              await acceptAllEntries();
            },
            style: {
              flex: '1',
              marginRight: '4px',
              backgroundColor: pendingEntries.length > 0 ? '#6bcb77' : '#555',
            }
          }),
          api.v1.ui.part.button({
            text: 'Clear',
            callback: async () => {
              await clearPendingEntries();
            },
            style: {
              flex: '1',
              backgroundColor: '#444',
            }
          }),
        ],
        style: { marginBottom: '12px' }
      })
    );

    // Enrich Entry section
    const enrichContent: any[] = [];

    // Text input for prompt
    enrichContent.push(
      api.v1.ui.part.multilineTextInput({
        initialValue: enrichPrompt,
        placeholder: 'Describe what to change... e.g. "Add that Alice has pink hair"',
        onChange: (value: string) => {
          enrichPrompt = value;
        },
        style: {
          marginBottom: '8px',
          fontSize: '12px',
          minHeight: '50px',
        }
      }),
      api.v1.ui.part.button({
        text: isEnriching ? 'Enriching...' : 'Enrich',
        callback: async () => {
          if (!isEnriching) await enrichEntry(enrichPrompt);
        },
        style: {
          width: '100%',
          marginBottom: '8px',
          backgroundColor: isEnriching ? '#555' : '#a855f7',
        }
      })
    );

    // Processing state
    if (isEnriching) {
      enrichContent.push(
        api.v1.ui.part.text({
          text: 'Identifying entry and generating update...',
          style: { color: '#ffd93d', fontStyle: 'italic', textAlign: 'center', marginBottom: '8px' }
        })
      );
    }

    // Error state
    if (enrichError && !isEnriching) {
      enrichContent.push(
        api.v1.ui.part.container({
          content: [
            api.v1.ui.part.text({
              text: enrichError,
              style: { color: '#ff6b6b', fontSize: '12px' }
            })
          ],
          style: {
            padding: '8px',
            backgroundColor: '#2a1a1a',
            borderRadius: '6px',
            marginBottom: '8px',
          }
        })
      );
    }

    // Preview state
    if (enrichResult && !isEnriching) {
      enrichContent.push(
        api.v1.ui.part.text({
          text: `Updating: ${enrichResult.entryDisplayName}`,
          style: { fontWeight: 'bold', marginBottom: '8px', color: '#a855f7' }
        }),
        // Current text (read-only, dimmed)
        api.v1.ui.part.text({
          text: 'Current text:',
          style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
        }),
        api.v1.ui.part.container({
          content: [
            api.v1.ui.part.text({
              text: enrichResult.originalText || '(empty)',
              style: { fontSize: '12px', color: '#666', lineHeight: '1.4' }
            })
          ],
          style: {
            padding: '8px',
            backgroundColor: '#1a1a1a',
            borderRadius: '6px',
            marginBottom: '8px',
          }
        }),
        // Updated text (editable)
        api.v1.ui.part.text({
          text: 'Updated text:',
          style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
        }),
        api.v1.ui.part.multilineTextInput({
          initialValue: enrichEditedText || enrichResult.updatedText,
          placeholder: 'Updated entry text...',
          onChange: (value: string) => {
            enrichEditedText = value;
          },
          style: {
            marginBottom: '8px',
            fontSize: '12px',
            minHeight: '80px',
          }
        }),
        // Accept / Reject buttons
        api.v1.ui.part.row({
          content: [
            api.v1.ui.part.button({
              text: 'Accept',
              callback: async () => {
                await acceptEnrichment();
              },
              style: { flex: '1', marginRight: '4px', backgroundColor: '#6bcb77' }
            }),
            api.v1.ui.part.button({
              text: 'Reject',
              callback: async () => {
                await rejectEnrichment();
              },
              style: { flex: '1', backgroundColor: '#ff6b6b' }
            }),
          ],
          style: {}
        })
      );
    }

    content.push(
      api.v1.ui.part.collapsibleSection({
        title: 'Enrich Entry',
        initialCollapsed: true,
        content: enrichContent,
      })
    );

    // Scanning state
    if (isScanning) {
      let scanText = 'Scanning story for lore elements...';
      if (scanPhase === 'identifying') scanText = 'Identifying lore elements...';
      else if (scanPhase === 'generating') scanText = 'Generating new entries...';
      else if (scanPhase === 'processing-merges') scanText = 'Processing identity merges...';
      else if (scanPhase === 'checking-updates') scanText = 'Checking for entry updates...';

      content.push(
        api.v1.ui.part.container({
          content: [
            api.v1.ui.part.text({
              text: scanText,
              style: { color: '#ffd93d', fontStyle: 'italic', textAlign: 'center' }
            })
          ],
          style: {
            padding: '20px',
            backgroundColor: '#1a1a1a',
            borderRadius: '8px',
            marginBottom: '12px'
          }
        })
      );
    }

    // Error state
    if (lastScanError && !isScanning) {
      content.push(
        api.v1.ui.part.container({
          content: [
            api.v1.ui.part.text({
              text: 'Last scan failed',
              style: { color: '#ff6b6b', fontWeight: 'bold', marginBottom: '4px' }
            }),
            api.v1.ui.part.text({
              text: lastScanError.length > 100 ? lastScanError.slice(0, 100) + '...' : lastScanError,
              style: { color: '#ff8888', fontSize: '11px' }
            })
          ],
          style: {
            padding: '12px',
            backgroundColor: '#2a1a1a',
            borderRadius: '8px',
            marginBottom: '12px'
          }
        })
      );
    }

    // Pending entries section
    const pendingContent: any[] = [];

    if (pendingEntries.length > 0) {
      for (const entry of pendingEntries) {
        const catColor = CATEGORY_COLORS[entry.category] || '#888';
        const catLabel = CATEGORY_LABELS[entry.category] || 'UNKNOWN';
        const isEditing = editingEntryId === entry.id;

        const entryContent: any[] = [
          // Category badge + name row
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: catLabel,
                style: {
                  fontSize: '10px',
                  color: catColor,
                  fontWeight: 'bold',
                  backgroundColor: catColor + '22',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  marginRight: '8px',
                }
              }),
              api.v1.ui.part.text({
                text: entry.displayName,
                style: { fontWeight: 'bold', flex: '1' }
              }),
            ],
            style: { marginBottom: '4px' }
          }),

          // Keys
          api.v1.ui.part.text({
            text: `Keys: ${entry.keys.join(', ')}`,
            style: { fontSize: '11px', color: '#888', marginBottom: '4px' }
          }),
        ];

        if (isEditing) {
          // Editing mode: show text input + accept/cancel buttons
          entryContent.push(
            api.v1.ui.part.multilineTextInput({
              initialValue: editingText || entry.text,
              placeholder: 'Edit entry text...',
              onChange: (value: string) => {
                editingText = value;
              },
              style: {
                marginBottom: '8px',
                fontSize: '12px',
                minHeight: '80px',
              }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Accept',
                  callback: async () => {
                    await acceptEntry(entry.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#6bcb77' }
                }),
                api.v1.ui.part.button({
                  text: 'Cancel',
                  callback: async () => {
                    editingEntryId = null;
                    editingText = '';
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', backgroundColor: '#444' }
                }),
              ],
              style: {}
            })
          );
        } else {
          // Preview mode: show text preview + accept/edit/reject buttons
          entryContent.push(
            api.v1.ui.part.text({
              text: entry.text.length > 200 ? entry.text.slice(0, 200) + '...' : entry.text,
              style: { fontSize: '12px', marginBottom: '8px', color: '#ccc', lineHeight: '1.4' }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Accept',
                  callback: async () => {
                    await acceptEntry(entry.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#6bcb77' }
                }),
                api.v1.ui.part.button({
                  text: 'Edit',
                  callback: async () => {
                    editingEntryId = entry.id;
                    editingText = entry.text;
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#4d96ff' }
                }),
                api.v1.ui.part.button({
                  text: 'Reject',
                  callback: async () => {
                    await rejectEntry(entry.id);
                  },
                  style: { flex: '1', backgroundColor: '#ff6b6b' }
                }),
              ],
              style: {}
            })
          );
        }

        pendingContent.push(
          api.v1.ui.part.container({
            content: entryContent,
            style: {
              padding: '10px',
              backgroundColor: '#1a1a1a',
              borderRadius: '8px',
              marginBottom: '8px',
              borderLeft: `3px solid ${catColor}`,
            }
          })
        );
      }
    } else if (!isScanning) {
      pendingContent.push(
        api.v1.ui.part.container({
          content: [
            api.v1.ui.part.text({
              text: 'No pending entries',
              style: { color: '#666', textAlign: 'center' }
            }),
            api.v1.ui.part.text({
              text: 'Click "Scan Now" or write more story to auto-detect lore',
              style: { color: '#555', fontSize: '11px', textAlign: 'center', marginTop: '4px' }
            })
          ],
          style: { padding: '20px', backgroundColor: '#1a1a1a', borderRadius: '8px' }
        })
      );
    }

    content.push(
      api.v1.ui.part.collapsibleSection({
        title: `Pending Entries (${pendingEntries.length})`,
        initialCollapsed: false,
        content: pendingContent,
      })
    );

    // Pending merges section
    const { pendingMerges } = storage;
    const mergesContent: any[] = [];

    if (pendingMerges.length > 0) {
      // Action buttons row
      mergesContent.push(
        api.v1.ui.part.row({
          content: [
            api.v1.ui.part.button({
              text: 'Apply All',
              callback: async () => {
                await acceptAllMerges();
              },
              style: { flex: '1', marginRight: '4px', backgroundColor: '#f59e0b' }
            }),
            api.v1.ui.part.button({
              text: 'Clear',
              callback: async () => {
                await clearPendingMerges();
              },
              style: { flex: '1', backgroundColor: '#444' }
            }),
          ],
          style: { marginBottom: '8px' }
        })
      );

      for (const merge of pendingMerges) {
        const catLabel = CATEGORY_LABELS[merge.newCategory] || 'UNKNOWN';
        const isEditingMerge = editingMergeId === merge.id;

        const mergeContent: any[] = [
          // Header: MERGE: "old" -> "new" with category badge
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: catLabel,
                style: {
                  fontSize: '10px',
                  color: '#f59e0b',
                  fontWeight: 'bold',
                  backgroundColor: '#f59e0b22',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  marginRight: '8px',
                }
              }),
              api.v1.ui.part.text({
                text: `MERGE: "${merge.existingDisplayName}" → "${merge.newName}"`,
                style: { fontWeight: 'bold', flex: '1', fontSize: '12px' }
              }),
            ],
            style: { marginBottom: '6px' }
          }),

          // Current entry info
          api.v1.ui.part.text({
            text: 'Current:',
            style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
          }),
          api.v1.ui.part.text({
            text: `${merge.existingDisplayName} | Keys: ${merge.existingKeys.join(', ')}`,
            style: { fontSize: '11px', color: '#666', marginBottom: '2px' }
          }),
          api.v1.ui.part.text({
            text: merge.existingText.length > 100 ? merge.existingText.slice(0, 100) + '...' : merge.existingText,
            style: { fontSize: '11px', color: '#666', marginBottom: '8px', lineHeight: '1.3' }
          }),
        ];

        if (isEditingMerge) {
          // Edit mode: editable fields for displayName, keys, text
          mergeContent.push(
            api.v1.ui.part.text({
              text: 'Proposed name:',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.textInput({
              initialValue: editingMergeDisplayName || merge.proposedDisplayName,
              placeholder: 'Display name...',
              onChange: (value: string) => {
                editingMergeDisplayName = value;
              },
              style: { marginBottom: '6px', fontSize: '12px' }
            }),
            api.v1.ui.part.text({
              text: 'Proposed keys (comma-separated):',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.textInput({
              initialValue: editingMergeKeys || merge.proposedKeys.join(', '),
              placeholder: 'key1, key2, ...',
              onChange: (value: string) => {
                editingMergeKeys = value;
              },
              style: { marginBottom: '6px', fontSize: '12px' }
            }),
            api.v1.ui.part.text({
              text: 'Proposed text:',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.multilineTextInput({
              initialValue: editingMergeText || merge.proposedText,
              placeholder: 'Edit merged entry text...',
              onChange: (value: string) => {
                editingMergeText = value;
              },
              style: { marginBottom: '8px', fontSize: '12px', minHeight: '80px' }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Apply',
                  callback: async () => {
                    await acceptMerge(merge.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#f59e0b' }
                }),
                api.v1.ui.part.button({
                  text: 'Cancel',
                  callback: async () => {
                    editingMergeId = null;
                    editingMergeDisplayName = '';
                    editingMergeKeys = '';
                    editingMergeText = '';
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', backgroundColor: '#444' }
                }),
              ],
              style: {}
            })
          );
        } else {
          // Preview mode: proposed values + Apply/Edit/Reject
          mergeContent.push(
            api.v1.ui.part.text({
              text: 'Proposed:',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.text({
              text: `${merge.proposedDisplayName} | Keys: ${merge.proposedKeys.join(', ')}`,
              style: { fontSize: '11px', color: '#f59e0b', marginBottom: '2px' }
            }),
            api.v1.ui.part.text({
              text: merge.proposedText.length > 200 ? merge.proposedText.slice(0, 200) + '...' : merge.proposedText,
              style: { fontSize: '12px', marginBottom: '8px', color: '#ccc', lineHeight: '1.4' }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Apply',
                  callback: async () => {
                    await acceptMerge(merge.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#f59e0b' }
                }),
                api.v1.ui.part.button({
                  text: 'Edit',
                  callback: async () => {
                    editingMergeId = merge.id;
                    editingMergeDisplayName = merge.proposedDisplayName;
                    editingMergeKeys = merge.proposedKeys.join(', ');
                    editingMergeText = merge.proposedText;
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#555' }
                }),
                api.v1.ui.part.button({
                  text: 'Reject',
                  callback: async () => {
                    await rejectMerge(merge.id);
                  },
                  style: { flex: '1', backgroundColor: '#ff6b6b' }
                }),
              ],
              style: {}
            })
          );
        }

        mergesContent.push(
          api.v1.ui.part.container({
            content: mergeContent,
            style: {
              padding: '10px',
              backgroundColor: '#1a1a0a',
              borderRadius: '8px',
              marginBottom: '8px',
              borderLeft: '3px solid #f59e0b',
            }
          })
        );
      }
    } else {
      mergesContent.push(
        api.v1.ui.part.text({
          text: 'No pending merges',
          style: { color: '#666', textAlign: 'center', padding: '12px' }
        })
      );
    }

    content.push(
      api.v1.ui.part.collapsibleSection({
        title: `Pending Merges (${pendingMerges.length})`,
        initialCollapsed: pendingMerges.length === 0,
        content: mergesContent,
      })
    );

    // Pending updates section
    const { pendingUpdates } = storage;
    const updatesContent: any[] = [];

    if (pendingUpdates.length > 0) {
      // Action buttons row
      updatesContent.push(
        api.v1.ui.part.row({
          content: [
            api.v1.ui.part.button({
              text: 'Apply All',
              callback: async () => {
                await acceptAllUpdates();
              },
              style: { flex: '1', marginRight: '4px', backgroundColor: '#4d96ff' }
            }),
            api.v1.ui.part.button({
              text: 'Clear',
              callback: async () => {
                await clearPendingUpdates();
              },
              style: { flex: '1', backgroundColor: '#444' }
            }),
          ],
          style: { marginBottom: '8px' }
        })
      );

      for (const update of pendingUpdates) {
        const catLabel = CATEGORY_LABELS[update.category] || 'UNKNOWN';
        const isEditingUpdate = editingUpdateId === update.id;

        const updateContent: any[] = [
          // Category badge + name row
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: catLabel,
                style: {
                  fontSize: '10px',
                  color: '#4d96ff',
                  fontWeight: 'bold',
                  backgroundColor: '#4d96ff22',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  marginRight: '8px',
                }
              }),
              api.v1.ui.part.text({
                text: update.displayName,
                style: { fontWeight: 'bold', flex: '1' }
              }),
            ],
            style: { marginBottom: '4px' }
          }),

          // Current text (dimmed)
          api.v1.ui.part.text({
            text: 'Current:',
            style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
          }),
          api.v1.ui.part.text({
            text: update.originalText.length > 150 ? update.originalText.slice(0, 150) + '...' : update.originalText,
            style: { fontSize: '11px', color: '#666', marginBottom: '6px', lineHeight: '1.3' }
          }),
        ];

        if (isEditingUpdate) {
          // Edit mode: text input + Apply/Cancel
          updateContent.push(
            api.v1.ui.part.text({
              text: 'Proposed:',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.multilineTextInput({
              initialValue: editingUpdateText || update.updatedText,
              placeholder: 'Edit proposed update...',
              onChange: (value: string) => {
                editingUpdateText = value;
              },
              style: {
                marginBottom: '8px',
                fontSize: '12px',
                minHeight: '80px',
              }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Apply',
                  callback: async () => {
                    await acceptUpdate(update.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#4d96ff' }
                }),
                api.v1.ui.part.button({
                  text: 'Cancel',
                  callback: async () => {
                    editingUpdateId = null;
                    editingUpdateText = '';
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', backgroundColor: '#444' }
                }),
              ],
              style: {}
            })
          );
        } else {
          // Preview mode: proposed text + Apply/Edit/Dismiss
          updateContent.push(
            api.v1.ui.part.text({
              text: 'Proposed:',
              style: { fontSize: '11px', color: '#888', marginBottom: '2px' }
            }),
            api.v1.ui.part.text({
              text: update.updatedText.length > 200 ? update.updatedText.slice(0, 200) + '...' : update.updatedText,
              style: { fontSize: '12px', marginBottom: '8px', color: '#ccc', lineHeight: '1.4' }
            }),
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.button({
                  text: 'Apply',
                  callback: async () => {
                    await acceptUpdate(update.id);
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#4d96ff' }
                }),
                api.v1.ui.part.button({
                  text: 'Edit',
                  callback: async () => {
                    editingUpdateId = update.id;
                    editingUpdateText = update.updatedText;
                    if (panelUpdateFn) await panelUpdateFn();
                  },
                  style: { flex: '1', marginRight: '4px', backgroundColor: '#555' }
                }),
                api.v1.ui.part.button({
                  text: 'Dismiss',
                  callback: async () => {
                    await rejectUpdate(update.id);
                  },
                  style: { flex: '1', backgroundColor: '#ff6b6b' }
                }),
              ],
              style: {}
            })
          );
        }

        updatesContent.push(
          api.v1.ui.part.container({
            content: updateContent,
            style: {
              padding: '10px',
              backgroundColor: '#1a1a2a',
              borderRadius: '8px',
              marginBottom: '8px',
              borderLeft: '3px solid #4d96ff',
            }
          })
        );
      }
    } else {
      updatesContent.push(
        api.v1.ui.part.text({
          text: 'No pending updates',
          style: { color: '#666', textAlign: 'center', padding: '12px' }
        })
      );
    }

    content.push(
      api.v1.ui.part.collapsibleSection({
        title: `Pending Updates (${pendingUpdates.length})`,
        initialCollapsed: pendingUpdates.length === 0,
        content: updatesContent,
      })
    );

    // Settings section
    content.push(
      api.v1.ui.part.collapsibleSection({
        title: 'Settings',
        initialCollapsed: true,
        content: [
          // Auto-scan toggle
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({ text: 'Auto-scan:', style: { flex: '1' } }),
              api.v1.ui.part.checkboxInput({
                initialValue: settings.autoScan,
                onChange: async (checked: boolean) => {
                  await updateSettings({ autoScan: checked });
                  api.v1.ui.toast(checked ? 'Auto-scan enabled' : 'Auto-scan disabled', { autoClose: 2000 });
                }
              }),
            ],
            style: { marginBottom: '12px' }
          }),

          // Detect updates toggle
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({ text: 'Detect entry updates:', style: { flex: '1' } }),
              api.v1.ui.part.checkboxInput({
                initialValue: settings.autoDetectUpdates,
                onChange: async (checked: boolean) => {
                  await updateSettings({ autoDetectUpdates: checked });
                  api.v1.ui.toast(checked ? 'Update detection enabled' : 'Update detection disabled', { autoClose: 2000 });
                }
              }),
            ],
            style: { marginBottom: '12px' }
          }),

          // Min chars slider
          api.v1.ui.part.text({
            text: 'Min chars for auto-scan:',
            style: { marginBottom: '4px', fontSize: '12px' }
          }),
          api.v1.ui.part.sliderInput({
            initialValue: settings.minNewCharsForScan,
            min: 200,
            max: 2000,
            step: 100,
            label: `${settings.minNewCharsForScan} characters`,
            onChange: async (value: number) => {
              await updateSettings({ minNewCharsForScan: value });
            },
            style: { marginBottom: '12px' }
          }),

          // Temperature slider
          api.v1.ui.part.text({
            text: 'Creativity:',
            style: { marginBottom: '4px', fontSize: '12px' }
          }),
          api.v1.ui.part.sliderInput({
            initialValue: settings.temperature,
            min: 0.2,
            max: 0.8,
            step: 0.1,
            label: `${settings.temperature.toFixed(1)} (${settings.temperature <= 0.3 ? 'Precise' : settings.temperature >= 0.6 ? 'Creative' : 'Balanced'})`,
            onChange: async (value: number) => {
              await updateSettings({ temperature: value });
            },
            style: { marginBottom: '12px' }
          }),

          // Detail level buttons
          api.v1.ui.part.text({
            text: 'Detail Level:',
            style: { marginBottom: '4px', fontSize: '12px' }
          }),
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.button({
                text: 'Brief',
                callback: async () => {
                  await updateSettings({ detailLevel: 'brief' });
                  api.v1.ui.toast('Detail: Brief', { autoClose: 1500 });
                  if (panelUpdateFn) await panelUpdateFn();
                },
                style: {
                  flex: '1',
                  marginRight: '4px',
                  backgroundColor: settings.detailLevel === 'brief' ? '#4d96ff' : '#333',
                }
              }),
              api.v1.ui.part.button({
                text: 'Standard',
                callback: async () => {
                  await updateSettings({ detailLevel: 'standard' });
                  api.v1.ui.toast('Detail: Standard', { autoClose: 1500 });
                  if (panelUpdateFn) await panelUpdateFn();
                },
                style: {
                  flex: '1',
                  marginRight: '4px',
                  backgroundColor: settings.detailLevel === 'standard' ? '#4d96ff' : '#333',
                }
              }),
              api.v1.ui.part.button({
                text: 'Detailed',
                callback: async () => {
                  await updateSettings({ detailLevel: 'detailed' });
                  api.v1.ui.toast('Detail: Detailed', { autoClose: 1500 });
                  if (panelUpdateFn) await panelUpdateFn();
                },
                style: {
                  flex: '1',
                  backgroundColor: settings.detailLevel === 'detailed' ? '#4d96ff' : '#333',
                }
              }),
            ],
            style: { marginBottom: '12px' }
          }),

          // Category toggles
          api.v1.ui.part.text({
            text: 'Categories:',
            style: { marginBottom: '4px', fontSize: '12px' }
          }),
          ...ALL_CATEGORIES.map(cat =>
            api.v1.ui.part.row({
              content: [
                api.v1.ui.part.text({
                  text: cat.charAt(0).toUpperCase() + cat.slice(1),
                  style: { flex: '1', color: CATEGORY_COLORS[cat] }
                }),
                api.v1.ui.part.checkboxInput({
                  initialValue: settings.enabledCategories[cat],
                  onChange: async (checked: boolean) => {
                    const s = await getSettings();
                    s.enabledCategories[cat] = checked;
                    await updateSettings({ enabledCategories: s.enabledCategories });
                  }
                }),
              ],
              style: { marginBottom: '4px' }
            })
          ),

          // Rejected names
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: `Rejected (${storage.rejectedNames.length}):`,
                style: { flex: '1', marginTop: '12px', fontSize: '12px' }
              }),
              api.v1.ui.part.button({
                text: 'Clear',
                callback: async () => {
                  await clearRejectedNames();
                },
                style: { marginTop: '8px', backgroundColor: '#444', fontSize: '11px' }
              }),
            ],
            style: {}
          }),

          // Dismissed update names
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: `Dismissed updates (${storage.dismissedUpdateNames.length}):`,
                style: { flex: '1', marginTop: '4px', fontSize: '12px' }
              }),
              api.v1.ui.part.button({
                text: 'Clear',
                callback: async () => {
                  await clearDismissedUpdateNames();
                },
                style: { marginTop: '0px', backgroundColor: '#444', fontSize: '11px' }
              }),
            ],
            style: {}
          }),

          // Rejected merges
          api.v1.ui.part.row({
            content: [
              api.v1.ui.part.text({
                text: `Rejected merges (${storage.rejectedMergeNames.length}):`,
                style: { flex: '1', marginTop: '4px', fontSize: '12px' }
              }),
              api.v1.ui.part.button({
                text: 'Clear',
                callback: async () => {
                  await clearRejectedMergeNames();
                },
                style: { marginTop: '0px', backgroundColor: '#444', fontSize: '11px' }
              }),
            ],
            style: {}
          }),
        ]
      })
    );

    return api.v1.ui.part.column({
      content,
      style: { padding: '12px' }
    });
  };

  const updatePanel = async () => {
    try {
      const panel = await buildPanel();
      await api.v1.ui.update([
        {
          type: 'scriptPanel' as const,
          id: 'loreCreatorPanel',
          name: 'Lore Creator',
          content: [panel]
        }
      ]);
    } catch (e) {
      api.v1.error(`${LOG_PREFIX} Error updating panel:`, e);
    }
  };

  panelUpdateFn = updatePanel;

  // Register the panel
  try {
    const initialPanel = await buildPanel();
    await api.v1.ui.register([
      api.v1.ui.extension.scriptPanel({
        id: 'loreCreatorPanel',
        name: 'Lore Creator',
        content: [initialPanel]
      })
    ]);
  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Error creating panel:`, e);
  }
}

// ============================================================================
// HOOK REGISTRATION
// ============================================================================

function registerHooks(): void {
  api.v1.hooks.register('onGenerationEnd', async () => {
    try {
      await processNewContent();
      if (panelUpdateFn) await panelUpdateFn();
    } catch (e) {
      api.v1.error(`${LOG_PREFIX} Error in onGenerationEnd hook:`, e);
    }
  });
}

// ============================================================================
// INITIALIZATION
// ============================================================================

async function initialize(): Promise<void> {
  try {
    api.v1.log(`${LOG_PREFIX} Initializing Lore Creator...`);

    // Request required permissions
    const hasPermissions = await api.v1.permissions.request(['storyEdit', 'lorebookEdit']);
    if (!hasPermissions) {
      api.v1.error(`${LOG_PREFIX} Required permissions not granted`);
      api.v1.ui.toast('Lore Creator requires story edit and lorebook edit permissions', { autoClose: 5000, type: 'error' });
      return;
    }

    // Ensure storage is initialized
    await getStorage();

    // Create UI panel
    await createUIPanel();

    // Register hooks
    registerHooks();

    api.v1.ui.toast('Lore Creator loaded', { autoClose: 3000, type: 'success' });
    api.v1.log(`${LOG_PREFIX} Initialization complete`);

  } catch (e) {
    api.v1.error(`${LOG_PREFIX} Initialization failed:`, e);
    api.v1.ui.toast('Lore Creator failed to load', { autoClose: 5000, type: 'error' });
  }
}

// Start the script
initialize();
