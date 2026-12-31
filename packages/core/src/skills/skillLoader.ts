import { readFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import {
  clearSkillRuntime,
  isSkillDisabled,
  recordSkillLoaded,
  recordSkillLoadError,
} from './skillState';

export interface SkillIndexEntry {
  id: string;
  name: string;
  description: string;
  triggers: string[];
}

export interface SkillIndex {
  skills: SkillIndexEntry[];
}

export interface SkillSearchMatch extends SkillIndexEntry {
  score: number;
  matchedTriggers: string[];
}

export interface SkillLoadedEvent {
  type: 'skill_loaded';
  skillId: string;
  tokenEstimate: number;
  timestamp: string;
}

export interface SkillSearchEvent {
  type: 'skill_search';
  query: string;
  resultCount: number;
  timestamp: string;
}

export type UlaqSkillEvent = SkillLoadedEvent | SkillSearchEvent;

export type UlaqEventHandler = (event: UlaqSkillEvent) => void;

export interface SkillSearchToolParams {
  query: string;
  limit?: number;
}

export interface SkillLoadToolParams {
  id: string;
}

export interface LoadedSkill {
  id: string;
  name: string;
  description: string;
  content: string;
  tokenEstimate: number;
  event: SkillLoadedEvent;
}

let skillsDir = resolve(process.cwd(), 'skills');
let indexPath = join(skillsDir, 'index.json');

/** Skill klasorunu degistirir (varsayilan: <cwd>/skills); index onbellegini ve yukleme takibini sifirlar. */
export function setSkillsDir(dir: string): void {
  skillsDir = resolve(dir);
  indexPath = join(skillsDir, 'index.json');
  cachedIndex = null;
  clearSkillRuntime();
}

const MAX_SKILL_FILE_BYTES = 256 * 1024;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function normalize(value: string): string {
  return value.toLocaleLowerCase('tr-TR').trim();
}

function isWithinSkillsDir(candidate: string): boolean {
  const rel = relative(skillsDir, candidate);
  return rel !== '' && !rel.startsWith('..') && !resolve(rel).startsWith('..');
}

let cachedIndex: SkillIndex | null = null;

export interface LoadIndexOptions {
  /** true ise kapali skill'ler de doner (arayuz listesi icin); varsayilan false. */
  includeDisabled?: boolean;
}

/**
 * skills/index.json'u okur ve dogrular. Config'de kapali skill'ler (skills.disabled)
 * varsayilan olarak donmez; boylece arama, sistem promptu ve skill_load onlari gormez.
 */
export async function loadIndex(
  forceReload = false,
  opts: LoadIndexOptions = {},
): Promise<SkillIndex> {
  if (cachedIndex && !forceReload) {
    return filterIndex(cachedIndex, opts);
  }

  const raw = await readFile(indexPath, 'utf8');
  const parsed: unknown = JSON.parse(raw);

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('skills' in parsed) ||
    !Array.isArray((parsed as { skills: unknown }).skills)
  ) {
    throw new Error('skills/index.json: gecersiz format (skills dizisi bekleniyordu)');
  }

  const skills: SkillIndexEntry[] = (parsed as { skills: unknown[] }).skills.map(
    (item, i): SkillIndexEntry => {
      if (typeof item !== 'object' || item === null) {
        throw new Error(`skills/index.json: [${i}] nesne degil`);
      }
      const rec = item as Record<string, unknown>;
      const id = rec.id;
      const name = rec.name;
      const description = rec.description;
      const triggers = rec.triggers;

      if (typeof id !== 'string' || id.length === 0) {
        throw new Error(`skills/index.json: [${i}] id eksik/gecersiz`);
      }
      if (typeof name !== 'string' || typeof description !== 'string') {
        throw new Error(`skills/index.json: [${i}] name/description eksik`);
      }
      if (!Array.isArray(triggers) || triggers.some((t) => typeof t !== 'string')) {
        throw new Error(`skills/index.json: [${i}] triggers string dizisi degil`);
      }

      return {
        id,
        name,
        description,
        triggers: triggers as string[],
      };
    },
  );

  cachedIndex = { skills };
  return filterIndex(cachedIndex, opts);
}

function filterIndex(index: SkillIndex, opts: LoadIndexOptions): SkillIndex {
  if (opts.includeDisabled) return index;
  return { skills: index.skills.filter((s) => !isSkillDisabled(s.id)) };
}

