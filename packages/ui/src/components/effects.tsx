import { useEffect, useState, type ReactNode } from "react";
import { BotAvatar, type BotAvatarState, type BotAvatarType } from "bot-avatars";
import { MetalFx } from "metal-fx";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import type { AssistantItem, UiToolCall } from "../types";

/** Ulaq'ın tek vurgu rengi. Beam ve metal halkaları bu tondan beslenir. */
export const RED_ACCENT = "#e5484d";

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduced(mq.matches);
    onChange();
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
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

export function avatarTypeForProfile(avatar: string | undefined): BotAvatarType {
  const raw = (avatar ?? "").trim().toLowerCase();
  if (
    raw === "droid" ||
    raw === "mech" ||
    raw === "alien" ||
    raw === "cat" ||
    raw === "hexagon" ||
    raw === "ghost"
  ) {
    return raw;
  }
  return "droid";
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

const SEARCH_TOOLS = new Set(["web_search", "search", "websearch", "web-search"]);

export function toolActivity(tool: UiToolCall): OrbState | null {
  if (tool.status === "awaiting_approval") return "listening";
  if (tool.status !== "running" && tool.status !== "pending") return null;
  return SEARCH_TOOLS.has(tool.name) ? "searching" : "working";
}

/**
 * Bir asistan turunun ana göstergesi. Öncelik sırası:
 * onay > yedek model > aktif tool > cevap > düşünce > boşta.
 */
export function activityForItem(item: AssistantItem): OrbState | null {
  if (item.tools.some((tool) => tool.status === "awaiting_approval")) return "listening";
  if (!item.streaming) return null;

  const activeTool = [...item.tools]
    .reverse()
    .find((tool) => tool.status === "running" || tool.status === "pending");
  if (activeTool) return toolActivity(activeTool);

  if (item.fallbackNote && !item.text) return "connecting";
  if (item.text) return "composing";
  if (item.reasoning) return "solving";
  return "breathing";
}

const ACTIVITY_LABELS: Record<OrbState, string> = {
  solving: "Düşünüyor",
  searching: "Araştırıyor",
  working: "Çalışıyor",
  composing: "Yazıyor",
  connecting: "Bağlanıyor",
  listening: "Onay bekliyor",
  weaving: "Örüyor",
  breathing: "Hazır",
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
  const reduced = usePrefersReducedMotion();
  return (
    <span
      className={`status-orb status-orb-${size}${className ? ` ${className}` : ""}`}
      data-orb-state={state}
    >
      <ThinkingOrb
        state={state}
        size={size}
        theme="dark"
        paused={reduced}
        aria-label={label ?? activityLabel(state)}
      />
    </span>
  );
}

export interface AgentAvatarProps {
  role?: string;
  type?: BotAvatarType;
  active?: boolean;
  size?: number;
  idleMs?: number;
  label?: string;
  className?: string;
}

/** Koyu gövdeli, küçük agent avatarı. Çalışırken working, uzun boşlukta sleeping. */
export function AgentAvatar({
  role = "",
  type,
  active = false,
  size = 24,
  idleMs = 60_000,
  label,
  className,
}: AgentAvatarProps) {
  const reduced = usePrefersReducedMotion();
  const idle = useIdleSleep(active, idleMs);
  const state = avatarStateFor(active, idle);
  const resolved = type ?? avatarTypeForRole(role);

  return (
    <span
      className={`agent-avatar${className ? ` ${className}` : ""}`}
      data-avatar-type={resolved}
      data-avatar-state={state}
    >
      <BotAvatar
        type={resolved}
        state={state}
        size={size}
        theme="dark"
        color="#2a2a2f"
        ink="#f0f0f2"
        brightness={0.85}
        saturation={0.35}
        shading="plastic"
        interactive={false}
        paused={reduced}
        aria-label={label ?? `${role || resolved} avatarı`}
      />
    </span>
  );
}

export interface MetalRingProps {
  children: ReactNode;
  variant?: "button" | "circle";
  className?: string;
}

/** WebGL yoksa çocuğu olduğu gibi bırakan metal halka. */
export function MetalRing({ children, variant = "button", className }: MetalRingProps) {
  const reduced = usePrefersReducedMotion();
  return (
    <MetalFx
      variant={variant}
      preset="silver"
      theme="dark"
      paused={reduced}
      borderRadius={variant === "circle" ? 999 : 16}
      strength={0.9}
      className={className}
    >
      {children}
    </MetalFx>
  );
}

/** Üst çubuktaki Ulaq logosu. Metal efekt yalnızca logo ve gönder butonunda. */
export function BrandMark() {
  return (
    <MetalRing variant="circle" className="brand-metal">
      <span className="brand-mark" aria-hidden="true">
        U
      </span>
    </MetalRing>
  );
}
