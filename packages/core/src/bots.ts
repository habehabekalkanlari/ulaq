import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { ApprovalMode, UlaqConfig } from "./config";
import { MemoryStore } from "./memory";
import { loadRoles, type RoleDef } from "./roles";
import { allToolNames, isToolAllowedForBot, PROFILE_ONLY_TOOLS } from "./tools";

/** bot-avatars paketindeki 18 gövdenin tamamı. */
export const BOT_AVATAR_TYPES = [
  "clover",
  "flower",
  "triangle",
  "square",
  "blob",
  "ghost",
  "circle",
  "drop",
  "star",
  "droid",
  "mech",
  "alien",
  "hexagon",
  "cat",
  "cloud",
  "pill",
  "pebble",
  "puddle",
] as const;
export type BotAvatarKind = (typeof BOT_AVATAR_TYPES)[number];

/** bot-avatars yüzey seçenekleri: kürklü ve parlak dahil. */
export const BOT_AVATAR_SHADINGS = ["fabric", "plastic", "crisp", "smooth", "flat"] as const;
export type BotAvatarShading = (typeof BOT_AVATAR_SHADINGS)[number];

export interface BotProfile {
  id: string;
  name: string;
  avatar: BotAvatarKind;
  /** Kürk (fabric) ya da parlak (plastic) gibi yüzey. Eski profillerde fabric. */
  shading: BotAvatarShading;
  color: string;
  systemPrompt: string;
  /** Boş/null ise ana model kullanılır. */
  model: string | null;
  /** Boş dizi ise genel fallback zinciri kullanılır. */
  fallback: string[];
  /** Boş/null ise genel onay modu kullanılır. */
  approvalMode: ApprovalMode | null;
  enabled: boolean;
  /** Alt agent olarak çalışırken izinli tool'lar. */
  tools: string[];
  /** Codemode: salt-okunur tool'lar tek `exec_code` arkasında toplanır (varsayılan false). */
  codemode: boolean;
}

export interface BotProfileInput {
  id?: string;
  name: string;
  avatar?: string;
  shading?: string;
  color?: string;
  systemPrompt?: string;
  model?: string | null;
  fallback?: string[];
  approvalMode?: ApprovalMode | "" | null;
  enabled?: boolean;
  tools?: string[];
  codemode?: boolean;
}

export type BotProfilePatch = Partial<Omit<BotProfileInput, "id">>;

export const DEFAULT_BOT_ID = "ulaq";
const BOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const APPROVAL_MODES: ApprovalMode[] = ["ask", "auto", "deny"];
const SEED_MARKER = ".initialized";

const TR_MAP: Record<string, string> = {
  ç: "c",
  ğ: "g",
  ı: "i",
  ö: "o",
  ş: "s",
  ü: "u",
  Ç: "c",
  Ğ: "g",
  İ: "i",
  I: "i",
  Ö: "o",
  Ş: "s",
  Ü: "u",
};

export function slugifyBotId(name: string): string {
  const ascii = name
    .trim()
    .replace(/[çğıöşüÇĞİÖŞÜI]/g, (ch) => TR_MAP[ch] ?? ch)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const slug = ascii
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "bot";
}

export function isValidBotId(id: string): boolean {
  return BOT_ID_RE.test(id);
}

export function assertBotId(id: string): string {
  if (!isValidBotId(id)) {
    throw new Error(`Geçersiz bot id: "${id}". Küçük harf, rakam, - ve _ kullanın (en fazla 48 karakter).`);
  }
  return id;
}

export function botsRoot(home: string): string {
  return join(home, "bots");
}

export function botDir(home: string, id: string): string {
  return join(botsRoot(home), assertBotId(id));
}

export function botProfilePath(home: string, id: string): string {
  return join(botDir(home, id), "profile.yaml");
}

/**
 * Botun kendi hafıza klasörü. Ana ulaq botu mevcut ~/.ulaq/MEMORY.md ve
 * USER.md dosyalarını kullanmaya devam eder; diğer botlar ~/.ulaq/bots/<id>
 * altında izole edilir.
 */
export function botMemoryDir(home: string, id: string): string {
  assertBotId(id);
  return id === DEFAULT_BOT_ID ? home : botDir(home, id);
}

export function botMemoryStore(home: string, id: string): MemoryStore {
  return new MemoryStore(botMemoryDir(home, id));
}

