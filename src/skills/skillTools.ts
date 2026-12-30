import {
  loadIndex,
  loadSkill,
  searchSkillsWithEvent,
  SKILLS_SYSTEM_PROMPT,
  type UlaqEventHandler,
} from './skillLoader';

export interface SkillToolResult {
  output: string;
  isError: boolean;
  summary: string;
}

export type SkillToolName = 'skill_search' | 'skill_load';

function errResult(message: string, summary?: string): SkillToolResult {
  return {
    output: JSON.stringify({ error: message }),
    isError: true,
    summary: summary ?? message,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function readLimit(args: Record<string, unknown>): number {
  const v = args.limit;
  if (typeof v !== 'number' || !Number.isFinite(v)) return 5;
  return Math.min(10, Math.max(1, Math.trunc(v)));
}

/**
 * LLM'den gelen skill_search / skill_load tool call'larını yönlendirir.
 * Hatalar (bilinmeyen id, path traversal, geçersiz argüman) LLM'e
 * anlaşılır bir `{ "error": "..." }` tool sonucu olarak döner.
 *
 * Not: `emitEvent` başarılı çağrılarda skillLoader tarafından tetiklenir
 * (skill_search ve skill_loaded olayları).
 */
export async function executeSkillTool(
  name: string,
  args: unknown,
  emitEvent?: UlaqEventHandler,
): Promise<SkillToolResult> {
  if (!isRecord(args)) {
    return errResult(`${name}: gecersiz arguman (nesne bekleniyordu)`);
  }

  if (name === 'skill_search') {
    const query = readString(args, 'query');
    if (!query) return errResult('skill_search: "query" alani zorunlu');

    try {
      const limit = readLimit(args);
      const results = await searchSkillsWithEvent(query, emitEvent);
      const sliced = results.slice(0, limit).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        triggers: s.triggers,
        score: s.score,
      }));

      if (sliced.length === 0) {
        return {
          output: JSON.stringify({ query, results: [], note: 'Eslesen skill yok.' }),
          isError: false,
          summary: `skill_search: 0 sonuc (${query})`,
        };
      }

      return {
        output: JSON.stringify({ query, results: sliced }),
        isError: false,
        summary: `skill_search: ${sliced.length} sonuc -> ${sliced.map((s) => s.id).join(', ')}`,
      };
    } catch (err: unknown) {
      return errResult(
        err instanceof Error ? err.message : 'skill_search: bilinmeyen hata',
      );
    }
  }

  if (name === 'skill_load') {
    const id = readString(args, 'id');
    if (!id) return errResult('skill_load: "id" alani zorunlu');

    try {
      const loaded = await loadSkill(id, emitEvent);
      return {
        output: JSON.stringify({
          id: loaded.id,
          name: loaded.name,
          description: loaded.description,
          tokenEstimate: loaded.tokenEstimate,
          content: loaded.content,
        }),
        isError: false,
        summary: `skill_load: "${loaded.id}" yuklendi (~${loaded.tokenEstimate} token)`,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'skill_load: bilinmeyen hata';
      return errResult(message);
    }
  }

  return errResult(`bilinmeyen skill tool: "${name}"`);
}

/**
 * Uygulama acilirken skills/index.json ozetini sistem promptunun sonuna eklenir.
 * Minimal ve token tasarruflu: her skill icin tek satir.
 * Hata durumunda temel talimat blogu LLM'e yine de verilir, index satiri eklenmez.
 */
export async function buildSkillsSystemPrompt(): Promise<string> {
  try {
    const { skills } = await loadIndex();
    const lines = skills.map(
      (s) => `- ${s.id}: ${s.description} (triggers: ${s.triggers.join(', ')})`,
    );
    return `${SKILLS_SYSTEM_PROMPT}\n\nAvailable skills:\n${lines.join('\n')}`;
  } catch {
    return SKILLS_SYSTEM_PROMPT;
  }
}
