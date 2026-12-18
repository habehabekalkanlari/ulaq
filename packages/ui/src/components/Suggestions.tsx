export interface Suggestion {
  title: string;
  description: string;
  prompt: string;
  glyph: string;
}

export const SUGGESTIONS: Suggestion[] = [
  {
    title: "Projeyi keşfet",
    description: "Çalışma klasöründeki dosyaları listele ve özetle",
    prompt: "Bulunduğum klasördeki dosyaları listele ve kısa bir özet çıkar.",
    glyph: "⌂",
  },
  {
    title: "Hafızayı kur",
    description: "Kalıcı notlarını ve tercihlerini USER.md'ye kaydet",
    prompt:
      "Hakkımda bildiklerini USER.md'ye kısaca kaydet: Türkçe konuşmayı seviyorum ve yerel modeller kullanıyorum.",
    glyph: "◈",
  },
  {
    title: "Web'de araştır",
    description: "Güncel bilgiyi kaynaklarıyla getir",
    prompt:
      "Bun'un SQLite FTS5 desteği hakkında kısa bir araştırma yap ve kaynakları özetle.",
    glyph: "◎",
  },
  {
    title: "Skill'leri göster",
    description: "Kurulu skill'leri listele ve birini aç",
    prompt: "Kurulu skill'leri listele ve birinin ne işe yaradığını açıkla.",
    glyph: "❖",
  },
];

export interface SuggestionsProps {
  onPick(prompt: string): void;
  cwd?: string;
  compact?: boolean;
}

export default function Suggestions({ onPick, cwd, compact }: SuggestionsProps) {
  return (
    <section className={`suggestions${compact ? " suggestions-compact" : ""}`}>
      <div className="suggestions-hero">
        <div className="hero-mark" aria-hidden="true">
          U
        </div>
        <h1>Merhaba. Bugün ne kuralım?</h1>
        <p className="hero-sub">
          Ulaq tamamen senin makinende çalışır. Hafızası, skill'leri ve sohbet geçmişi yerel
          dosyalarda kalır; terminal komutları onayından geçer.
        </p>
        {cwd && <p className="hero-cwd">{cwd}</p>}
      </div>

      <div className="suggestion-grid" role="group" aria-label="Öneri kartları">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.title}
            type="button"
            className="suggestion-card"
            onClick={() => onPick(s.prompt)}
            aria-label={`${s.title}: ${s.description}`}
          >
            <span className="suggestion-glyph" aria-hidden="true">
              {s.glyph}
            </span>
            <span className="suggestion-copy">
              <span className="suggestion-title">{s.title}</span>
              <span className="suggestion-desc">{s.description}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}
