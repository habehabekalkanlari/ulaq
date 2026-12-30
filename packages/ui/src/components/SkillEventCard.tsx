export type SkillEvent =
  | {
      type: "skill_search";
      query: string;
      resultCount: number;
      timestamp: string;
    }
  | {
      type: "skill_loaded";
      skillId: string;
      tokenEstimate: number;
      timestamp: string;
    };

export function SkillEventCard({ event }: { event: SkillEvent }) {
  const time = new Date(event.timestamp).toLocaleTimeString("tr-TR", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

  const isLoaded = event.type === "skill_loaded";

  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-[#333333] bg-[#202020] px-3 py-2 text-xs text-neutral-200 transition-colors hover:bg-[#2c2c2c]">
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          className={`h-2 w-2 shrink-0 rounded-full ${
            isLoaded ? "bg-[#ffaa00]" : "bg-[#ff5500]"
          }`}
        />
        <span className="font-mono text-[11px] uppercase tracking-wider text-neutral-400">
          {isLoaded ? "skill_loaded" : "skill_search"}
        </span>
        <span className="truncate font-medium text-white">
          {isLoaded ? event.skillId : `"${event.query}"`}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-3 font-mono text-[11px]">
        {isLoaded ? (
          <span className="rounded bg-[#2c2c2c] px-1.5 py-0.5 text-[#ffaa00]">
            ~{event.tokenEstimate} tok
          </span>
        ) : (
          <span className="rounded bg-[#2c2c2c] px-1.5 py-0.5 text-neutral-300">
            {event.resultCount} sonuç
          </span>
        )}
        <span className="text-neutral-500">{time}</span>
      </div>
    </div>
  );
}
