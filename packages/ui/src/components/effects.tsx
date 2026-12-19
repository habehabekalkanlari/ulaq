import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BotAvatar, type BotAvatarShading, type BotAvatarState, type BotAvatarType } from "bot-avatars";
import { DistortionWave } from "distortion-waves";
import { ImageGeneration, type ImageGenerationHandle } from "img-fx";
import { Liquid } from "liquid-gooey";
import {
  MetalFx,
  MetalText,
  setCursorLightConfig,
  setSharedPreset,
} from "metal-fx";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import { VoiceBeam, useMicrophone } from "voice-glow";
import { VoiceRing } from "voice-ring";
import type { AssistantItem, BotAvatarKind, UiToolCall } from "../types";

/** Tüm efektler varsayılan gökkuşağı paletini kullanır. */
export const COLORFUL = "colorful" as const;

/** img-fx mozaik paleti: renkli, iri pikselli çözülme. */
export const MOSAIC_COLORS = [
  "#ff2d6f",
  "#ff8a3d",
  "#ffe14d",
  "#45e06f",
  "#3ec7ff",
  "#7c5cff",
  "#ff5ce1",
];

/** Efektlerin kullandığı tüm gövde tipleri. */
export const AVATAR_TYPES: BotAvatarType[] = [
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
];

export const AVATAR_SHADINGS: Array<{ value: BotAvatarShading; label: string }> = [
  { value: "fabric", label: "Kürklü" },
  { value: "plastic", label: "Parlak" },
  { value: "crisp", label: "Keskin" },
  { value: "smooth", label: "Yumuşak" },
  { value: "flat", label: "Düz" },
];

const AVATAR_TYPE_SET = new Set<string>(AVATAR_TYPES);
const AVATAR_SHADING_SET = new Set<string>(AVATAR_SHADINGS.map((s) => s.value));

/**
 * Sekme arka plandayken true. Efektler yalnızca bu durumda duraklatılır:
 * görünürlük (IntersectionObserver) ve prefers-reduced-motion dikkate alınmaz;
 * kullanıcı sürekli hareketli, renkli efekti istiyor.
 */
export function useTabHidden(): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.hidden);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => setHidden(document.hidden);
    onChange();
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  return hidden;
}

let metalCursorConfigured = false;

/**
 * Metal efektleri: chromatic preset + fare yaklaşınca gezinen ışık.
 * MetalFx bileşeni pointer takibini kendisi başlatır; burada yalnızca
 * cursor-light ayarlarını açarız (sayfa üstü parıltı + halka catch-light).
 */
function configureMetalGlow(): void {
  if (metalCursorConfigured || typeof window === "undefined") return;
  metalCursorConfigured = true;
  try {
    setSharedPreset("chromatic", "dark");
    setCursorLightConfig({
      enabled: true,
      cursor: false,
      spill: true,
      spillRadius: 64,
      spillStrength: 0.9,
      spillSaturation: 1.7,
      spillOffset: 0.25,
      spillInside: 0.9,
      catchLight: true,
      catchGain: 1.7,
      catchFollow: 0.35,
      reach: 96,
      fadeMs: 160,
    });
  } catch {
    /* WebGL yoksa MetalFx zaten sade içeriğe düşer */
  }
}

function useMetalGlow(): void {
  useEffect(() => {
    configureMetalGlow();
  }, []);
}

/** Alt agent rolüne göre avatar gövdesi. */
export function avatarTypeForRole(role: string): BotAvatarType {
  const value = role.toLocaleLowerCase("tr");
  if (value.includes("kod") || value.includes("mech")) return "mech";
  if (value.includes("elestir") || value.includes("eleştir") || value.includes("review")) {
    return "alien";
  }
  if (value.includes("arastir") || value.includes("araştır") || value.includes("research")) {
    return "cat";
  }
  if (value.includes("test")) return "hexagon";
  if (value.includes("hata") || value.includes("bug") || value.includes("ghost")) return "ghost";
  return "droid";
}

/** Profildeki gövde adını bot-avatars tipine çevirir; bilinmeyen droid'dir. */
export function avatarTypeForProfile(avatar: string | undefined): BotAvatarType {
  const raw = (avatar ?? "").trim().toLowerCase();
  return AVATAR_TYPE_SET.has(raw) ? (raw as BotAvatarType) : "droid";
}