function normalizeAvatar(value: unknown): BotAvatarKind {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (BOT_AVATAR_TYPES as readonly string[]).includes(raw)
    ? (raw as BotAvatarKind)
    : "droid";
}

/** Kürk varsayılan; bilinmeyen değer kürke düşer. */
function normalizeShading(value: unknown): BotAvatarShading {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (BOT_AVATAR_SHADINGS as readonly string[]).includes(raw)
    ? (raw as BotAvatarShading)
    : "fabric";
}

function normalizeColor(value: unknown, fallback = "#8b929c"): string {
  if (typeof value !== "string") return fallback;
  const color = value.trim();
  return COLOR_RE.test(color) ? color : fallback;
}

function normalizeApprovalMode(value: unknown): ApprovalMode | null {
  if (value === null || value === undefined || value === "") return null;
  return APPROVAL_MODES.includes(value as ApprovalMode) ? (value as ApprovalMode) : null;
}

function normalizeTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .map((x) => String(x ?? "").trim())
        .filter((x) => x.length > 0),
    ),
  ];
}

function normalizeFallback(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .map((x) => String(x ?? "").trim())
        .filter((x) => x.length > 0),
    ),
  ];
}

const BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_snapshot",
  "browser_screenshot",
];

const DEFAULT_ROLE_TOOLS: Record<string, string[]> = {
  kodcu: ["read_file", "write_file", "list_files", "terminal", "skill_view", ...BROWSER_TOOL_NAMES],
  elestirmen: ["read_file", "list_files", "web_search", "skill_view"],
  arastirmaci: [
    "web_search",
    "read_file",
    "list_files",
    "skill_view",
    "agent_reach",
    ...BROWSER_TOOL_NAMES,
  ],
  testci: ["read_file", "write_file", "list_files", "terminal", "skill_view"],
  "hata-avcisi": ["read_file", "list_files", "web_search", "skill_view"],
};

const DEFAULT_BOT_SPECS: Array<{
  id: string;
  name: string;
  avatar: BotAvatarKind;
  shading: BotAvatarShading;
  color: string;
}> = [
  { id: "ulaq", name: "Ulaq", avatar: "droid", shading: "plastic", color: "#e5484d" },
  { id: "kodcu", name: "Kodcu", avatar: "mech", shading: "plastic", color: "#c9ccd1" },
  { id: "elestirmen", name: "Eleştirmen", avatar: "alien", shading: "fabric", color: "#a1a7b0" },
  { id: "arastirmaci", name: "Araştırmacı", avatar: "cat", shading: "fabric", color: "#8b929c" },
  { id: "testci", name: "Testçi", avatar: "hexagon", shading: "crisp", color: "#b6bac2" },
  { id: "hata-avcisi", name: "Hata Avcısı", avatar: "ghost", shading: "fabric", color: "#9aa0aa" },
];

function profileToYaml(profile: BotProfile): string {
  return stringify({
    id: profile.id,
    name: profile.name,
    avatar: profile.avatar,
    shading: profile.shading,
    color: profile.color,
    systemPrompt: profile.systemPrompt,
    model: profile.model ?? "",
    fallback: profile.fallback,
    approvalMode: profile.approvalMode ?? "",
    enabled: profile.enabled,
    tools: profile.tools,
    codemode: profile.codemode,
  });
}

