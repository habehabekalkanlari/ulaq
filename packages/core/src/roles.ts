import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { UlaqConfig } from "./config";
import { parseFrontmatter } from "./skills";

export interface RoleDef {
  name: string;
  description: string;
  /** İzinli tool adları; "*" tüm temel tool'lar anlamına gelir. */
  tools: string[];
  systemPrompt: string;
  path: string;
}

/** Paket içindeki varsayılan roller (repo kökü/skills/roles). */
export function bundledRolesDir(): string {
  return resolve(import.meta.dir, "../../../skills/roles");
}

/** Rol tanımlarının aranacağı klasörler: ~/.ulaq, proje, paket varsayılanları. */
export function roleDirs(config: Pick<UlaqConfig, "home" | "cwd">): string[] {
  return [
    process.env.ULAQ_ROLES_DIR ? resolve(process.env.ULAQ_ROLES_DIR) : join(config.home, "skills", "roles"),
    join(config.cwd, "skills", "roles"),
    bundledRolesDir(),
  ];
}

function parseTools(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Rolleri klasörlerden yükler; aynı isimde ilk bulunan (kullanıcı tanımı) kazanır. */
export function loadRoles(config: Pick<UlaqConfig, "home" | "cwd">): RoleDef[] {
  const roles: RoleDef[] = [];
  const seen = new Set<string>();
  for (const dir of roleDirs(config)) {
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith(".md"))
        .sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const full = join(dir, file);
      let raw: string;
      try {
        raw = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const { data, body } = parseFrontmatter(raw);
      const name = (data.name || basename(file, ".md")).trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      roles.push({
        name,
        description: (data.description || "").trim() || "Rol açıklaması yok",
        tools: parseTools(data.tools),
        systemPrompt: body.trim() || `You are the "${name}" subagent.`,
        path: full,
      });
    }
  }
  return roles;
}

export function getRole(config: Pick<UlaqConfig, "home" | "cwd">, name: string): RoleDef | undefined {
  return loadRoles(config).find((r) => r.name === name.trim());
}

export function formatRoleList(roles: RoleDef[]): string {
  return roles.map((r) => `${r.name} (${r.tools.join(", ") || "araçsız"})`).join("; ");
}