/** Profildeki yüzey adını çözer; boşsa kürk. */
export function avatarShadingFor(shading: string | undefined): BotAvatarShading {
  const raw = (shading ?? "").trim().toLowerCase();
  return AVATAR_SHADING_SET.has(raw) ? (raw as BotAvatarShading) : "fabric";
}

export function avatarStateFor(active: boolean, idle: boolean): BotAvatarState {
  if (active) return "working";
  return idle ? "sleeping" : "default";
}

/** Uzun süre iş gelmezse avatarı uyku durumuna geçirir. */
export function useIdleSleep(active: boolean, idleMs: number): boolean {
  const [idle, setIdle] = useState(false);

  useEffect(() => {
    setIdle(false);
    if (active) return;
    if (idleMs <= 0) {
      setIdle(true);
      return;
    }
    const timer = setTimeout(() => setIdle(true), idleMs);
    return () => clearTimeout(timer);
  }, [active, idleMs]);

  return idle;
}



const SEARCH_TOOLS = new Set([
  "web_search",
  "search",
  "websearch",
  "web-search",
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_screenshot",
]);

const EDIT_TOOLS = new Set(["write_file", "edit_file", "apply_patch", "patch"]);
const TERMINAL_TOOLS = new Set(["terminal", "bash", "shell", "run_command"]);

/** Tool adını 9 orb durumundan birine eşler. */
export function orbStateForTool(name: string): OrbState {
  const tool = name.trim().toLowerCase();
  if (SEARCH_TOOLS.has(tool)) return "searching";
  if (TERMINAL_TOOLS.has(tool)) return "working";
  if (EDIT_TOOLS.has(tool)) return "shaping";
  if (tool === "delegate_task" || tool.includes("subagent")) return "weaving";
  return "working";
}

/** Tek çağrının durumu; onay bekleyen çağrı breathing, bitmiş çağrı null. */
export function toolActivity(tool: UiToolCall): OrbState | null {
  if (tool.status === "awaiting_approval") return "breathing";
  if (tool.status !== "running" && tool.status !== "pending") return null;
  return orbStateForTool(tool.name);
}

/**
 * Bir asistan turunun ana göstergesi. Öncelik sırası:
 * onay > dinleme > aktif tool > alt agent > yedek model > cevap > düşünce > boşta.
 */
export function activityForItem(item: AssistantItem, listening = false): OrbState | null {
  if (item.tools.some((tool) => tool.status === "awaiting_approval")) return "breathing";
  if (!item.streaming) return null;
  if (listening) return "listening";

  const activeTool = [...item.tools]
    .reverse()
    .find((tool) => tool.status === "running" || tool.status === "pending");
  if (activeTool) return toolActivity(activeTool);

  if ((item.subagents ?? []).some((s) => s.status === "running")) return "weaving";
  if (item.fallbackNote && !item.text) return "connecting";
  if (item.text) return "composing";
  if (item.reasoning) return "solving";
  return "breathing";
}

const ACTIVITY_LABELS: Record<OrbState, string> = {
  solving: "Planlıyor",
  searching: "Araştırıyor",
  working: "Çalışıyor",
  composing: "Yazıyor",
  connecting: "Bağlanıyor",
  listening: "Dinliyor",
  weaving: "Örüyor",
  breathing: "Onay bekliyor",
  shaping: "Şekillendiriyor",
};

export function activityLabel(state: OrbState): string {
  return ACTIVITY_LABELS[state];
}

export interface StatusOrbProps {
  state: OrbState;
  size?: 20 | 32 | 64;
  label?: string;
  className?: string;
}

/** Monokrom düşünce orb'u; 20px satır içi, 64px ana gösterge. */
export function StatusOrb({ state, size = 20, label, className }: StatusOrbProps) {
  const hidden = useTabHidden();
  return (
    <span
      className={`status-orb status-orb-${size}${className ? ` ${className}` : ""}`}
      data-orb-state={state}
    >
      <ThinkingOrb
        state={state}
        size={size}
        theme="dark"
        paused={hidden}
        aria-label={label ?? activityLabel(state)}
      />
    </span>
  );
}