export async function searchSkills(query: string): Promise<SkillSearchMatch[]> {
  const { skills } = await loadIndex();
  const q = normalize(query);
  if (q.length === 0) return [];

  const queryTerms = q.split(/\s+/).filter(Boolean);

  const scored: SkillSearchMatch[] = skills.map((skill) => {
    const matchedTriggers: string[] = [];
    let score = 0;

    const haystacks: Array<{ weight: number; text: string }> = [
      { weight: 5, text: normalize(skill.id) },
      { weight: 4, text: normalize(skill.name) },
      { weight: 2, text: normalize(skill.description) },
    ];

    for (const trigger of skill.triggers) {
      const t = normalize(trigger);
      haystacks.push({ weight: 3, text: t });

      if (t === q || q.includes(t) || t.includes(q)) {
        score += 6;
        matchedTriggers.push(trigger);
      }
    }

    for (const term of queryTerms) {
      for (const h of haystacks) {
        if (h.text.includes(term)) score += h.weight;
      }
    }

    return {
      ...skill,
      score,
      matchedTriggers: Array.from(new Set(matchedTriggers)),
    };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * Skill id'sini dogrular ve SKILL.md yolunu cozer.
 * id formati ve path traversal kontrolleri burada; loadSkill ve probeSkill ayni kurallari kullanir.
 */
function resolveSkillFile(id: string): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('loadSkill: id bos olamaz');
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    throw new Error(`loadSkill: gecersiz skill id: "${id}"`);
  }

  const skillDir = resolve(skillsDir, id);
  if (!isWithinSkillsDir(skillDir)) {
    throw new Error(`loadSkill: path traversal engellendi: "${id}"`);
  }

  const skillFile = resolve(skillDir, 'SKILL.md');
  if (!isWithinSkillsDir(skillFile)) {
    throw new Error(`loadSkill: path traversal engellendi: "${id}"`);
  }
  return skillFile;
}

export async function loadSkill(
  id: string,
  onEvent?: UlaqEventHandler,
): Promise<LoadedSkill> {
  const skillFile = resolveSkillFile(id);
  if (isSkillDisabled(id)) {
    throw new Error(`loadSkill: "${id}" devre disi (skills.disabled)`);
  }

  const { skills } = await loadIndex();
  const entry = skills.find((s) => s.id === id);
  if (!entry) {
    throw new Error(`loadSkill: "${id}" indekste bulunamadi`);
  }

  try {
    const content = await readFile(skillFile, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) {
      throw new Error(`loadSkill: "${id}" SKILL.md cok buyuk (>${MAX_SKILL_FILE_BYTES} bayt)`);
    }

    const tokenEstimate = estimateTokens(content);

    const event: SkillLoadedEvent = {
      type: 'skill_loaded',
      skillId: id,
      tokenEstimate,
      timestamp: new Date().toISOString(),
    };

    onEvent?.(event);
    recordSkillLoaded(id);

    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      content,
      tokenEstimate,
      event,
    };
  } catch (err) {
    recordSkillLoadError(id, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/**
 * SKILL.md'yi okumadan yuklenebilirligini kontrol eder (id, path traversal, varlik, boyut).
 * Lazy yuklemeyi bozmaz; arayuz listesi satir hatasi icin kullanir.
 */
export function probeSkill(id: string): { path: string; error: string | null } {
  let skillFile: string;
  try {
    skillFile = resolveSkillFile(id);
  } catch (err) {
    return { path: '', error: err instanceof Error ? err.message : String(err) };
  }

  let size: number;
  try {
    size = statSync(skillFile).size;
  } catch {
    return { path: skillFile, error: 'SKILL.md bulunamadi' };
  }
  if (size > MAX_SKILL_FILE_BYTES) {
    return {
      path: skillFile,
      error: `SKILL.md cok buyuk (>${MAX_SKILL_FILE_BYTES} bayt)`,
    };
  }
  return { path: skillFile, error: null };
}

export async function searchSkillsWithEvent(
  query: string,
  onEvent?: UlaqEventHandler,
): Promise<SkillSearchMatch[]> {
  const results = await searchSkills(query);

  const event: SkillSearchEvent = {
    type: 'skill_search',
    query,
    resultCount: results.length,
    timestamp: new Date().toISOString(),
  };

  onEvent?.(event);
  return results;
}

export const SKILL_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'skill_search',
      description:
        'Search the lightweight skills index for skills relevant to the current task. Returns id, name, description and triggers only. Call this before skill_load when you are unsure which skill applies.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Natural language query or keyword describing the task (e.g. "review git diff", "safe terminal command").',
          },
          limit: {
            type: 'integer',
            description: 'Maximum number of results to return.',
            minimum: 1,
            maximum: 10,
            default: 5,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'skill_load',
      description:
        'Load the full SKILL.md content for a specific skill id returned by skill_search. Load a skill only when you actually need its instructions. Do not load all skills.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Exact skill id from skills/index.json (e.g. "git-diff-review").',
          },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
  },
] as const;

export async function dispatchSkillToolCall(
  name: 'skill_search' | 'skill_load',
  args: SkillSearchToolParams | SkillLoadToolParams,
  onEvent?: UlaqEventHandler,
): Promise<string> {
  if (name === 'skill_search') {
    const { query, limit } = args as SkillSearchToolParams;
    const results = await searchSkillsWithEvent(query, onEvent);
    const sliced = typeof limit === 'number' ? results.slice(0, limit) : results;
    return JSON.stringify(sliced);
  }

  const { id } = args as SkillLoadToolParams;
  const loaded = await loadSkill(id, onEvent);
  return JSON.stringify({
    id: loaded.id,
    name: loaded.name,
    description: loaded.description,
    tokenEstimate: loaded.tokenEstimate,
    content: loaded.content,
  });
}

export const SKILLS_SYSTEM_PROMPT = `## Dynamic Skills

You have access to a large library of skills that are NOT loaded into your context by default. Only a lightweight index is available.

Rules:
1. Before doing a task that may have a dedicated skill, call \`skill_search\` with a short keyword query (e.g. "git diff review", "safe shell command", "docs grounding").
2. If a result clearly matches the task, call \`skill_load\` with its exact \`id\` to read its full SKILL.md. Load only the skill(s) you need — never load all skills at once.
3. Follow the loaded skill's steps and output format exactly.
4. Do not fabricate a skill id. Only use ids returned by \`skill_search\` or present in the index.
5. Every \`skill_search\` and \`skill_load\` call is emitted to Ulaq's real-time tool log panel. Keep calls minimal and purposeful.`;