function writeProfile(home: string, profile: BotProfile): void {
  const dir = botDir(home, profile.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(botProfilePath(home, profile.id), profileToYaml(profile));
}

function parseProfile(home: string, id: string): BotProfile | null {
  const file = botProfilePath(home, id);
  if (!existsSync(file)) return null;
  let raw: any;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rawId = typeof raw.id === "string" ? raw.id.trim() : id;
  if (!isValidBotId(rawId)) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : rawId;
  const rawModel = typeof raw.model === "string" ? raw.model.trim() : "";
  const rawApproval = raw.approvalMode ?? raw.approval_mode;
  const rawPrompt = raw.systemPrompt ?? raw.system_prompt;
  return {
    id: rawId,
    name,
    avatar: normalizeAvatar(raw.avatar),
    shading: normalizeShading(raw.shading),
    color: normalizeColor(raw.color),
    systemPrompt: typeof rawPrompt === "string" ? rawPrompt.trim() : "",
    model: rawModel || null,
    fallback: normalizeFallback(raw.fallback),
    approvalMode: normalizeApprovalMode(rawApproval),
    enabled: raw.enabled !== false,
    tools: normalizeTools(raw.tools),
    // Eski profillerde alan yok: kapalı sayılır. Yalnızca gerçek `true` açar.
    codemode: raw.codemode === true,
  };
}

function rolePrompt(role: RoleDef | undefined, id: string): string {
  return role?.systemPrompt?.trim() || `You are the "${id}" bot.`;
}

/** Varsayılan profilleri ilk açılışta oluşturur; silinen profiller geri gelmez. */
export function ensureDefaultBots(config: Pick<UlaqConfig, "home" | "cwd">): void {
  const root = botsRoot(config.home);
  mkdirSync(root, { recursive: true });
  const marker = join(root, SEED_MARKER);
  if (existsSync(marker)) return;

  const roles = new Map(loadRoles(config).map((r) => [r.name, r]));
  for (const spec of DEFAULT_BOT_SPECS) {
    if (existsSync(botProfilePath(config.home, spec.id))) continue;
    const role = roles.get(spec.id);
    const tools =
      spec.id === DEFAULT_BOT_ID
        ? ["*"]
        : [
            ...new Set([
              ...(role?.tools?.length ? role.tools : DEFAULT_ROLE_TOOLS[spec.id] ?? []),
              "memory",
            ]),
          ];
    writeProfile(config.home, {
      id: spec.id,
      name: spec.name,
      avatar: spec.avatar,
      shading: spec.shading,
      color: spec.color,
      systemPrompt:
        spec.id === DEFAULT_BOT_ID
          ? "You are Ulaq, the main assistant. Be helpful, direct, and careful with actions that change the system. Reply in the language the user writes in."
          : rolePrompt(role, spec.id),
      model: null,
      fallback: [],
      approvalMode: null,
      enabled: true,
      tools,
      codemode: false,
    });
  }
  writeFileSync(marker, "1\n");
}

/** Tüm bot profillerini okur; ilk açılışta varsayılanları oluşturur. */
export function listBots(config: Pick<UlaqConfig, "home" | "cwd">): BotProfile[] {
  ensureDefaultBots(config);
  const root = botsRoot(config.home);
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidBotId(e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const bots = dirs
    .map((id) => parseProfile(config.home, id))
    .filter((p): p is BotProfile => Boolean(p));
  const order = new Map(DEFAULT_BOT_SPECS.map((s, i) => [s.id, i]));
  bots.sort((a, b) => {
    const ai = order.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const bi = order.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name, "tr");
  });
  return bots;
}

export function getBot(
  config: Pick<UlaqConfig, "home" | "cwd">,
  id: string,
): BotProfile | undefined {
  const clean = String(id ?? "").trim();
  if (!isValidBotId(clean)) return undefined;
  ensureDefaultBots(config);
  return parseProfile(config.home, clean) ?? undefined;
}

function validateProfileFields(
  input: Partial<BotProfileInput>,
  base?: BotProfile,
  botId?: string,
): {
  name: string;
  avatar: BotAvatarKind;
  shading: BotAvatarShading;
  color: string;
  systemPrompt: string;
  model: string | null;
  fallback: string[];
  approvalMode: ApprovalMode | null;
  enabled: boolean;
  tools: string[];
  codemode: boolean;
} {
  const nameRaw = input.name !== undefined ? input.name : base?.name;
  const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
  if (!name) throw new Error("Bot adı boş olamaz.");

  if (input.avatar !== undefined) {
    const avatar = String(input.avatar).trim().toLowerCase();
    if (!(BOT_AVATAR_TYPES as readonly string[]).includes(avatar)) {
      throw new Error(
        `Geçersiz avatar: "${input.avatar}". Seçenekler: ${BOT_AVATAR_TYPES.join(", ")}`,
      );
    }
  }

  if (input.shading !== undefined) {
    const shading = String(input.shading).trim().toLowerCase();
    if (!(BOT_AVATAR_SHADINGS as readonly string[]).includes(shading)) {
      throw new Error(
        `Geçersiz yüzey: "${input.shading}". Seçenekler: ${BOT_AVATAR_SHADINGS.join(", ")}`,
      );
    }
  }

  if (input.color !== undefined) {
    const color = typeof input.color === "string" ? input.color.trim() : "";
    if (!COLOR_RE.test(color)) {
      throw new Error("Renk #rgb veya #rrggbb biçiminde hex renk olmalı.");
    }
  }

  if (input.approvalMode !== undefined && input.approvalMode !== null && input.approvalMode !== "") {
    if (!APPROVAL_MODES.includes(input.approvalMode as ApprovalMode)) {
      throw new Error("Onay modu ask, auto veya deny olmalı.");
    }
  }

  const rawModel = input.model !== undefined ? input.model : base?.model;
  const model = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : null;
  const fallback =
    input.fallback !== undefined
      ? normalizeFallback(input.fallback)
      : [...(base?.fallback ?? [])];
  const systemPrompt =
    input.systemPrompt !== undefined
      ? String(input.systemPrompt ?? "").trim()
      : (base?.systemPrompt ?? "");
  const enabled =
    input.enabled !== undefined ? Boolean(input.enabled) : (base?.enabled ?? true);
  const tools =
    input.tools !== undefined
      ? normalizeTools(input.tools)
      : base?.tools?.length
        ? [...base.tools]
        : [
            "read_file",
            "write_file",
            "list_files",
            "web_search",
            "terminal",
            "skill_view",
            "memory",
          ];

  // Bilinmeyen tool adı reddedilsin.
  const knownTools = new Set(allToolNames());
  const unknownTools = tools.filter((t) => !knownTools.has(t) && !/^mcp_[a-z0-9_-]+$/i.test(t));
  if (unknownTools.length > 0) {
    throw new Error(`Bilinmeyen tool: ${unknownTools.join(", ")}. Mevcut tool'lar: ${allToolNames().join(", ")}`);
  }

  // Profil-only tool'lar yalnızca izinli bot(lar)a atanabilir (ör. agent_reach -> arastirmaci).
  const effectiveId = botId ?? base?.id ?? "";
  const disallowed = tools.filter(
    (t) => Object.hasOwn(PROFILE_ONLY_TOOLS, t) && !isToolAllowedForBot(t, effectiveId),
  );
  if (disallowed.length > 0) {
    const detail = disallowed
      .map((t) => `${t} (yalnızca: ${PROFILE_ONLY_TOOLS[t].join(", ")})`)
      .join(", ");
    throw new Error(`Bu tool bu bota atanamaz: ${detail}`);
  }

  return {
    name,
    avatar: input.avatar !== undefined ? normalizeAvatar(input.avatar) : (base?.avatar ?? "droid"),
    shading:
      input.shading !== undefined
        ? normalizeShading(input.shading)
        : (base?.shading ?? "fabric"),
    color: input.color !== undefined ? String(input.color).trim() : (base?.color ?? "#8b929c"),
    systemPrompt,
    model,
    fallback,
    approvalMode:
      input.approvalMode !== undefined
        ? normalizeApprovalMode(input.approvalMode)
        : (base?.approvalMode ?? null),
    enabled,
    tools,
    codemode: input.codemode !== undefined ? input.codemode === true : (base?.codemode ?? false),
  };
}

export function createBot(
  config: Pick<UlaqConfig, "home" | "cwd">,
  input: BotProfileInput,
): BotProfile {
  ensureDefaultBots(config);
  if (!input || typeof input !== "object") throw new Error("Geçersiz bot profili.");
  const explicitId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : "";
  const id = explicitId || slugifyBotId(String(input.name ?? ""));
  assertBotId(id);
  if (getBot(config, id)) throw new Error(`Bu bot id zaten var: ${id}`);
  const fields = validateProfileFields(input, undefined, id);
  const profile: BotProfile = { id, ...fields };
  writeProfile(config.home, profile);
  return profile;
}

export function updateBot(
  config: Pick<UlaqConfig, "home" | "cwd">,
  id: string,
  patch: BotProfilePatch,
): BotProfile {
  assertBotId(id);
  const existing = getBot(config, id);
  if (!existing) throw new Error(`Bot bulunamadı: ${id}`);
  if (!patch || typeof patch !== "object") throw new Error("Geçersiz bot güncellemesi.");
  const fields = validateProfileFields(patch, existing, id);
  const profile: BotProfile = { ...existing, ...fields, id };
  writeProfile(config.home, profile);
  return profile;
}

export function deleteBot(
  config: Pick<UlaqConfig, "home" | "cwd">,
  id: string,
): boolean {
  assertBotId(id);
  if (id === DEFAULT_BOT_ID) {
    throw new Error("Varsayılan ulaq botu silinemez.");
  }
  const existing = getBot(config, id);
  if (!existing) return false;
  rmSync(botDir(config.home, id), { recursive: true, force: true });
  return true;
}