export interface AgentAvatarProps {
  role?: string;
  type?: BotAvatarType;
  /** Kürk/parlak yüzey; verilmezse fabric. */
  shading?: BotAvatarShading | string;
  /** Bot profili rengi; verilmezse koyu gövde. */
  color?: string;
  active?: boolean;
  size?: number;
  idleMs?: number;
  label?: string;
  className?: string;
  /** Pointer play (bakış takibi, tıklayınca zıplama). Varsayılan açık. */
  interactive?: boolean;
}

/** Koyu gövdeli, küçük agent avatarı. Çalışırken working, uzun boşlukta sleeping. */
export function AgentAvatar({
  role = "",
  type,
  shading,
  color,
  active = false,
  size = 24,
  idleMs = 60_000,
  label,
  className,
  interactive = true,
}: AgentAvatarProps) {
  const hidden = useTabHidden();
  const idle = useIdleSleep(active, idleMs);
  const state = avatarStateFor(active, idle);
  const resolved = type ?? avatarTypeForRole(role);
  const surface = shading ? avatarShadingFor(shading) : "fabric";

  return (
    <span
      className={`agent-avatar${className ? ` ${className}` : ""}`}
      data-avatar-type={resolved}
      data-avatar-state={state}
      data-avatar-shading={surface}
    >
      <BotAvatar
        type={resolved}
        state={state}
        size={size}
        theme="dark"
        color={color}
        brightness={1}
        saturation={1.6}
        shading={surface}
        interactive={interactive}
        paused={hidden}
        aria-label={label ?? `${role || resolved} avatarı`}
      />
    </span>
  );
}

/** WebGL yoksa çocuğu olduğu gibi bırakan metal halka. */
export interface MetalRingProps {
  children: ReactNode;
  variant?: "button" | "circle";
  className?: string;
}

export function MetalRing({ children, variant = "button", className }: MetalRingProps) {
  const hidden = useTabHidden();
  useMetalGlow();
  return (
    <div className={className ? `metal-host ${className}` : "metal-host"}>
      <MetalFx
        variant={variant}
        preset="chromatic"
        theme="dark"
        paused={hidden}
        borderRadius={variant === "circle" ? 999 : 16}
        strength={1}
        glowGain={1.9}
        ringCssPx={variant === "circle" ? 3 : 2}
        shaderScale={variant === "circle" ? 1.8 : 2}
        innerShadow
        className="metal-ring"
      >
        {children}
      </MetalFx>
    </div>
  );
}

/** Üst çubuktaki Ulaq logosu: MetalText dokusu. */
export function BrandMark() {
  const hidden = useTabHidden();
  useMetalGlow();
  return (
    <span className="brand-metal" data-metal-paused={hidden ? "true" : "false"}>
      <MetalText
        font="600 22px/1 system-ui, sans-serif"
        color="#f4f4f8"
        theme="dark"
        strength={1}
        metalOpacity={0.92}
        shaderScale={2.6}
        glow
        glowGain={2.2}
        className="brand-mark"
      >
        U
      </MetalText>
    </span>
  );
}

/** Model/provider rozeti: kompakt etiket + belirgin chromatic metal halka. */
export function ModelBadge({ label, className }: { label: string; className?: string }) {
  const hidden = useTabHidden();
  useMetalGlow();
  const short = label.length > 22 ? `${label.slice(0, 20)}…` : label;
  return (
    <span
      className={`model-badge${className ? ` ${className}` : ""}`}
      data-metal-paused={hidden ? "true" : "false"}
    >
      <MetalFx
        variant="button"
        preset="chromatic"
        theme="dark"
        paused={hidden}
        strength={1}
        glowGain={1.9}
        ringCssPx={2}
        shaderScale={2}
        borderRadius={8}
        innerShadow
        className="model-badge-metal"
      >
        <span className="model-badge-label" title={label}>
          {short}
        </span>
      </MetalFx>
    </span>
  );
}



/**
 * Composer'ın altındaki ses ışını. Mikrofon kapalıyken hiç çizilmez.
 * Ses hiçbir yere gönderilmez, yalnızca görsel analiz yapılır.
 */
