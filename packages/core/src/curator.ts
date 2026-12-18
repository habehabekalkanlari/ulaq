import { mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { logError } from "./log";
import { scanSkills } from "./skills";

export interface SkillUsageEntry {
  count: number;
  lastUsed: number;
}

/** Skill kullanımlarını ~/.ulaq/skill-usage.json içinde sayaç olarak tutar. */
export class SkillUsageStore {
  constructor(public readonly file: string) {}

  private read(): Record<string, SkillUsageEntry> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, SkillUsageEntry>;
      }
    } catch {
      /* dosya yok / bozuk */
    }
    return {};
  }

  private write(data: Record<string, SkillUsageEntry>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(data, null, 2) + "\n");
  }

  get(skillPath: string): SkillUsageEntry | undefined {
    return this.read()[skillPath];
  }

  snapshot(): Record<string, SkillUsageEntry> {
    return this.read();
  }

  recordUse(skill: { path: string; name: string }, now = Date.now()): SkillUsageEntry {
    const data = this.read();
    const cur = data[skill.path] ?? { count: 0, lastUsed: now };
    cur.count += 1;
    cur.lastUsed = now;
    data[skill.path] = cur;
    this.write(data);
    return cur;
  }
}

export interface CuratorResult {
  archived: Array<{ name: string; from: string; to: string }>;
}

export interface CuratorOptions {
  maxIdleDays?: number;
  now?: number;
}

/** Yalnızca global skills klasöründeki eski skill'leri .archive/ altına taşır. */
export function runCuratorSync(
  home: string,
  skillsRoot: string,
  usage: SkillUsageStore,
  opts: CuratorOptions = {},
): CuratorResult {
  const skills = scanSkills([skillsRoot]);
  const maxIdleMs = (opts.maxIdleDays ?? 30) * 24 * 60 * 60 * 1000;
  const now = opts.now ?? Date.now();
  const archived: CuratorResult["archived"] = [];

  for (const skill of skills) {
    const record = usage.get(skill.path);
    let mtime: number;
    try {
      mtime = statSync(skill.path).mtimeMs;
    } catch {
      mtime = 0;
    }
    const lastActivity = Math.max(mtime, record?.lastUsed ?? 0);
    if (lastActivity === 0) continue;
    if (now - lastActivity <= maxIdleMs) continue;
    const rel = relative(skillsRoot, skill.path);
    const to = join(skillsRoot, ".archive", rel);
    try {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(skill.path, to);
      archived.push({ name: skill.name, from: skill.path, to });
    } catch (err) {
      logError(home, "curator", `archive failed for ${skill.path}: ${(err as Error).message}`);
    }
  }
  return { archived };
}

export function runCurator(
  home: string,
  usage: SkillUsageStore,
  opts: CuratorOptions = {},
): CuratorResult {
  return runCuratorSync(home, join(home, "skills"), usage, opts);
}
