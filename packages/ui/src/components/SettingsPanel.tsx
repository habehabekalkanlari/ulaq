import { useEffect, useRef, useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { api } from "../api";
import SkillsPanel from "./SkillsPanel";
import type {
  ApprovalMode,
  BotAddition,
  BotLesson,
  BotProfileInfo,
  SuggestionKind,
  BotProfileInput,
  BotProfileUpdate,
  ConfigUpdate,
  CronJobInfo,
  CronRunResultInfo,
  McpServerUpdate,
  MemoryData,
  ModelTestInput,
  ModelTestResult,
  ModelUpdate,
  ServerConfig,
  SkillInfo,
  SkillListItem,
  SkillsListResponse,
} from "../types";
import {
  AgentAvatar,
  AVATAR_SHADINGS,
  avatarShadingFor,
  avatarTypeForProfile,
} from "./effects";

export interface SettingsPanelProps {
  config: ServerConfig;
  open: boolean;
  onClose(): void;
  onSave(patch: ConfigUpdate): Promise<ServerConfig | void>;
  testModel?: (input: ModelTestInput) => Promise<ModelTestResult>;
  getMemory?: () => Promise<MemoryData>;
  saveMemory?: (patch: { memory?: string; user?: string }) => Promise<MemoryData>;
  listSkills?: () => Promise<SkillInfo[]>;
  saveSkill?: (name: string, content: string) => Promise<SkillInfo>;
  /** Skill listesi paneli (Skill'ler sekmesi): liste + aç/kapat. */
  getSkills?: () => Promise<SkillsListResponse>;
  setSkillEnabled?: (id: string, enabled: boolean) => Promise<SkillListItem>;
  listCron?: () => Promise<CronJobInfo[]>;
  deleteCron?: (id: string) => Promise<void>;
  runCron?: (id: string) => Promise<{ job: CronJobInfo; result: CronRunResultInfo }>;
  listBots?: () => Promise<BotProfileInfo[]>;
  createBot?: (input: BotProfileInput) => Promise<BotProfileInfo>;
  updateBot?: (id: string, patch: BotProfileUpdate) => Promise<BotProfileInfo>;
  deleteBot?: (id: string) => Promise<void>;
  listBotLessons?: (id: string) => Promise<BotLesson[]>;
  deleteBotLesson?: (botId: string, lessonId: number) => Promise<void>;
  listBotAdditions?: (
    id: string,
  ) => Promise<{ additions: BotAddition[]; limit: number; full: boolean }>;
  deleteBotAddition?: (botId: string, additionId: number) => Promise<void>;
  onBotsChange?: (bots: BotProfileInfo[]) => void;
  /** Panel açıldığında gösterilecek sekme (varsayılan: general). */
  initialTab?: string;
}

const TABS = [
  { id: "general", label: "Genel" },
  { id: "bots", label: "Botlar" },
  { id: "models", label: "Modeller" },
  { id: "agent", label: "Agent" },
  { id: "mcp", label: "MCP" },
  { id: "skills", label: "Skill'ler" },
  { id: "memory", label: "Hafıza" },
  { id: "scheduled", label: "Zamanlanmış" },
  { id: "gateway", label: "Gateway" },
] as const;

const BOT_AVATARS: Array<{ value: BotProfileInfo["avatar"]; label: string }> = [
  { value: "clover", label: "Clover" },
  { value: "flower", label: "Flower" },
  { value: "triangle", label: "Triangle" },
  { value: "square", label: "Square" },
  { value: "blob", label: "Blob" },
  { value: "ghost", label: "Ghost" },
  { value: "circle", label: "Circle" },
  { value: "drop", label: "Drop" },
  { value: "star", label: "Star" },
  { value: "droid", label: "Droid" },
  { value: "mech", label: "Mech" },
  { value: "alien", label: "Alien" },
  { value: "hexagon", label: "Hexagon" },
  { value: "cat", label: "Cat" },
  { value: "cloud", label: "Cloud" },
  { value: "pill", label: "Pill" },
  { value: "pebble", label: "Pebble" },
  { value: "puddle", label: "Puddle" },
];

/** Renk seçicide hazır gelen tonlar; kırmızı vurgu önce. */
const BOT_COLOR_PRESETS = [
  "#e5484d",
  "#f76808",
  "#f5b041",
  "#8fbf4d",
  "#4bb3a5",
  "#4a8fe0",
  "#8b6ae0",
  "#d16aa8",
  "#c9ccd1",
  "#8b929c",
];

const SUGGESTION_KIND_LABELS: Record<SuggestionKind, string> = {
  system_prompt: "Sistem promptu",
  rule: "Kural",
  tool_description: "Araç açıklaması",
};

const BOT_APPROVAL_LABEL: Record<ApprovalMode, string> = {
  ask: "Soru sor",
  auto: "Otomatik onayla",
  deny: "Reddet",
};

const ALL_TOOLS = [
  "read_file",
  "write_file",
  "list_files",
  "terminal",
  "web_search",
  "memory",
  "skill_view",
  "cron",
  "settings",
  "delegate_task",
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_screenshot",
] as const;

interface BotDraft {
  name: string;
  avatar: BotProfileInfo["avatar"];
  shading: NonNullable<BotProfileInfo["shading"]>;
  color: string;
  systemPrompt: string;
  model: string;
  fallbackText: string;
  approvalMode: "" | ApprovalMode;
  enabled: boolean;
  toolsText: string;
}

function emptyBotDraft(): BotDraft {
  return {
    name: "",
    avatar: "droid",
    shading: "fabric",
    color: "#8b929c",
    systemPrompt: "",
    model: "",
    fallbackText: "",
    approvalMode: "",
    enabled: true,
    toolsText: "",
  };
}

type TabId = (typeof TABS)[number]["id"];

interface ModelDraft {
  id: string;
  label: string;
  base_url: string;
  model: string;
  apiKeyEnv: string;
  apiKeyConfigured: boolean;
  isNew?: boolean;
}

interface McpDraft {
  name: string;
  command: string;
  argsText: string;
  cwd: string;
  envKeys: string[];
}

function parseArgsText(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch {
      /* boşlukla ayrılmış gibi dene */
    }
  }
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed))) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function serializeModels(models: ModelDraft[]) {
  return JSON.stringify(
    models.map((m) => ({
      id: m.id.trim(),
      label: m.label.trim(),
      base_url: m.base_url.trim().replace(/\/+$/, ""),
      model: m.model.trim(),
      apiKeyEnv: m.apiKeyEnv.trim(),
    })),
  );
}

function serializeMcp(servers: McpDraft[]) {
  return JSON.stringify(
    servers.map((s) => ({
      name: s.name.trim(),
      command: s.command.trim(),
      args: parseArgsText(s.argsText),
      cwd: s.cwd.trim(),
    })),
  );
}

function parseAllowedUsers(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function formatTime(value?: number): string {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleString("tr-TR");
  } catch {
    return String(value);
  }
}

interface Snapshot {
  baseUrl: string;
  apiKeyEnv: string;
  port: number;
  model: string;
  fallback: string[];
  contextLimit: number;
  compactionThreshold: number;
  learning: boolean;
  searchUrl: string;
  browser: "none" | "cloakbrowser";
  browserHeadless: boolean;
  browserScreenshotEnabled: boolean;
  maxTurns: number;
  subagentMaxTurns: number;
  terminalTimeoutMs: number;
  approvalMode: ApprovalMode;
  models: string;
  mcp: string;
  telegramTokenEnv: string;
  telegramAllowedUsers: string;
}