export function ComposerVoiceBeam({
  active,
  stream,
  children,
}: {
  active: boolean;
  stream: MediaStream | null;
  children: ReactNode;
}) {
  const hidden = useTabHidden();
  if (!active) return <>{children}</>;
  return (
    <div className="composer-voice">
      <VoiceBeam
        type="default"
        theme="dark"
        colorVariant={COLORFUL}
        stream={stream}
        active={active}
        paused={hidden}
        idle={0.45}
        breatheDuration={3.4}
        reach={1.8}
        spread={1.25}
        brightness={1.4}
        saturation={1.5}
        glowSize={1.2}
        borderRadius={16}
        strength={1}
      >
        {children}
      </VoiceBeam>
    </div>
  );
}

/** Sohbet alanında dinleme halkası. */
export function ListeningRing({
  active,
  stream,
}: {
  active: boolean;
  stream: MediaStream | null;
}) {
  const hidden = useTabHidden();
  if (!active) return null;
  return (
    <div className="listening-ring" role="status" aria-label="Ses dinleniyor">
      <VoiceRing
        type="ring"
        state="listening"
        size={140}
        stream={stream}
        theme="dark"
        paused={hidden}
        hoverBend={0.7}
      />
    </div>
  );
}

/** Mikrofon izni + akışı. İzin reddedilirse `error` dolar. */
export interface VoiceSession {
  active: boolean;
  stream: MediaStream | null;
  state: string;
  supported: boolean;
  error: string | null;
  toggle: () => Promise<void>;
  stop: () => void;
}

export function useVoiceSession(): VoiceSession {
  const mic = useMicrophone();
  const [active, setActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const micRef = useRef(mic);
  micRef.current = mic;

  const stop = useCallback(() => {
    setActive(false);
    micRef.current.stop();
  }, []);

  const toggle = useCallback(async () => {
    if (activeRef.current) {
      stop();
      return;
    }
    const current = micRef.current;
    if (!current.supported) {
      setError("Bu tarayıcı mikrofonu desteklemiyor.");
      return;
    }
    setError(null);
    const stream = await current.start();
    if (stream) {
      setActive(true);
      return;
    }
    setError(
      current.error?.name === "NotAllowedError"
        ? "Mikrofon izni verilmedi; ses dinleme kapalı."
        : "Mikrofon açılamadı; ses dinleme kapalı.",
    );
  }, [stop]);

  // Sekme arka plana düşünce dinlemeyi bırak: görünmeyen efekt çalışmasın.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.hidden && activeRef.current) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [stop]);

  // Bileşen sökülürken mikrofonu bırak.
  useEffect(() => () => micRef.current.stop(), []);

  return {
    active,
    stream: active ? mic.stream : null,
    state: active ? mic.state : "idle",
    supported: mic.supported,
    error,
    toggle,
    stop,
  };
}

interface VoiceContextValue {
  listening: boolean;
  stream: MediaStream | null;
  toggle: () => Promise<void>;
  stop: () => void;
}

const VOICE_DEFAULTS: VoiceContextValue = {
  listening: false,
  stream: null,
  toggle: async () => {},
  stop: () => {},
};

const VoiceContext = createContext<VoiceContextValue>(VOICE_DEFAULTS);

export function VoiceProvider({ value, children }: { value: VoiceSession; children: ReactNode }) {
  const memo = useMemo<VoiceContextValue>(
    () => ({
      listening: value.active,
      stream: value.stream,
      toggle: value.toggle,
      stop: value.stop,
    }),
    [value.active, value.stream, value.toggle, value.stop],
  );
  return <VoiceContext.Provider value={memo}>{children}</VoiceContext.Provider>;
}

export function useVoice(): VoiceContextValue {
  return useContext(VoiceContext);
}

/**
 * Yüklenen görseli pixels-organic mozaiğinden çözerek gösterir. Görsel hazır
 * olunca `triggerReveal({ hold: 'manual' })` çağrılır; otomatik döngü yok.
 */
export function RevealImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const hidden = useTabHidden();
  const webgl = useMemo(() => hasWebGL(), []);
  const handle = useRef<ImageGenerationHandle | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      handle.current?.triggerReveal({ hold: "manual" });
    }, 60);
    return () => clearTimeout(timer);
  }, [src]);

  // WebGL yoksa (ya da test ortamında) düz görsel: efekt sessizce atlanır.
  if (!webgl) {
    return <img src={src} alt={alt} className={`reveal-image${className ? ` ${className}` : ""}`} />;
  }

  return (
    <div className={`reveal-image${className ? ` ${className}` : ""}`}>
      <ImageGeneration
        ref={handle}
        preset="pixels-organic"
        theme="dark"
        strength={1}
        pixelScale={2.6}
        colors={MOSAIC_COLORS}
        cardBg="#0c0c11"
        images={[src]}
        autoReveal={false}
        borderRadius={10}
        paused={hidden}
      >
        <img src={src} alt={alt} />
      </ImageGeneration>
    </div>
  );
}

