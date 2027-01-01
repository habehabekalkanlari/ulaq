import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ToolDef, ToolResult } from "./types";
import { isSkillDisabled } from "./skills/skillState";

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  body: string;
}

export interface SkillIndexEntry {
  name: string;
  description: string;
  path: string;
}

export function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
  const data: Record<string, string> = {};
  const text = raw.replace(/^\uFEFF/, "");
  if (!/^---\s*\r?\n/.test(text)) return { data, body: text.trim() };
  const endMatch = /\r?\n---\s*(?:\r?\n|$)/.exec(text.slice(3));
  if (!endMatch) return { data, body: text.trim() };
  const headerEnd = 3 + endMatch.index;
  const header = text.slice(3, headerEnd);
  const body = text.slice(headerEnd + endMatch[0].length).trim();

  for (const line of header.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    data[m[1].toLowerCase()] = value;
  }
  return { data, body };
}

function walkMarkdown(dir: string, out: string[], depth = 0): void {
  if (depth > 4) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  // önce o seviyedeki dosyalar, sonra alt klasörler (deterministik sıra)
  for (const e of entries) {
    if (e.name.startsWith(".") || !e.isFile()) continue;
    if (e.name.toLowerCase().endsWith(".md")) out.push(join(dir, e.name));
  }
  for (const e of entries) {
    if (e.name.startsWith(".") || !e.isDirectory()) continue;
    walkMarkdown(join(dir, e.name), out, depth + 1);
  }
}

/**
 * Skill config'de kapalı mı? İsimle eşleşir; index'teki skill'ler <skills>/<id>/SKILL.md
 * altında olduğundan frontmatter adı id'den farklıysa klasör adına da bakılır.
 */
export function isSkillEntryDisabled(entry: { name: string; path: string }): boolean {
  if (isSkillDisabled(entry.name)) return true;
  return basename(entry.path) === "SKILL.md" && isSkillDisabled(basename(dirname(entry.path)));
}

export interface ScanSkillsOptions {
  /** true ise kapalı skill'ler de döner (arayüz listesi ve aç/kapat için); varsayılan false. */
  includeDisabled?: boolean;
}

/**
 * Verilen klasörlerdeki tüm .md skill dosyalarını tarar. Aynı isimde ilk bulunan kazanır.
 * Config'de kapalı (skills.disabled) skill'ler varsayılan olarak döndürülmez; böylece
 * sistem promptu index'ine ve skill_view tool'una girmez.
 */
export function scanSkills(dirs: string[], opts: ScanSkillsOptions = {}): SkillEntry[] {
  const skills: SkillEntry[] = [];
  const seen = new Set<string>();
  const files: string[] = [];
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    walkMarkdown(dir, files);
  }
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const { data, body } = parseFrontmatter(raw);
    const name = (data.name || basename(file, ".md")).trim();
    if (!name || seen.has(name)) continue;
    if (!opts.includeDisabled && isSkillEntryDisabled({ name, path: file })) continue;
    seen.add(name);
    skills.push({
      name,
      description: (data.description || "").trim() || "Açıklama yok",
      path: file,
      body,
    });
  }
  return skills;
}

export function skillIndex(skills: SkillEntry[]): SkillIndexEntry[] {
  return skills.map(({ name, description, path }) => ({ name, description, path }));
}

/** skill_view tool: önce sadece ad+açıklama görünür, tam metin bu tool ile açılır. */
export function createSkillViewTool(
  skills: SkillEntry[],
  onUse?: (skill: SkillEntry) => void,
): ToolDef {
  const byName = new Map(skills.map((s) => [s.name, s]));
  return {
    name: "skill_view",
    readOnly: true,
    description:
      "Bir skill'in tam talimat metnini açar. Sistem promptunda yalnızca skill adları ve kısa açıklamaları bulunur; " +
      "bir skill'i kullanmadan önce bu tool ile tam içeriğini okuyun.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill adı (sistem promptundaki listeden)" },
      },
      required: ["name"],
    },
    async execute(args): Promise<ToolResult> {
      const name = String(args.name ?? "").trim();
      const skill = byName.get(name);
      if (!skill) {
        const available = skills.map((s) => s.name).join(", ") || "(hiç skill yok)";
        return {
          output: `Skill bulunamadı: "${name}". Mevcut skill'ler: ${available}`,
          isError: true,
          summary: `skill bulunamadı: ${name}`,
        };
      }
      onUse?.(skill);
      return {
        output: `# Skill: ${skill.name}\n\n${skill.body}`,
        summary: `${skill.name} skill'i açıldı`,
      };
    },
  };
}