export default function SettingsPanel({
  config,
  open,
  onClose,
  onSave,
  testModel = api.testModel,
  getMemory = api.getMemory,
  saveMemory = api.saveMemory,
  listSkills = api.listSkills,
  saveSkill = api.saveSkill,
  getSkills = api.getSkills,
  setSkillEnabled = api.setSkillEnabled,
  listCron = api.listCron,
  deleteCron = api.deleteCron,
  runCron = api.runCron,
  listBots = api.listBots,
  createBot = api.createBot,
  updateBot = api.updateBot,
  deleteBot = api.deleteBot,
  listBotLessons = api.listBotLessons,
  deleteBotLesson = api.deleteBotLesson,
  listBotAdditions = api.listBotAdditions,
  deleteBotAddition = api.deleteBotAddition,
  onBotsChange,
  initialTab,
}: SettingsPanelProps) {
  const [tab, setTab] = useState<TabId>("general");

  // Genel
  const [baseUrl, setBaseUrl] = useState(config.baseUrl ?? "");
  const [apiKeyEnv, setApiKeyEnv] = useState(config.apiKeyEnv ?? "");
  const [port, setPort] = useState("4317");
  const [model, setModel] = useState(config.defaultModel);
  const [fallback, setFallback] = useState<string[]>([]);
  const [contextLimit, setContextLimit] = useState("8192");
  const [compactionThreshold, setCompactionThreshold] = useState("0.75");
  const [learning, setLearning] = useState(true);

  // Agent
  const [maxTurns, setMaxTurns] = useState("25");
  const [subagentMaxTurns, setSubagentMaxTurns] = useState("15");
  const [terminalTimeoutMs, setTerminalTimeoutMs] = useState("30000");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("ask");
  const [searchUrl, setSearchUrl] = useState("");
  const [browser, setBrowser] = useState<"none" | "cloakbrowser">("none");
  const [browserHeadless, setBrowserHeadless] = useState(false);
  const [browserScreenshotEnabled, setBrowserScreenshotEnabled] = useState(true);

  // Modeller
  const [models, setModels] = useState<ModelDraft[]>([]);
  const [newModel, setNewModel] = useState({
    id: "",
    label: "",
    base_url: "",
    model: "",
    apiKeyEnv: "",
  });
  const [modelTestResults, setModelTestResults] = useState<Record<string, string>>({});
  const [testingId, setTestingId] = useState<string | null>(null);

  // MCP
  const [mcpServers, setMcpServers] = useState<McpDraft[]>([]);
  const [newMcp, setNewMcp] = useState({ name: "", command: "", args: "", cwd: "" });

  // Gateway
  const [telegramTokenEnv, setTelegramTokenEnv] = useState("");
  const [telegramAllowedUsers, setTelegramAllowedUsers] = useState("");

  // Hafıza
  const [memoryText, setMemoryText] = useState("");
  const [userText, setUserText] = useState("");
  const [memoryLimits, setMemoryLimits] = useState(config.memoryLimits);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null);
  const [skillContent, setSkillContent] = useState("");
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryStatus, setMemoryStatus] = useState<string | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [skillStatus, setSkillStatus] = useState<string | null>(null);
  const [skillError, setSkillError] = useState<string | null>(null);

  // Zamanlanmış
  const [cronJobs, setCronJobs] = useState<CronJobInfo[]>([]);
  const [cronLoading, setCronLoading] = useState(false);
  const [cronStatus, setCronStatus] = useState<string | null>(null);
  const [cronError, setCronError] = useState<string | null>(null);
  const [cronRunning, setCronRunning] = useState<Record<string, boolean>>({});

  // Botlar
  const [bots, setBots] = useState<BotProfileInfo[]>([]);
  const [botsLoading, setBotsLoading] = useState(false);
  const [botsSaving, setBotsSaving] = useState(false);
  const [botsStatus, setBotsStatus] = useState<string | null>(null);
  const [botsError, setBotsError] = useState<string | null>(null);
  const [editingBotId, setEditingBotId] = useState<string | null>(null);
  const [botDraft, setBotDraft] = useState<BotDraft>(emptyBotDraft);
  const [botLessons, setBotLessons] = useState<Record<string, BotLesson[]>>({});
  const [botAdditions, setBotAdditions] = useState<Record<string, BotAddition[]>>({});
  const [botAdditionsLimit, setBotAdditionsLimit] = useState<Record<string, number>>({});

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshotRef = useRef<Snapshot | null>(null);

  const makeSnapshot = (source: ServerConfig = config): Snapshot => ({
    baseUrl: (source.baseUrl ?? source.models[0]?.base_url ?? "").trim(),
    apiKeyEnv: (source.apiKeyEnv ?? "").trim(),
    port: source.port ?? 4317,
    model: source.defaultModel,
    fallback: [...(source.fallback ?? [])].filter(
      (id) => id !== source.defaultModel && source.models.some((m) => m.id === id),
    ),
    contextLimit: source.contextLimit ?? 8192,
    compactionThreshold: source.compactionThreshold ?? 0.75,
    learning: source.learning !== false,
    searchUrl: (source.searchUrl ?? "").trim(),
    browser: source.browser === "cloakbrowser" ? "cloakbrowser" : "none",
    browserHeadless: source.browserHeadless === true,
    browserScreenshotEnabled: source.browserScreenshotEnabled !== false,
    maxTurns: source.maxTurns ?? 25,
    subagentMaxTurns: source.subagentMaxTurns ?? 15,
    terminalTimeoutMs: source.terminalTimeoutMs ?? 30000,
    approvalMode: source.approvalMode ?? "ask",
    models: serializeModels(
      source.models.map((m) => ({
        id: m.id,
        label: m.label ?? "",
        base_url: m.base_url,
        model: m.model,
        apiKeyEnv: m.apiKeyEnv ?? "",
        apiKeyConfigured: Boolean(m.apiKeyConfigured),
      })),
    ),
    mcp: serializeMcp(
      (source.mcpServers ?? []).map((s) => ({
        name: s.name,
        command: s.command,
        argsText: s.args.join(" "),
        cwd: s.cwd ?? "",
        envKeys: s.envKeys ?? [],
      })),
    ),
    telegramTokenEnv: (source.telegram?.tokenEnv ?? "").trim(),
    telegramAllowedUsers: (source.telegram?.allowedUsers ?? []).join(", "),
  });

  // Panel her açıldığında formu sunucudaki güncel yapılandırmadan doldur.
  useEffect(() => {
    if (!open) return;
    const snap = makeSnapshot();
    snapshotRef.current = snap;
    const requested = TABS.find((t) => t.id === initialTab)?.id ?? "general";
    setTab(requested);
    const primary = config.defaultModel;
    setBaseUrl(snap.baseUrl);
    setApiKeyEnv(snap.apiKeyEnv);
    setPort(String(snap.port));
    setModel(primary);
    setFallback(
      (config.fallback ?? []).filter(
        (id) => id !== primary && config.models.some((m) => m.id === id),
      ),
    );
    setContextLimit(String(snap.contextLimit));
    setCompactionThreshold(String(snap.compactionThreshold));
    setLearning(snap.learning);
    setSearchUrl(snap.searchUrl);
    setBrowser(snap.browser);
    setBrowserHeadless(snap.browserHeadless);
    setBrowserScreenshotEnabled(snap.browserScreenshotEnabled);
    setMaxTurns(String(snap.maxTurns));
    setSubagentMaxTurns(String(snap.subagentMaxTurns));
    setTerminalTimeoutMs(String(snap.terminalTimeoutMs));
    setApprovalMode(snap.approvalMode);
    setModels(
      config.models.map((m) => ({
        id: m.id,
        label: m.label ?? "",
        base_url: m.base_url,
        model: m.model,
        apiKeyEnv: m.apiKeyEnv ?? "",
        apiKeyConfigured: Boolean(m.apiKeyConfigured),
      })),
    );
    setNewModel({ id: "", label: "", base_url: "", model: "", apiKeyEnv: "" });
    setModelTestResults({});
    setTestingId(null);
    setMcpServers(
      (config.mcpServers ?? []).map((s) => ({
        name: s.name,
        command: s.command,
        argsText: s.args.join(" "),
        cwd: s.cwd ?? "",
        envKeys: s.envKeys ?? [],
      })),
    );
    setNewMcp({ name: "", command: "", args: "", cwd: "" });
    setTelegramTokenEnv(snap.telegramTokenEnv);
    setTelegramAllowedUsers(snap.telegramAllowedUsers);
    setMemoryStatus(null);
    setMemoryError(null);
    setSkillStatus(null);
    setSkillError(null);
    setCronStatus(null);
    setCronError(null);
    setBots([]);
    setBotsLoading(false);
    setBotsSaving(false);
    setBotsStatus(null);
    setBotsError(null);
    setEditingBotId(null);
    setBotDraft(emptyBotDraft());
    setBotLessons({});
    setBotAdditions({});
    setBotAdditionsLimit({});
    setSaving(false);
    setSaved(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Hafıza sekmesi açılınca MEMORY.md, USER.md ve skill listesini yükle.
  useEffect(() => {
    if (!open || tab !== "memory") return;
    let cancelled = false;
    setMemoryLoading(true);
    setMemoryError(null);
    setSkillError(null);
    Promise.all([getMemory(), listSkills()])
      .then(([mem, skillList]) => {
        if (cancelled) return;
        setMemoryText(mem.memory);
        setUserText(mem.user);
        setMemoryLimits(mem.limits);
        setSkills(skillList);
        if (skillList.length > 0) {
          const nextName =
            selectedSkill && skillList.some((s) => s.name === selectedSkill)
              ? selectedSkill
              : skillList[0].name;
          setSelectedSkill(nextName);
          setSkillContent(skillList.find((s) => s.name === nextName)?.content ?? "");
        } else {
          setSelectedSkill(null);
          setSkillContent("");
        }
      })
      .catch((err) => {
        if (!cancelled) setMemoryError((err as Error).message || "Hafıza yüklenemedi.");
      })
      .finally(() => {
        if (!cancelled) setMemoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  // Botlar sekmesi açılınca profil listesini yükle.
  useEffect(() => {
    if (!open || tab !== "bots") return;
    let cancelled = false;
    setBotsLoading(true);
    setBotsError(null);
    listBots()
      .then(async (list) => {
        if (cancelled) return;
        setBots(list);
        const details = await Promise.all(
          list.map(async (bot) => {
            let lessons: BotLesson[] = [];
            try {
              lessons = await listBotLessons(bot.id);
            } catch {
              lessons = [];
            }
            let additions: BotAddition[] = [];
            let limit = 10;
            try {
              const res = await listBotAdditions(bot.id);
              additions = res.additions;
              limit = res.limit;
            } catch {
              additions = [];
            }
            return { id: bot.id, lessons, additions, limit } as const;
          }),
        );
        if (!cancelled) {
          setBotLessons(Object.fromEntries(details.map((d) => [d.id, d.lessons])));
          setBotAdditions(Object.fromEntries(details.map((d) => [d.id, d.additions])));
          setBotAdditionsLimit(Object.fromEntries(details.map((d) => [d.id, d.limit])));
        }
      })
      .catch((err) => {
        if (!cancelled) setBotsError((err as Error).message || "Botlar yüklenemedi.");
      })
      .finally(() => {
        if (!cancelled) setBotsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab]);

  // Zamanlanmış sekmesi açılınca cron listesini yükle.
  useEffect(() => {
    if (!open || tab !== "scheduled") return;
    let cancelled = false;
    setCronLoading(true);
    setCronError(null);
    listCron()
      .then((jobs) => {
        if (!cancelled) setCronJobs(jobs);
      })
      .catch((err) => {
        if (!cancelled) setCronError((err as Error).message || "Cron listesi yüklenemedi.");
      })
      .finally(() => {
        if (!cancelled) setCronLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, listCron]);

  if (!open) return null;

  const changeModel = (id: string) => {
    setModel(id);
    setFallback((prev) => prev.filter((x) => x !== id));
    setSaved(false);
  };

  const availableFallback = models
    .map((m) => m.id)
    .filter((id) => id !== model && !fallback.includes(id));

  const addFallback = (id: string) => {
    if (!id || id === model || fallback.includes(id)) return;
    setFallback((prev) => [...prev, id]);
    setSaved(false);
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= fallback.length) return;
    setFallback((prev) => {
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setSaved(false);
  };

  const removeFallback = (id: string) => {
    setFallback((prev) => prev.filter((x) => x !== id));
    setSaved(false);
  };

  const selectedModelInfo = config.models.find((m) => m.id === model);
  const apiKeyConfigured = Boolean(
    selectedModelInfo?.apiKeyConfigured ?? config.apiKeyConfigured,
  );
  const effectiveApiKeyEnv =
    apiKeyEnv.trim() ||
    selectedModelInfo?.apiKeyEnv ||
    config.apiKeyEnv ||
    "";

  const addModel = () => {
    const id = newModel.id.trim();
    const base_url = newModel.base_url.trim();
    const modelName = newModel.model.trim() || id;
    if (!id) {
      setError("Model id boş olamaz.");
      return;
    }
    if (models.some((m) => m.id === id)) {
      setError(`Bu model id zaten var: ${id}`);
      return;
    }
    if (!base_url) {
      setError("Model base URL gerekli.");
      return;
    }
    const envName = newModel.apiKeyEnv.trim();
    if (envName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) {
      setError("Geçersiz ortam değişkeni adı.");
      return;
    }
    setModels((prev) => [
      ...prev,
      {
        id,
        label: newModel.label.trim() || id,
        base_url,
        model: modelName,
        apiKeyEnv: envName,
        apiKeyConfigured: false,
        isNew: true,
      },
    ]);
    setNewModel({ id: "", label: "", base_url: "", model: "", apiKeyEnv: "" });
    setError(null);
    setSaved(false);
  };

  const removeModel = (id: string) => {
    if (models.length <= 1) {
      setError("En az bir model kalmalı.");
      return;
    }
    const remaining = models.filter((m) => m.id !== id);
    setModels(remaining);
    setFallback((prev) => prev.filter((x) => x !== id));
    if (model === id) setModel(remaining[0].id);
    setError(null);
    setSaved(false);
  };

  const runModelTest = async (draft: ModelDraft) => {
    setTestingId(draft.id);
    setModelTestResults((prev) => ({ ...prev, [draft.id]: "Test ediliyor…" }));
    try {
      const input: ModelTestInput = draft.isNew
        ? {
            base_url: draft.base_url,
            model: draft.model || draft.id,
            ...(draft.apiKeyEnv ? { apiKeyEnv: draft.apiKeyEnv } : {}),
          }
        : { id: draft.id };
      const result = await testModel(input);
      setModelTestResults((prev) => ({
        ...prev,
        [draft.id]: result.ok
          ? `Bağlantı başarılı${result.latencyMs !== undefined ? ` (${result.latencyMs} ms)` : ""}`
          : `Bağlantı hatası: ${result.error ?? "bilinmeyen hata"}`,
      }));
    } catch (err) {
      setModelTestResults((prev) => ({
        ...prev,
        [draft.id]: `Bağlantı hatası: ${(err as Error).message}`,
      }));
    } finally {
      setTestingId(null);
    }
  };

  const addMcpServer = () => {
    const command = newMcp.command.trim();
    if (!command) {
      setError("MCP sunucusu için komut gerekli.");
      return;
    }
    const name = newMcp.name.trim() || command.split("/").pop() || "mcp";
    if (mcpServers.some((s) => s.name === name)) {
      setError(`Bu MCP sunucusu zaten var: ${name}`);
      return;
    }
    setMcpServers((prev) => [
      ...prev,
      {
        name,
        command,
        argsText: newMcp.args.trim(),
        cwd: newMcp.cwd.trim(),
        envKeys: [],
      },
    ]);
    setNewMcp({ name: "", command: "", args: "", cwd: "" });
    setError(null);
    setSaved(false);
  };

  const removeMcpServer = (name: string) => {
    setMcpServers((prev) => prev.filter((s) => s.name !== name));
    setError(null);
    setSaved(false);
  };

  const selectSkill = (skill: SkillInfo) => {
    setSelectedSkill(skill.name);
    setSkillContent(skill.content);
    setSkillStatus(null);
    setSkillError(null);
  };

  const handleSaveMemory = async () => {
    setMemoryStatus(null);
    setMemoryError(null);
    try {
      const updated = await saveMemory({ memory: memoryText, user: userText });
      setMemoryText(updated.memory);
      setUserText(updated.user);
      setMemoryLimits(updated.limits);
      setMemoryStatus("Hafıza kaydedildi.");
    } catch (err) {
      setMemoryError((err as Error).message || "Hafıza kaydedilemedi.");
    }
  };

  const handleSaveSkill = async () => {
    if (!selectedSkill) return;
    setSkillStatus(null);
    setSkillError(null);
    try {
      const updated = await saveSkill(selectedSkill, skillContent);
      setSkills((prev) => prev.map((s) => (s.name === updated.name ? updated : s)));
      setSkillContent(updated.content);
      setSkillStatus("Skill kaydedildi.");
    } catch (err) {
      setSkillError((err as Error).message || "Skill kaydedilemedi.");
    }
  };

  const handleDeleteCron = async (job: CronJobInfo) => {
    setCronStatus(null);
    setCronError(null);
    try {
      await deleteCron(job.id);
      setCronJobs((prev) => prev.filter((j) => j.id !== job.id));
      setCronStatus("Zamanlanmış görev silindi.");
    } catch (err) {
      setCronError((err as Error).message || "Görev silinemedi.");
    }
  };

  const handleRunCron = async (job: CronJobInfo) => {
    setCronStatus(null);
    setCronError(null);
    setCronRunning((prev) => ({ ...prev, [job.id]: true }));
    try {
      const { job: updated, result } = await runCron(job.id);
      setCronJobs((prev) => prev.map((j) => (j.id === job.id ? updated : j)));
      setCronStatus(
        result.ok
          ? `Görev çalıştırıldı: ${job.name || job.id}`
          : `Görev hata verdi: ${job.name || job.id}${result.error ? ` — ${result.error}` : ""}`,
      );
    } catch (err) {
      setCronError((err as Error).message || "Görev çalıştırılamadı.");
    } finally {
      setCronRunning((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  };

  const applyBots = (next: BotProfileInfo[]) => {
    setBots(next);
    onBotsChange?.(next);
  };

  const startEditBot = (bot: BotProfileInfo) => {
    setEditingBotId(bot.id);
    setBotDraft({
      name: bot.name,
      avatar: bot.avatar,
      shading: bot.shading ?? "fabric",
      color: bot.color,
      systemPrompt: bot.systemPrompt,
      model: bot.model ?? "",
      fallbackText: bot.fallback.join(", "),
      approvalMode: bot.approvalMode ?? "",
      enabled: bot.enabled,
      toolsText: bot.tools?.join(", ") ?? "",
    });
    setBotsError(null);
    setBotsStatus(null);
  };

  const cancelEditBot = () => {
    setEditingBotId(null);
    setBotDraft(emptyBotDraft());
    setBotsError(null);
  };

  const handleSaveBot = async () => {
    setBotsError(null);
    setBotsStatus(null);
    const name = botDraft.name.trim();
    if (!name) {
      setBotsError("Bot adı boş olamaz.");
      return;
    }
    const color = botDraft.color.trim();
    if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color)) {
      setBotsError("Renk #rgb veya #rrggbb biçiminde hex olmalı.");
      return;
    }
    const fallback = [
      ...new Set(
        botDraft.fallbackText
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    const unknownFallback = fallback.find(
      (id) => !config.models.some((m) => m.id === id),
    );
    if (unknownFallback) {
      setBotsError(`Bilinmeyen fallback modeli: ${unknownFallback}`);
      return;
    }
    const tools = [
      ...new Set(
        botDraft.toolsText
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    const input: BotProfileInput = {
      name,
      avatar: botDraft.avatar,
      shading: botDraft.shading,
      color,
      systemPrompt: botDraft.systemPrompt.trim(),
      model: botDraft.model || null,
      fallback,
      approvalMode: botDraft.approvalMode || null,
      enabled: botDraft.enabled,
      tools,
    };
    setBotsSaving(true);
    try {
      if (editingBotId) {
        const updated = await updateBot(editingBotId, input);
        applyBots(bots.map((b) => (b.id === editingBotId ? updated : b)));
        setBotsStatus(`Bot güncellendi: ${updated.name}`);
        setEditingBotId(null);
        setBotDraft(emptyBotDraft());
      } else {
        const created = await createBot(input);
        applyBots([...bots, created]);
        setBotsStatus(`Bot eklendi: ${created.name}`);
        setBotDraft(emptyBotDraft());
      }
    } catch (err) {
      setBotsError((err as Error).message || "Bot kaydedilemedi.");
    } finally {
      setBotsSaving(false);
    }
  };

  const handleDeleteBot = async (bot: BotProfileInfo) => {
    setBotsError(null);
    setBotsStatus(null);
    if (bot.id === "ulaq") {
      setBotsError("Varsayılan ulaq botu silinemez.");
      return;
    }
    try {
      await deleteBot(bot.id);
      applyBots(bots.filter((b) => b.id !== bot.id));
      if (editingBotId === bot.id) {
        setEditingBotId(null);
        setBotDraft(emptyBotDraft());
      }
      setBotsStatus(`Bot silindi: ${bot.name}`);
    } catch (err) {
      setBotsError((err as Error).message || "Bot silinemedi.");
    }
  };

  const handleDeleteBotLesson = async (bot: BotProfileInfo, lesson: BotLesson) => {
    setBotsError(null);
    setBotsStatus(null);
    try {
      await deleteBotLesson(bot.id, lesson.id);
      setBotLessons((prev) => ({
        ...prev,
        [bot.id]: (prev[bot.id] ?? []).filter((l) => l.id !== lesson.id),
      }));
      setBotsStatus(`Ders silindi: ${bot.name}`);
    } catch (err) {
      setBotsError((err as Error).message || "Ders silinemedi.");
    }
  };

  const handleDeleteBotAddition = async (bot: BotProfileInfo, addition: BotAddition) => {
    setBotsError(null);
    setBotsStatus(null);
    try {
      await deleteBotAddition(bot.id, addition.id);
      setBotAdditions((prev) => ({
        ...prev,
        [bot.id]: (prev[bot.id] ?? []).filter((a) => a.id !== addition.id),
      }));
      setBotsStatus(`Prompt eki kaldırıldı: ${bot.name}`);
    } catch (err) {
      setBotsError((err as Error).message || "Prompt eki kaldırılamadı.");
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaved(false);

    const contextNum = Number(contextLimit);
    if (!Number.isInteger(contextNum) || contextNum < 1) {
      setError("Bağlam sınırı pozitif bir tam sayı olmalı.");
      return;
    }
    const thresholdNum = Number(compactionThreshold);
    if (!Number.isFinite(thresholdNum) || thresholdNum <= 0 || thresholdNum >= 1) {
      setError("Sıkıştırma eşiği 0 ile 1 arasında bir sayı olmalı.");
      return;
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
      setError("Port 0-65535 arası bir tam sayı olmalı.");
      return;
    }
    const turnsNum = Number(maxTurns);
    if (!Number.isInteger(turnsNum) || turnsNum < 1) {
      setError("Maksimum tur pozitif bir tam sayı olmalı.");
      return;
    }
    const subTurnsNum = Number(subagentMaxTurns);
    if (!Number.isInteger(subTurnsNum) || subTurnsNum < 1) {
      setError("Alt agent tur bütçesi pozitif bir tam sayı olmalı.");
      return;
    }
    const timeoutNum = Number(terminalTimeoutMs);
    if (!Number.isInteger(timeoutNum) || timeoutNum < 1000 || timeoutNum > 120000) {
      setError("Terminal zaman aşımı 1000-120000 ms arası bir tam sayı olmalı.");
      return;
    }
    if (baseUrl.trim() && !/^https?:\/\//i.test(baseUrl.trim())) {
      setError("Base URL http(s) adresi olmalı.");
      return;
    }
    if (searchUrl.trim() && !/^https?:\/\//i.test(searchUrl.trim())) {
      setError("Arama URL'si http(s) adresi olmalı.");
      return;
    }
    if (apiKeyEnv.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv.trim())) {
      setError("Geçersiz ortam değişkeni adı.");
      return;
    }
    if (telegramTokenEnv.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(telegramTokenEnv.trim())) {
      setError("Geçersiz Telegram token ortam değişkeni adı.");
      return;
    }
    const allowedUsers = parseAllowedUsers(telegramAllowedUsers);
    if (allowedUsers.some((id) => !/^-?\d+$/.test(id))) {
      setError("Telegram kullanıcı id'leri sayısal olmalı.");
      return;
    }

    const snap = snapshotRef.current ?? makeSnapshot();
    const patch: ConfigUpdate = {};

    if (model !== snap.model) patch.model = model;
    if (JSON.stringify(fallback) !== JSON.stringify(snap.fallback)) patch.fallback = fallback;
    if (contextNum !== snap.contextLimit) patch.contextLimit = contextNum;
    if (thresholdNum !== snap.compactionThreshold) patch.compactionThreshold = thresholdNum;
    if (learning !== snap.learning) patch.learning = learning;
    if (baseUrl.trim().replace(/\/+$/, "") !== snap.baseUrl) {
      patch.baseUrl = baseUrl.trim().replace(/\/+$/, "");
    }
    if (apiKeyEnv.trim() !== snap.apiKeyEnv) patch.apiKeyEnv = apiKeyEnv.trim() || null;
    if (portNum !== snap.port) patch.port = portNum;
    if (searchUrl.trim().replace(/\/+$/, "") !== snap.searchUrl) {
      patch.searchUrl = searchUrl.trim() ? searchUrl.trim().replace(/\/+$/, "") : null;
    }
    if (browser !== snap.browser) patch.browser = browser;
    if (browserHeadless !== snap.browserHeadless) patch.browserHeadless = browserHeadless;
    if (browserScreenshotEnabled !== snap.browserScreenshotEnabled) {
      patch.browserScreenshotEnabled = browserScreenshotEnabled;
    }
    if (turnsNum !== snap.maxTurns) patch.maxTurns = turnsNum;
    if (subTurnsNum !== snap.subagentMaxTurns) patch.subagentMaxTurns = subTurnsNum;
    if (timeoutNum !== snap.terminalTimeoutMs) patch.terminalTimeoutMs = timeoutNum;
    if (approvalMode !== snap.approvalMode) patch.approvalMode = approvalMode;

    if (serializeModels(models) !== snap.models) {
      patch.models = models.map((m): ModelUpdate => {
        const out: ModelUpdate = {
          id: m.id.trim(),
          label: m.label.trim() || undefined,
          base_url: m.base_url.trim().replace(/\/+$/, ""),
          model: m.model.trim() || m.id.trim(),
        };
        if (m.apiKeyEnv.trim()) out.apiKeyEnv = m.apiKeyEnv.trim();
        return out;
      });
    }
    if (serializeMcp(mcpServers) !== snap.mcp) {
      patch.mcpServers = mcpServers.map(
        (s): McpServerUpdate => ({
          name: s.name.trim(),
          command: s.command.trim(),
          args: parseArgsText(s.argsText),
          ...(s.cwd.trim() ? { cwd: s.cwd.trim() } : {}),
        }),
      );
    }
    const nextTelegramEnv = telegramTokenEnv.trim();
    if (
      nextTelegramEnv !== snap.telegramTokenEnv ||
      allowedUsers.join(",") !== parseAllowedUsers(snap.telegramAllowedUsers).join(",")
    ) {
      patch.telegram = { allowedUsers };
      if (nextTelegramEnv !== snap.telegramTokenEnv) {
        patch.telegram.tokenEnv = nextTelegramEnv || null;
      }
    }

    if (Object.keys(patch).length === 0) {
      setSaved(true);
      return;
    }

    setSaving(true);
    try {
      const updated = await onSave(patch);
      if (updated && typeof updated === "object") {
        snapshotRef.current = makeSnapshot(updated);
      }
      setSaved(true);
    } catch (err) {
      setError((err as Error).message || "Ayarlar kaydedilemedi.");
    } finally {
      setSaving(false);
    }
  };

  const configTab =
    tab !== "memory" && tab !== "scheduled" && tab !== "bots" && tab !== "skills";

  return (
    <motion.div
      className="settings-backdrop"
      role="presentation"
      onClick={onClose}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18 }}
    >
      <motion.section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Ayarlar"
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, x: 40, scale: 0.98 }}
        animate={{ opacity: 1, x: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 320, damping: 30 }}
      >
        <header className="settings-header">
          <div>
            <h2>Ayarlar</h2>
            <p>Değişiklikler ~/.ulaq/config.yaml dosyasına yazılır.</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Ayarları kapat"
            title="Kapat"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="settings-tabs" role="tablist" aria-label="Ayar sekmeleri">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`settings-tab-${t.id}`}
              aria-selected={tab === t.id}
              aria-controls={`settings-panel-${t.id}`}
              className={`settings-tab${tab === t.id ? " active" : ""}`}
              onClick={() => {
                setTab(t.id);
                setSaved(false);
                setError(null);
              }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <form className="settings-form" onSubmit={handleSubmit} noValidate>
          <div
            className="settings-body"
            id={`settings-panel-${tab}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${tab}`}
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={tab}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ type: "spring", stiffness: 380, damping: 34 }}
                style={{ display: "flex", flexDirection: "column", gap: 18, minWidth: 0 }}
              >
            {tab === "general" && (
              <>
                <div className="settings-field">
                  <label htmlFor="settings-model" className="settings-label">
                    Varsayılan model
                  </label>
                  <select
                    id="settings-model"
                    className="settings-select"
                    value={model}
                    onChange={(e) => changeModel(e.target.value)}
                  >
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label || m.id}
                      </option>
                    ))}
                  </select>
                  <p className="settings-hint">
                    Yeni sohbetlerde ve varsayılan isteklerde kullanılır.
                  </p>
                </div>

                <div className="settings-field">
                  <span id="settings-fallback-label" className="settings-label">
                    Fallback zinciri
                  </span>
                  <p className="settings-hint">
                    Ana model hata verirse sırayla denenecek modeller.
                  </p>
                  {fallback.length === 0 ? (
                    <div className="fallback-empty">Yedek model yok.</div>
                  ) : (
                    <ol className="fallback-list" aria-labelledby="settings-fallback-label">
                      {fallback.map((id, index) => {
                        const info = models.find((m) => m.id === id);
                        const label = info?.label || id;
                        return (
                          <li key={id} className="fallback-item">
                            <span className="fallback-order">{index + 1}</span>
                            <span className="fallback-name">
                              {label}
                              {label !== id && <span className="fallback-id"> ({id})</span>}
                            </span>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Yukarı taşı: ${id}`}
                              title="Yukarı taşı"
                              disabled={index === 0}
                              onClick={() => moveFallback(index, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Aşağı taşı: ${id}`}
                              title="Aşağı taşı"
                              disabled={index === fallback.length - 1}
                              onClick={() => moveFallback(index, 1)}
                            >
                              ↓
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Kaldır: ${id}`}
                              title="Kaldır"
                              onClick={() => removeFallback(id)}
                            >
                              ×
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                  {availableFallback.length > 0 && (
                    <select
                      className="settings-select"
                      aria-label="Yedek modele ekle"
                      value=""
                      onChange={(e) => addFallback(e.target.value)}
                    >
                      <option value="">Model ekle…</option>
                      {availableFallback.map((id) => {
                        const info = models.find((m) => m.id === id);
                        return (
                          <option key={id} value={id}>
                            {info?.label || id}
                          </option>
                        );
                      })}
                    </select>
                  )}
                </div>

                <div className="settings-grid">
                  <div className="settings-field">
                    <label htmlFor="settings-base-url" className="settings-label">
                      Base URL (base_url)
                    </label>
                    <input
                      id="settings-base-url"
                      className="settings-input"
                      type="url"
                      value={baseUrl}
                      onChange={(e) => {
                        setBaseUrl(e.target.value);
                        setSaved(false);
                      }}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="settings-port" className="settings-label">
                      Port
                    </label>
                    <input
                      id="settings-port"
                      className="settings-input"
                      type="number"
                      min={0}
                      max={65535}
                      value={port}
                      onChange={(e) => {
                        setPort(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <p className="settings-hint">Dinleme portu; sunucu yeniden başlatılınca uygulanır.</p>
                  </div>
                </div>

                <div className="settings-grid">
                  <div className="settings-field">
                    <label htmlFor="settings-context-limit" className="settings-label">
                      Bağlam sınırı (context_limit)
                    </label>
                    <input
                      id="settings-context-limit"
                      className="settings-input"
                      type="number"
                      min={1}
                      step={1}
                      value={contextLimit}
                      onChange={(e) => {
                        setContextLimit(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <p className="settings-hint">Yaklaşık token sınırı.</p>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="settings-threshold" className="settings-label">
                      Sıkıştırma eşiği (compaction_threshold)
                    </label>
                    <input
                      id="settings-threshold"
                      className="settings-input"
                      type="number"
                      min={0.05}
                      max={0.99}
                      step={0.05}
                      value={compactionThreshold}
                      onChange={(e) => {
                        setCompactionThreshold(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <p className="settings-hint">0-1 arası; bağlam sınırına oranla sıkıştırmayı tetikler.</p>
                  </div>
                </div>

                <div className="settings-field settings-toggle-row">
                  <div className="settings-toggle-copy">
                    <label htmlFor="settings-learning" className="settings-label">
                      Öğrenme döngüsü
                    </label>
                    <p className="settings-hint">
                      Tur sonrası arka planda hafıza ve skill incelemesi yapılır.
                    </p>
                  </div>
                  <input
                    id="settings-learning"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-checked={learning}
                    checked={learning}
                    onChange={(e) => {
                      setLearning(e.target.checked);
                      setSaved(false);
                    }}
                  />
                </div>

                <div className="settings-field settings-readonly">
                  <div className="settings-readonly-head">
                    <span className="settings-label">API anahtarı</span>
                    <span
                      className={`settings-pill${apiKeyConfigured ? " ok" : ""}`}
                      aria-label={`API anahtarı: ${apiKeyConfigured ? "tanımlı" : "tanımlı değil"}`}
                    >
                      {apiKeyConfigured ? "tanımlı" : "tanımlı değil"}
                    </span>
                  </div>
                  <div className="settings-inline-field">
                    <label htmlFor="settings-api-key-env" className="settings-sublabel">
                      Ortam değişkeni adı
                    </label>
                    <input
                      id="settings-api-key-env"
                      className="settings-input"
                      type="text"
                      placeholder="ULAQ_API_KEY"
                      value={apiKeyEnv}
                      onChange={(e) => {
                        setApiKeyEnv(e.target.value);
                        setSaved(false);
                      }}
                    />
                  </div>
                  <p className="settings-hint">
                    Anahtar değeri güvenlik için arayüzde gösterilmez
                    {effectiveApiKeyEnv ? `; ${effectiveApiKeyEnv} ortam değişkeninden okunur.` : "."}
                  </p>
                </div>
              </>
            )}

            {tab === "bots" && (
              <>
                <div className="settings-section-head">
                  <div>
                    <span className="settings-label">Bot profilleri</span>
                    <p className="settings-hint">
                      Profiller ~/.ulaq/bots/&lt;id&gt;/profile.yaml altında saklanır; her botun
                      hafızası kendi klasöründe izole edilir.
                    </p>
                  </div>
                </div>
                {botsError && (
                  <div className="settings-error" role="alert">
                    {botsError}
                  </div>
                )}
                {botsStatus && (
                  <div className="settings-saved" role="status">
                    {botsStatus}
                  </div>
                )}
                {botsLoading ? (
                  <div className="settings-hint">Botlar yükleniyor…</div>
                ) : bots.length === 0 ? (
                  <div className="fallback-empty">Tanımlı bot yok.</div>
                ) : (
                  <div className="bot-settings-list">
                    {bots.map((bot) => (
                      <div
                        key={bot.id}
                        className={`bot-settings-item${bot.enabled ? "" : " disabled"}`}
                        data-bot-id={bot.id}
                      >
                        <div className="bot-settings-head">
                          <AgentAvatar
                            type={avatarTypeForProfile(bot.avatar)}
                            shading={avatarShadingFor(bot.shading)}
                            color={bot.color}
                            active={false}
                            size={28}
                            label={`${bot.name} avatarı`}
                          />
                          <div className="bot-settings-title">
                            <strong>{bot.name}</strong>
                            <span className="fallback-id"> ({bot.id})</span>
                          </div>
                          <span
                            className={`settings-pill${bot.enabled ? " ok" : ""}`}
                            aria-label={`Bot durumu: ${bot.enabled ? "aktif" : "pasif"}`}
                          >
                            {bot.enabled ? "aktif" : "pasif"}
                          </span>
                          <span
                            className="bot-color-dot"
                            style={{ backgroundColor: bot.color }}
                            aria-hidden="true"
                          />
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Botu düzenle: ${bot.name}`}
                            title="Düzenle"
                            onClick={() => startEditBot(bot)}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Botu sil: ${bot.name}`}
                            title={
                              bot.id === "ulaq" ? "Varsayılan ulaq botu silinemez" : "Sil"
                            }
                            disabled={bot.id === "ulaq"}
                            onClick={() => void handleDeleteBot(bot)}
                          >
                            ×
                          </button>
                        </div>
                        <div className="model-meta">
                          <span>
                            model:{" "}
                            {bot.model
                              ? (config.models.find((m) => m.id === bot.model)?.label ?? bot.model)
                              : "ana model"}
                          </span>
                          <span>
                            yüzey:{" "}
                            {AVATAR_SHADINGS.find(
                              (s) => s.value === (bot.shading ?? "fabric"),
                            )?.label ?? "Kürklü"}
                          </span>
                          <span>
                            onay modu:{" "}
                            {bot.approvalMode
                              ? BOT_APPROVAL_LABEL[bot.approvalMode]
                              : "genel"}
                          </span>
                          {bot.fallback.length > 0 && (
                            <span>fallback: {bot.fallback.join(" → ")}</span>
                          )}
                          {bot.systemPrompt && (
                            <span className="bot-prompt">{bot.systemPrompt}</span>
                          )}
                        </div>
                        <div className="bot-lessons" aria-label={`${bot.name} dersleri`}>
                          <div className="bot-lessons-title">
                            Dersler ({(botLessons[bot.id] ?? []).length})
                          </div>
                          {(botLessons[bot.id] ?? []).length === 0 ? (
                            <div className="bot-lessons-empty">Henüz ders yok.</div>
                          ) : (
                            <ul className="bot-lessons-list">
                              {(botLessons[bot.id] ?? []).map((lesson) => (
                                <li key={lesson.id} className="bot-lesson-row">
                                  <span className="bot-lesson-text">{lesson.lesson}</span>
                                  <span className="bot-lesson-date">
                                    {formatTime(lesson.updatedAt)}
                                  </span>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    aria-label={`Dersi sil: ${lesson.lesson}`}
                                    title="Dersi sil"
                                    onClick={() => void handleDeleteBotLesson(bot, lesson)}
                                  >
                                    ×
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                        <div className="bot-additions" aria-label={`${bot.name} prompt ekleri`}>
                          <div className="bot-lessons-title">
                            Prompt ekleri ({(botAdditions[bot.id] ?? []).length}/
                            {botAdditionsLimit[bot.id] ?? 10})
                          </div>
                          {(botAdditions[bot.id] ?? []).length >=
                            (botAdditionsLimit[bot.id] ?? 10) && (
                            <div className="bot-additions-full">
                              Sınır dolu: en fazla {botAdditionsLimit[bot.id] ?? 10} prompt eki
                              kaydedilebilir; yeni öneri üretilmiyor.
                            </div>
                          )}
                          {(botAdditions[bot.id] ?? []).length === 0 ? (
                            <div className="bot-lessons-empty">Henüz kabul edilmiş ek yok.</div>
                          ) : (
                            <ul className="bot-lessons-list">
                              {(botAdditions[bot.id] ?? []).map((addition) => (
                                <li key={addition.id} className="bot-lesson-row">
                                  <span className="bot-addition-kind">
                                    {SUGGESTION_KIND_LABELS[addition.kind] ?? addition.kind}
                                  </span>
                                  <span className="bot-lesson-text">{addition.text}</span>
                                  <span className="bot-lesson-date">
                                    {formatTime(addition.createdAt)}
                                  </span>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    aria-label={`Prompt ekini kaldır: ${addition.text}`}
                                    title="Prompt ekini kaldır"
                                    onClick={() => void handleDeleteBotAddition(bot, addition)}
                                  >
                                    ×
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="settings-subcard">
                  <span className="settings-label">
                    {editingBotId ? `Botu düzenle: ${editingBotId}` : "Yeni bot ekle"}
                  </span>
                  <div className="settings-grid">
                    <div className="settings-field">
                      <label htmlFor="bot-name" className="settings-sublabel">
                        Bot adı
                      </label>
                      <input
                        id="bot-name"
                        className="settings-input"
                        value={botDraft.name}
                        onChange={(e) => {
                          setBotDraft({ ...botDraft, name: e.target.value });
                          setBotsStatus(null);
                        }}
                      />
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-avatar" className="settings-sublabel">
                        Avatar
                      </label>
                      <div className="bot-avatar-row">
                        <AgentAvatar
                          type={avatarTypeForProfile(botDraft.avatar)}
                          shading={avatarShadingFor(botDraft.shading)}
                          color={botDraft.color}
                          active={false}
                          size={32}
                          idleMs={0}
                          interactive={false}
                          label="Avatar önizleme"
                        />
                        <select
                          id="bot-avatar"
                          className="settings-select"
                          value={botDraft.avatar}
                          onChange={(e) =>
                            setBotDraft({
                              ...botDraft,
                              avatar: e.target.value as BotProfileInfo["avatar"],
                            })
                          }
                        >
                          {BOT_AVATARS.map((a) => (
                            <option key={a.value} value={a.value}>
                              {a.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-shading" className="settings-sublabel">
                        Yüzey
                      </label>
                      <select
                        id="bot-shading"
                        className="settings-select"
                        value={botDraft.shading}
                        onChange={(e) =>
                          setBotDraft({
                            ...botDraft,
                            shading: e.target.value as NonNullable<BotProfileInfo["shading"]>,
                          })
                        }
                      >
                        {AVATAR_SHADINGS.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-color" className="settings-sublabel">
                        Renk
                      </label>
                      <input
                        id="bot-color"
                        className="settings-input"
                        placeholder="#e5484d"
                        value={botDraft.color}
                        onChange={(e) => setBotDraft({ ...botDraft, color: e.target.value })}
                      />
                      <div className="bot-color-presets" role="group" aria-label="Hazır renkler">
                        {BOT_COLOR_PRESETS.map((hex) => {
                          const active = botDraft.color.trim().toLowerCase() === hex.toLowerCase();
                          return (
                            <button
                              key={hex}
                              type="button"
                              className={`bot-color-preset${active ? " active" : ""}`}
                              style={{ backgroundColor: hex }}
                              aria-label={`Renk seç: ${hex}`}
                              aria-pressed={active}
                              title={hex}
                              onClick={() => setBotDraft({ ...botDraft, color: hex })}
                            />
                          );
                        })}
                      </div>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-model" className="settings-sublabel">
                        Model
                      </label>
                      <select
                        id="bot-model"
                        className="settings-select"
                        value={botDraft.model}
                        onChange={(e) => setBotDraft({ ...botDraft, model: e.target.value })}
                      >
                        <option value="">Ana model (varsayılan)</option>
                        {config.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label || m.id}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-approval" className="settings-sublabel">
                        Onay modu
                      </label>
                      <select
                        id="bot-approval"
                        className="settings-select"
                        value={botDraft.approvalMode}
                        onChange={(e) =>
                          setBotDraft({
                            ...botDraft,
                            approvalMode: e.target.value as "" | ApprovalMode,
                          })
                        }
                      >
                        <option value="">Genel ayar (varsayılan)</option>
                        {(Object.keys(BOT_APPROVAL_LABEL) as ApprovalMode[]).map((mode) => (
                          <option key={mode} value={mode}>
                            {BOT_APPROVAL_LABEL[mode]}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-fallback" className="settings-sublabel">
                        Fallback zinciri
                      </label>
                      <input
                        id="bot-fallback"
                        className="settings-input"
                        placeholder="model-b, model-c"
                        value={botDraft.fallbackText}
                        onChange={(e) =>
                          setBotDraft({ ...botDraft, fallbackText: e.target.value })
                        }
                      />
                      <p className="settings-hint">Boşsa genel fallback zinciri kullanılır.</p>
                    </div>
                    <div className="settings-field">
                      <label htmlFor="bot-tools" className="settings-sublabel">
                        İzinli tool'lar
                      </label>
                      <div className="tool-checkboxes">
                        {ALL_TOOLS.map((tool) => (
                          <label key={tool} className="tool-checkbox-label">
                            <input
                              type="checkbox"
                              checked={botDraft.toolsText
                                .split(/[\s,]+/)
                                .map((s) => s.trim())
                                .includes(tool)}
                              onChange={(e) => {
                                const current = botDraft.toolsText
                                  .split(/[\s,]+/)
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                const next = e.target.checked
                                  ? [...current, tool]
                                  : current.filter((t) => t !== tool);
                                setBotDraft({
                                  ...botDraft,
                                  toolsText: next.join(", "),
                                });
                              }}
                            />
                            <span>{tool}</span>
                          </label>
                        ))}
                      </div>
                      <p className="settings-hint">
                        Tüm mevcut tool'lar listelenir; seçililer profile yazılır. Boşsa varsayılan
                        tool seti kullanılır.
                      </p>
                    </div>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="bot-prompt" className="settings-sublabel">
                      Sistem promptu
                    </label>
                    <textarea
                      id="bot-prompt"
                      className="settings-textarea"
                      rows={5}
                      value={botDraft.systemPrompt}
                      onChange={(e) =>
                        setBotDraft({ ...botDraft, systemPrompt: e.target.value })
                      }
                    />
                  </div>
                  <div className="settings-field settings-toggle-row">
                    <div className="settings-toggle-copy">
                      <label htmlFor="bot-enabled" className="settings-label">
                        Aktif
                      </label>
                      <p className="settings-hint">
                        Pasif botlar sohbet ve delegate_task için seçilemez.
                      </p>
                    </div>
                    <input
                      id="bot-enabled"
                      className="settings-switch"
                      type="checkbox"
                      role="switch"
                      aria-checked={botDraft.enabled}
                      checked={botDraft.enabled}
                      onChange={(e) =>
                        setBotDraft({ ...botDraft, enabled: e.target.checked })
                      }
                    />
                  </div>
                  <div className="settings-actions">
                    {editingBotId && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={cancelEditBot}
                      >
                        Vazgeç
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={botsSaving}
                      onClick={() => void handleSaveBot()}
                    >
                      {botsSaving
                        ? "Kaydediliyor…"
                        : editingBotId
                          ? "Botu güncelle"
                          : "Bot ekle"}
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "models" && (
              <>
                <div className="settings-section-head">
                  <div>
                    <span className="settings-label">Tanımlı modeller</span>
                    <p className="settings-hint">
                      Anahtarlar asla gösterilmez; yalnızca ortam değişkeni adı ve tanımlı olup
                      olmadığı görünür.
                    </p>
                  </div>
                </div>

                <div className="model-list">
                  {models.map((m) => (
                    <div className="model-item" key={m.id}>
                      <div className="model-item-head">
                        <div className="model-item-title">
                          <strong>{m.label || m.id}</strong>
                          {m.label && m.label !== m.id && (
                            <span className="fallback-id"> ({m.id})</span>
                          )}
                        </div>
                        <div className="model-item-badges">
                          {model === m.id && <span className="settings-pill ok">varsayılan</span>}
                          <span
                            className={`settings-pill${m.apiKeyConfigured ? " ok" : ""}`}
                            aria-label={`API anahtarı: ${m.apiKeyConfigured ? "tanımlı" : "tanımlı değil"}`}
                          >
                            {m.isNew
                              ? "kaydedince kontrol edilir"
                              : m.apiKeyConfigured
                                ? "tanımlı"
                                : "tanımlı değil"}
                          </span>
                        </div>
                      </div>
                      <div className="model-meta">
                        <span>base_url: {m.base_url}</span>
                        <span>model: {m.model}</span>
                        <span>env: {m.apiKeyEnv || "—"}</span>
                      </div>
                      <div className="model-actions">
                        {model !== m.id && (
                          <button
                            type="button"
                            className="btn-secondary btn-small"
                            onClick={() => {
                              changeModel(m.id);
                              setFallback((prev) => prev.filter((x) => x !== m.id));
                            }}
                          >
                            Varsayılan yap
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-secondary btn-small"
                          aria-label={`Bağlantıyı test et: ${m.id}`}
                          disabled={testingId === m.id}
                          onClick={() => void runModelTest(m)}
                        >
                          {testingId === m.id ? "Test ediliyor…" : "Bağlantıyı test et"}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary btn-small btn-danger-ghost"
                          aria-label={`Modeli sil: ${m.id}`}
                          disabled={models.length <= 1}
                          onClick={() => removeModel(m.id)}
                        >
                          Sil
                        </button>
                      </div>
                      {modelTestResults[m.id] && (
                        <div
                          className={`model-test-result${
                            modelTestResults[m.id].startsWith("Bağlantı başarılı") ? " ok" : ""
                          }`}
                          role="status"
                        >
                          {modelTestResults[m.id]}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <div className="settings-subcard">
                  <span className="settings-label">Yeni model ekle</span>
                  <div className="settings-grid">
                    <div className="settings-field">
                      <label htmlFor="new-model-id" className="settings-sublabel">
                        Model id
                      </label>
                      <input
                        id="new-model-id"
                        className="settings-input"
                        value={newModel.id}
                        onChange={(e) => setNewModel({ ...newModel, id: e.target.value })}
                      />
                    </div>
                    <div className="settings-field">
                      <label htmlFor="new-model-label" className="settings-sublabel">
                        Model etiketi
                      </label>
                      <input
                        id="new-model-label"
                        className="settings-input"
                        value={newModel.label}
                        onChange={(e) => setNewModel({ ...newModel, label: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="new-model-base-url" className="settings-sublabel">
                      Model base URL
                    </label>
                    <input
                      id="new-model-base-url"
                      className="settings-input"
                      placeholder="https://api.example.com/v1"
                      value={newModel.base_url}
                      onChange={(e) => setNewModel({ ...newModel, base_url: e.target.value })}
                    />
                  </div>
                  <div className="settings-grid">
                    <div className="settings-field">
                      <label htmlFor="new-model-name" className="settings-sublabel">
                        Model adı
                      </label>
                      <input
                        id="new-model-name"
                        className="settings-input"
                        value={newModel.model}
                        onChange={(e) => setNewModel({ ...newModel, model: e.target.value })}
                      />
                    </div>
                    <div className="settings-field">
                      <label htmlFor="new-model-env" className="settings-sublabel">
                        API anahtarı ortam değişkeni
                      </label>
                      <input
                        id="new-model-env"
                        className="settings-input"
                        placeholder="OPENAI_API_KEY"
                        value={newModel.apiKeyEnv}
                        onChange={(e) => setNewModel({ ...newModel, apiKeyEnv: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="settings-actions">
                    <button type="button" className="btn-secondary" onClick={addModel}>
                      Model ekle
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "agent" && (
              <>
                <div className="settings-grid">
                  <div className="settings-field">
                    <label htmlFor="settings-max-turns" className="settings-label">
                      Maksimum tur (max_turns)
                    </label>
                    <input
                      id="settings-max-turns"
                      className="settings-input"
                      type="number"
                      min={1}
                      value={maxTurns}
                      onChange={(e) => {
                        setMaxTurns(e.target.value);
                        setSaved(false);
                      }}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="settings-subagent-turns" className="settings-label">
                      Alt agent tur bütçesi (subagent_max_turns)
                    </label>
                    <input
                      id="settings-subagent-turns"
                      className="settings-input"
                      type="number"
                      min={1}
                      value={subagentMaxTurns}
                      onChange={(e) => {
                        setSubagentMaxTurns(e.target.value);
                        setSaved(false);
                      }}
                    />
                  </div>
                </div>

                <div className="settings-grid">
                  <div className="settings-field">
                    <label htmlFor="settings-terminal-timeout" className="settings-label">
                      Terminal zaman aşımı (ms)
                    </label>
                    <input
                      id="settings-terminal-timeout"
                      className="settings-input"
                      type="number"
                      min={1000}
                      max={120000}
                      step={500}
                      value={terminalTimeoutMs}
                      onChange={(e) => {
                        setTerminalTimeoutMs(e.target.value);
                        setSaved(false);
                      }}
                    />
                    <p className="settings-hint">1000-120000 ms arası.</p>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="settings-approval-mode" className="settings-label">
                      Onay modu (approval_mode)
                    </label>
                    <select
                      id="settings-approval-mode"
                      className="settings-select"
                      value={approvalMode}
                      onChange={(e) => {
                        setApprovalMode(e.target.value as ApprovalMode);
                        setSaved(false);
                      }}
                    >
                      <option value="ask">Sor (ask)</option>
                      <option value="auto">Otomatik onayla (auto)</option>
                      <option value="deny">Reddet (deny)</option>
                    </select>
                    <p className="settings-hint">
                      Onay gerektiren tool çağrılarının varsayılan davranışı.
                    </p>
                  </div>
                </div>

                <div className="settings-field">
                  <label htmlFor="settings-search-url" className="settings-label">
                    Arama URL'si (search_url)
                  </label>
                  <input
                    id="settings-search-url"
                    className="settings-input"
                    type="url"
                    placeholder="http://localhost:8888 (isteğe bağlı SearXNG)"
                    value={searchUrl}
                    onChange={(e) => {
                      setSearchUrl(e.target.value);
                      setSaved(false);
                    }}
                  />
                  <p className="settings-hint">Boşsa DuckDuckGo HTML kullanılır.</p>
                </div>

                <div className="settings-field">
                  <label htmlFor="settings-browser" className="settings-label">
                    Tarayıcı (browser)
                  </label>
                  <select
                    id="settings-browser"
                    className="settings-select"
                    value={browser}
                    onChange={(e) => {
                      setBrowser(e.target.value === "cloakbrowser" ? "cloakbrowser" : "none");
                      setSaved(false);
                    }}
                  >
                    <option value="none">Yok (none)</option>
                    <option value="cloakbrowser">CloakBrowser (cloakbrowser)</option>
                  </select>
                  <p className="settings-hint">
                    Seçili değilse tarayıcı tool'ları modele görünmez. Lisans anahtarı
                    CLOAKBROWSER_LICENSE_KEY ortam değişkeninden okunur; repoya yazılmaz.
                  </p>
                </div>

                <div className="settings-field settings-toggle-row">
                  <div className="settings-toggle-copy">
                    <label htmlFor="settings-browser-headless" className="settings-label">
                      Tarayıcı headless
                    </label>
                    <p className="settings-hint">
                      Kapalıysa tarayıcı görünür pencerede açılır (varsayılan).
                    </p>
                  </div>
                  <input
                    id="settings-browser-headless"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-checked={browserHeadless}
                    checked={browserHeadless}
                    onChange={(e) => {
                      setBrowserHeadless(e.target.checked);
                      setSaved(false);
                    }}
                  />
                </div>

                <div className="settings-field settings-toggle-row">
                  <div className="settings-toggle-copy">
                    <label htmlFor="settings-browser-screenshot" className="settings-label">
                      Ekran görüntüsü (screenshot)
                    </label>
                    <p className="settings-hint">
                      Kapalıysa browser_screenshot tool'u modele hiç görünmez; açıksa sayfa
                      görüntüsü alınıp sohbette gösterilir.
                    </p>
                  </div>
                  <input
                    id="settings-browser-screenshot"
                    className="settings-switch"
                    type="checkbox"
                    role="switch"
                    aria-checked={browserScreenshotEnabled}
                    checked={browserScreenshotEnabled}
                    onChange={(e) => {
                      setBrowserScreenshotEnabled(e.target.checked);
                      setSaved(false);
                    }}
                  />
                </div>

                <div className="settings-field settings-readonly">
                  <div className="settings-readonly-head">
                    <span className="settings-label">API anahtarı</span>
                    <span
                      className={`settings-pill${apiKeyConfigured ? " ok" : ""}`}
                      aria-label={`API anahtarı: ${apiKeyConfigured ? "tanımlı" : "tanımlı değil"}`}
                    >
                      {apiKeyConfigured ? "tanımlı" : "tanımlı değil"}
                    </span>
                  </div>
                  <p className="settings-hint">
                    Anahtar değeri güvenlik için arayüzde gösterilmez
                    {effectiveApiKeyEnv ? `; ${effectiveApiKeyEnv} ortam değişkeninden okunur.` : "."}
                  </p>
                </div>
              </>
            )}

            {tab === "mcp" && (
              <>
                <div className="settings-section-head">
                  <div>
                    <span className="settings-label">MCP sunucuları (mcp_servers)</span>
                    <p className="settings-hint">
                      Stdio üzerinden bağlanılır; kaydedince yeniden bağlanır ve hatalı sunucular
                      atlanır.
                    </p>
                  </div>
                </div>

                {mcpServers.length === 0 ? (
                  <div className="fallback-empty">Tanımlı MCP sunucusu yok.</div>
                ) : (
                  <div className="mcp-list">
                    {mcpServers.map((srv, index) => {
                      const status = config.mcp?.find((s) => s.name === srv.name);
                      return (
                        <div className="mcp-item" key={`${srv.name}-${index}`}>
                          <div className="model-item-head">
                            <strong>{srv.name || "isimsiz"}</strong>
                            <div className="model-item-badges">
                              {status && (
                                <span
                                  className={`settings-pill${status.ok ? " ok" : ""}`}
                                  aria-label={`MCP durumu: ${
                                    status.ok ? `bağlı, ${status.toolCount} tool` : "hata"
                                  }`}
                                >
                                  {status.ok ? `bağlı · ${status.toolCount} tool` : "hata"}
                                </span>
                              )}
                              <button
                                type="button"
                                className="icon-btn"
                                aria-label={`MCP sunucusunu kaldır: ${srv.name}`}
                                title="Kaldır"
                                onClick={() => removeMcpServer(srv.name)}
                              >
                                ×
                              </button>
                            </div>
                          </div>
                          <div className="model-meta">
                            <span>komut: {srv.command}</span>
                            {srv.argsText && <span>args: {srv.argsText}</span>}
                            {srv.cwd && <span>cwd: {srv.cwd}</span>}
                            {srv.envKeys.length > 0 && (
                              <span>env: {srv.envKeys.join(", ")}</span>
                            )}
                          </div>
                          {status && !status.ok && status.error && (
                            <div className="model-test-result">{status.error}</div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="settings-subcard">
                  <span className="settings-label">Yeni MCP sunucusu ekle</span>
                  <div className="settings-grid">
                    <div className="settings-field">
                      <label htmlFor="new-mcp-name" className="settings-sublabel">
                        MCP adı
                      </label>
                      <input
                        id="new-mcp-name"
                        className="settings-input"
                        value={newMcp.name}
                        onChange={(e) => setNewMcp({ ...newMcp, name: e.target.value })}
                      />
                    </div>
                    <div className="settings-field">
                      <label htmlFor="new-mcp-command" className="settings-sublabel">
                        MCP komutu
                      </label>
                      <input
                        id="new-mcp-command"
                        className="settings-input"
                        placeholder="npx"
                        value={newMcp.command}
                        onChange={(e) => setNewMcp({ ...newMcp, command: e.target.value })}
                      />
                    </div>
                  </div>
                  <div className="settings-field">
                    <label htmlFor="new-mcp-args" className="settings-sublabel">
                      MCP argümanları
                    </label>
                    <input
                      id="new-mcp-args"
                      className="settings-input"
                      placeholder="-y @modelcontextprotocol/server-filesystem /tmp"
                      value={newMcp.args}
                      onChange={(e) => setNewMcp({ ...newMcp, args: e.target.value })}
                    />
                  </div>
                  <div className="settings-field">
                    <label htmlFor="new-mcp-cwd" className="settings-sublabel">
                      MCP çalışma klasörü
                    </label>
                    <input
                      id="new-mcp-cwd"
                      className="settings-input"
                      value={newMcp.cwd}
                      onChange={(e) => setNewMcp({ ...newMcp, cwd: e.target.value })}
                    />
                  </div>
                  <div className="settings-actions">
                    <button type="button" className="btn-secondary" onClick={addMcpServer}>
                      MCP sunucusu ekle
                    </button>
                  </div>
                </div>
              </>
            )}

            {tab === "skills" && (
              <SkillsPanel getSkills={getSkills} setSkillEnabled={setSkillEnabled} />
            )}

            {tab === "memory" && (
              <>
                {memoryError && (
                  <div className="settings-error" role="alert">
                    {memoryError}
                  </div>
                )}
                {memoryLoading ? (
                  <div className="settings-hint">Hafıza yükleniyor…</div>
                ) : (
                  <>
                    <div className="settings-field">
                      <label htmlFor="settings-memory" className="settings-label">
                        MEMORY.md{" "}
                        <span className="settings-counter">
                          {memoryText.replace(/\s+$/, "").length}/{memoryLimits.memory}
                        </span>
                      </label>
                      <textarea
                        id="settings-memory"
                        className="settings-textarea"
                        rows={7}
                        value={memoryText}
                        onChange={(e) => {
                          setMemoryText(e.target.value);
                          setMemoryStatus(null);
                        }}
                      />
                    </div>
                    <div className="settings-field">
                      <label htmlFor="settings-user" className="settings-label">
                        USER.md{" "}
                        <span className="settings-counter">
                          {userText.replace(/\s+$/, "").length}/{memoryLimits.user}
                        </span>
                      </label>
                      <textarea
                        id="settings-user"
                        className="settings-textarea"
                        rows={5}
                        value={userText}
                        onChange={(e) => {
                          setUserText(e.target.value);
                          setMemoryStatus(null);
                        }}
                      />
                    </div>
                    <div className="settings-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => void handleSaveMemory()}
                      >
                        Hafızayı kaydet
                      </button>
                    </div>
                    {memoryStatus && (
                      <div className="settings-saved" role="status">
                        {memoryStatus}
                      </div>
                    )}

                    <div className="settings-section-head">
                      <div>
                        <span className="settings-label">Skill'ler</span>
                        <p className="settings-hint">
                          ~/.ulaq/skills ve proje skills klasöründeki skill dosyaları.
                        </p>
                      </div>
                    </div>
                    {skillError && (
                      <div className="settings-error" role="alert">
                        {skillError}
                      </div>
                    )}
                    {skills.length === 0 ? (
                      <div className="fallback-empty">Tanımlı skill yok.</div>
                    ) : (
                      <>
                        <div className="skill-list">
                          {skills.map((s) => (
                            <button
                              key={s.name}
                              type="button"
                              className={`skill-item${selectedSkill === s.name ? " active" : ""}`}
                              aria-label={`Skill seç: ${s.name}`}
                              aria-pressed={selectedSkill === s.name}
                              onClick={() => selectSkill(s)}
                            >
                              <strong>{s.name}</strong>
                              <span>{s.description}</span>
                            </button>
                          ))}
                        </div>
                        {selectedSkill && (
                          <div className="settings-field">
                            <label htmlFor="settings-skill-content" className="settings-label">
                              Skill içeriği ({selectedSkill})
                            </label>
                            <textarea
                              id="settings-skill-content"
                              className="settings-textarea"
                              rows={9}
                              value={skillContent}
                              onChange={(e) => {
                                setSkillContent(e.target.value);
                                setSkillStatus(null);
                              }}
                            />
                            <div className="settings-actions">
                              <button
                                type="button"
                                className="btn-primary"
                                onClick={() => void handleSaveSkill()}
                              >
                                Skill'i kaydet
                              </button>
                            </div>
                            {skillStatus && (
                              <div className="settings-saved" role="status">
                                {skillStatus}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </>
                )}
              </>
            )}

            {tab === "scheduled" && (
              <>
                {cronError && (
                  <div className="settings-error" role="alert">
                    {cronError}
                  </div>
                )}
                {cronStatus && (
                  <div className="settings-saved" role="status">
                    {cronStatus}
                  </div>
                )}
                {cronLoading ? (
                  <div className="settings-hint">Zamanlanmış görevler yükleniyor…</div>
                ) : cronJobs.length === 0 ? (
                  <div className="fallback-empty">Zamanlanmış görev yok.</div>
                ) : (
                  <div className="cron-list">
                    {cronJobs.map((job) => (
                      <div className="cron-item" key={job.id}>
                        <div className="model-item-head">
                          <div className="model-item-title">
                            <strong>{job.name || job.id}</strong>
                            <span className="fallback-id"> ({job.id})</span>
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={`Zamanlanmış görevi sil: ${job.name || job.id}`}
                            title="Sil"
                            onClick={() => void handleDeleteCron(job)}
                          >
                            ×
                          </button>
                        </div>
                        <div className="model-meta">
                          <span>zamanlama: {job.schedule}</span>
                          <span>sonraki: {formatTime(job.next_run)}</span>
                          <span>son çalışma: {formatTime(job.last_run)}</span>
                          <span>
                            durum: {job.last_status ?? "—"}
                            {job.enabled ? "" : " · kapalı"}
                          </span>
                          {job.last_error && <span>hata: {job.last_error}</span>}
                          {(job.prompt || job.script) && (
                            <span className="cron-prompt">
                              {job.prompt ? `prompt: ${job.prompt}` : `script: ${job.script}`}
                            </span>
                          )}
                        </div>
                        <div className="model-actions">
                          <button
                            type="button"
                            className="btn-secondary btn-small"
                            aria-label={`Şimdi çalıştır: ${job.name || job.id}`}
                            title="Şimdi çalıştır"
                            disabled={Boolean(cronRunning[job.id])}
                            onClick={() => void handleRunCron(job)}
                          >
                            {cronRunning[job.id] ? "Çalışıyor…" : "Şimdi çalıştır"}
                          </button>
                        </div>
                        {job.history && job.history.length > 0 && (
                          <div
                            className="cron-history"
                            aria-label={`Çalıştırma geçmişi: ${job.name || job.id}`}
                          >
                            <div className="cron-history-title">çalıştırma geçmişi</div>
                            {job.history.map((entry, index) => (
                              <div
                                key={`${entry.at}-${index}`}
                                className={`cron-history-row ${entry.status}`}
                              >
                                <span className="cron-history-time">{formatTime(entry.at)}</span>
                                <span className={`cron-history-status ${entry.status}`}>
                                  {entry.status === "ok" ? "başarılı" : "hata"}
                                </span>
                                <span className="cron-history-summary">{entry.summary}</span>
                                {entry.error && (
                                  <span className="cron-history-error">{entry.error}</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}

            {tab === "gateway" && (
              <>
                <div className="settings-subcard">
                  <div className="settings-readonly-head">
                    <span className="settings-label">Telegram gateway</span>
                    <span
                      className={`settings-pill${config.telegram?.configured ? " ok" : ""}`}
                      aria-label={`Telegram durumu: ${
                        config.telegram?.configured ? "yapılandırıldı" : "yapılandırılmadı"
                      }`}
                    >
                      {config.telegram?.configured ? "yapılandırıldı" : "yapılandırılmadı"}
                    </span>
                  </div>
                  <p className="settings-hint">
                    Çalışma durumu:{" "}
                    {config.telegram?.running ? "çalışıyor" : "çalışmıyor"} — gateway ayrı süreçte
                    `ulaq gateway` ile başlatılır.
                  </p>
                  <div className="gateway-status-row">
                    <span>Token</span>
                    <span
                      className={`settings-pill${config.telegram?.tokenConfigured ? " ok" : ""}`}
                      aria-label={`Telegram token: ${
                        config.telegram?.tokenConfigured ? "tanımlı" : "tanımlı değil"
                      }`}
                    >
                      {config.telegram?.tokenConfigured ? "tanımlı" : "tanımlı değil"}
                    </span>
                  </div>
                  <div className="gateway-status-row">
                    <span>Ortam değişkeni</span>
                    <span className="settings-mono">
                      {config.telegram?.tokenEnv || telegramTokenEnv || "—"}
                    </span>
                  </div>
                  <div className="gateway-status-row">
                    <span>İzinli kullanıcılar</span>
                    <span className="settings-mono">
                      {(config.telegram?.allowedUsers ?? []).join(", ") || "—"}
                    </span>
                  </div>
                </div>

                <div className="settings-field">
                  <label htmlFor="settings-telegram-env" className="settings-label">
                    Telegram token ortam değişkeni
                  </label>
                  <input
                    id="settings-telegram-env"
                    className="settings-input"
                    placeholder="ULAQ_TELEGRAM_TOKEN"
                    value={telegramTokenEnv}
                    onChange={(e) => {
                      setTelegramTokenEnv(e.target.value);
                      setSaved(false);
                    }}
                  />
                  <p className="settings-hint">
                    Token değeri gösterilmez; config.yaml'a ${"{ENV}"} referansı yazılır.
                  </p>
                </div>

                <div className="settings-field">
                  <label htmlFor="settings-telegram-users" className="settings-label">
                    Telegram izinli kullanıcılar
                  </label>
                  <input
                    id="settings-telegram-users"
                    className="settings-input"
                    placeholder="123456789, 987654321"
                    value={telegramAllowedUsers}
                    onChange={(e) => {
                      setTelegramAllowedUsers(e.target.value);
                      setSaved(false);
                    }}
                  />
                  <p className="settings-hint">Virgül veya boşlukla ayrılmış kullanıcı id'leri.</p>
                </div>
              </>
            )}
              </motion.div>
            </AnimatePresence>
          </div>

          {configTab && (
            <footer className="settings-footer">
              {error && (
                <div className="settings-error" role="alert">
                  {error}
                </div>
              )}
              {saved && (
                <div className="settings-saved" role="status">
                  Ayarlar kaydedildi.
                </div>
              )}
              <div className="settings-actions">
                <button type="button" className="btn-secondary" onClick={onClose}>
                  Vazgeç
                </button>
                <button type="submit" className="btn-primary" disabled={saving}>
                  {saving ? "Kaydediliyor…" : "Kaydet"}
                </button>
              </div>
            </footer>
          )}
        </form>
      </motion.section>
    </motion.div>
  );
}