/** Görsel yüklenirken mozaik oynatan iskelet. */
export function LoadingMosaic({ className }: { className?: string }) {
  const hidden = useTabHidden();
  const webgl = useMemo(() => hasWebGL(), []);
  if (!webgl) {
    return (
      <div
        className={`loading-mosaic${className ? ` ${className}` : ""}`}
        aria-label="Görsel yükleniyor"
      >
        <div className="loading-mosaic-body" />
      </div>
    );
  }
  return (
    <div
      className={`loading-mosaic${className ? ` ${className}` : ""}`}
      aria-label="Görsel yükleniyor"
    >
      <ImageGeneration
        preset="pixels-organic"
        theme="dark"
        strength={1}
        pixelScale={3.2}
        colors={MOSAIC_COLORS}
        cardBg="#0c0c11"
        images={[]}
        autoReveal={false}
        borderRadius={10}
        paused={hidden}
      >
        <div className="loading-mosaic-body" />
      </ImageGeneration>
    </div>
  );
}

/** Tek görsel: hazır olana kadar mozaik, sonra çözülerek gerçek görsel. */
export function ProgressiveImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [ready, setReady] = useState(false);
  const webgl = useMemo(() => hasWebGL(), []);
  useEffect(() => {
    setReady(false);
  }, [src]);
  if (!webgl) {
    return <img src={src} alt={alt} className={`reveal-image${className ? ` ${className}` : ""}`} />;
  }
  if (ready) return <RevealImage src={src} alt={alt} className={className} />;
  return (
    <span className={`progressive-image${className ? ` ${className}` : ""}`}>
      <LoadingMosaic />
      <img
        src={src}
        alt={alt}
        className="progressive-image-probe"
        onLoad={() => setReady(true)}
        onError={() => setReady(true)}
      />
    </span>
  );
}

/** Liquid.Item'ı Sidebar gibi bileşenlerin kullanabilmesi için dışa ver. */
export const LiquidItem = Liquid.Item;

/**
 * Sol paneldeki bot avatarı grubu: komşu avatarlar morph ile birleşip ayrılır.
 * Görünür goo yüzeyi (surface-2) + gölge ile jöle bağı seçilir; metin katmanı
 * net kalır.
 */
export function LiquidAvatarGroup({ children }: { children: ReactNode }) {
  return (
    <Liquid
      className="liquid-avatar-group"
      fill="var(--surface-2)"
      shadow="0 3px 12px rgba(0, 0, 0, 0.5)"
      blur={6}
      contrast={18}
      waviness={1.6}
      wavinessFreq={0.02}
      filterPadding={28}
    >
      {children}
    </Liquid>
  );
}


/** WebGL2/1 bağlamı alınabiliyor mu? Efektler yoksa sessizce atlanır. */
export function hasWebGL(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(
      canvas.getContext("webgl2") ||
        canvas.getContext("webgl") ||
        canvas.getContext("experimental-webgl"),
    );
  } catch {
    return false;
  }
}

/**
 * Dalga geçişi sarmalayıcısı. `trigger` her değiştiğinde renkli dalga bir kez
 * oynar. WebGL yoksa çocukları olduğu gibi bırakır.
 */
export function WaveTransition({
  trigger,
  type,
  className,
  children,
}: {
  trigger: number;
  type: "center" | "horizontal" | "vertical";
  className?: string;
  children: ReactNode;
}) {
  const supported = useMemo(() => hasWebGL(), []);
  const [revealed, setRevealed] = useState(false);
  const firstRun = useRef(true);

  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    if (!supported) return;
    setRevealed((v) => !v);
  }, [trigger, supported]);

  if (!supported) {
    return <div className={className}>{children}</div>;
  }

  return (
    <DistortionWave
      className={className}
      type={type}
      revealed={revealed}
      palette={COLORFUL}
      cornerRadius={12}
      reducedMotion="never"
    >
      {children}
    </DistortionWave>
  );
}
