/**
 * Surec genelinde skill durumu.
 *
 * - Kapali skill id'leri config'den gelir (skills.disabled, restart'ta korunur) ve
 *   hem statik tarama (scanSkills) hem dinamik index (loadIndex/loadSkill) uygular.
 * - Lazy yukleme takibi: bu surectte hangi skill yuklendi / neden yuklenemedi.
 *   Arayuzdeki "yuklu / bekliyor / hata" durumu buradan okunur.
 */
const disabledIds = new Set<string>();
const loadedAt = new Map<string, string>();
const loadErrors = new Map<string, string>();

/** Config'deki kapali id listesini kaydeder (yenisi eskisin yerine gecer). */
export function setDisabledSkills(ids: Iterable<string>): void {
  disabledIds.clear();
  for (const id of ids) {
    const trimmed = String(id ?? '').trim();
    if (trimmed) disabledIds.add(trimmed);
  }
}

export function isSkillDisabled(id: string): boolean {
  return disabledIds.has(id);
}

/** Skill bu surecte basariyla lazy yuklendi (skill_view / skill_load). */
export function recordSkillLoaded(id: string, at = new Date()): void {
  loadedAt.set(id, at.toISOString());
  loadErrors.delete(id);
}

/** Skill yuklenemedi; arayuzde satir bazli hata olarak gosterilir. */
export function recordSkillLoadError(id: string, message: string): void {
  loadErrors.set(id, message);
}

export interface SkillRuntimeState {
  loaded: boolean;
  loadedAt?: string;
  /** Son yukleme hatasi; yoksa null. */
  error: string | null;
}

export function skillRuntimeState(id: string): SkillRuntimeState {
  const error = loadErrors.get(id);
  if (error !== undefined) return { loaded: false, error };
  const at = loadedAt.get(id);
  if (at === undefined) return { loaded: false, error: null };
  return { loaded: true, loadedAt: at, error: null };
}

/** Yukleme takibini sifirlar (skill klasoru degistiginde). */
export function clearSkillRuntime(): void {
  loadedAt.clear();
  loadErrors.clear();
}

/** Tum durumu sifirlar (testler icin). */
export function resetSkillState(): void {
  disabledIds.clear();
  clearSkillRuntime();
}
