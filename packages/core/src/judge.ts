import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { buildFallbackChain, type UlaqConfig } from "./config";
import { sanitizeLessonText } from "./lessons";
import { errorMessage, logError } from "./log";
import { streamCompletion, streamWithFallback, type ProviderFn } from "./provider";

export type JudgeStatus = "onaylandi" | "reddedildi";

export interface JudgeDecision {
  approved: boolean;
  reason: string;
}

export interface ToolEvidence {
  name: string;
  args: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export interface FileEvidence {
  path: string;
  exists: boolean;
  content: string;
  source: string;
}

export interface TestEvidence {
  command: string;
  output: string;
  ok: boolean;
}

export interface ResearchEvidence {
  source: string;
  snippet: string;
}

export interface ToolCallEvidence {
  name: string;
  target: string;
  output: string;
  isError: boolean;
}

export interface JobEvidence {
  files: FileEvidence[];
  tests: TestEvidence[];
  research: ResearchEvidence[];
  tools: ToolCallEvidence[];
  userDenied: boolean;
}

/** Tek bir tool çıktısının yargıç promptuna giren azami karakter sayısı. */
export const TOOL_OUTPUT_LIMIT = 2000;

export interface JobExpectations {
  file: boolean;
  test: boolean;
  research: boolean;
}

const TR_MAP: Record<string, string> = {
  İ: "i",
  I: "ı",
  Ç: "ç",
  Ğ: "ğ",
  Ö: "ö",
  Ş: "ş",
  Ü: "ü",
};

function trLower(text: string): string {
  return String(text ?? "")
    .replace(/[İIÇĞÖŞÜ]/g, (ch) => TR_MAP[ch] ?? ch)
    .toLocaleLowerCase("tr");
}

const FILE_EXT_ALT =
  "txt|md|json|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|css|scss|html|vue|svelte|yml|yaml|toml|csv|log|sh|sql|xml|env|ini|conf|lock";

const FILE_EXT_RE = new RegExp(
  `(?:\\/|(?:^|[\\s"'\`]))([A-Za-z0-9_./-]+\\.(?:${FILE_EXT_ALT}))(?:$|[\\s"'\`.,;:)!?])`,
  "i",
);

// Görev metnindeki dosya yollarını yakalar; mutlak yollarda baştaki "/" korunur.
const TASK_FILE_RE = new RegExp(
  `(?:^|[\\s"'\`])((?:(?:~|\\.{1,2})?\\/)?[A-Za-z0-9_./-]+\\.(?:${FILE_EXT_ALT}))(?:$|[\\s"'\`.,;:)!?])`,
  "gi",
);

const TEST_COMMAND_RE =
  /\b(pytest|jest|vitest|bun\s+test|npm\s+test|pnpm\s+test|yarn\s+test|go\s+test|cargo\s+test|mocha|ava|make\s+test|phpunit|rspec|dotnet\s+test|mvn\s+test|gradle\s+test)\b/i;

export function isTestCommand(command: string): boolean {
  return TEST_COMMAND_RE.test(command);
}

function isTestFailure(output: string): boolean {
  return (
    /(?:^|\n)\s*fail(?:ed|ure)?\b/i.test(output) ||
    /\b[1-9]\d*\s+fail(?:ed|ure)?s?\b/i.test(output) ||
    /\b[1-9]\d*\s+test(?:s)?\s+failed\b/i.test(output)
  );
}

/** Tool çağrısının hedefi: dosya yolu, komut, sorgu ya da URL. */
export function toolCallTarget(call: ToolEvidence): string {
  const args = call.args ?? {};
  for (const key of ["path", "command", "query", "url", "name", "url_or_query"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const compact = JSON.stringify(args ?? {});
  return compact && compact !== "{}" ? compact.slice(0, 160) : "";
}

/** Kanıt metnini sınıra göre kırpar; sınır altındaysa metne dokunmaz (aynen kalır). */
export function clipEvidence(text: string, limit: number): string {
  const raw = String(text ?? "");
  if (raw.length <= limit) return raw;
  return `${raw.slice(0, limit)}\n… (kısaltıldı, toplam ${raw.length} karakter)`;
}

export function extractTaskFilePaths(task: string): string[] {
  const out: string[] = [];
  const re = new RegExp(TASK_FILE_RE.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(task)) !== null) {
    const raw = match[1].replace(/^["'`]+|["'`]+$/g, "");
    if (raw && !out.includes(raw)) out.push(raw);
  }
  return out;
}

export function analyzeTaskExpectations(
  task: string,
  calls: ToolEvidence[] = [],
): JobExpectations {
  const lower = trLower(task);
  const fileByTask =
    FILE_EXT_RE.test(task) ||
    /\b(dosya|dosyayı|dosyaya|dosyadan|klasör|klasörü|dizin|dizini|kaydet)\b/.test(lower);
  const fileByTool = calls.some(
    (c) => !c.isError && (c.name === "write_file" || c.name === "read_file"),
  );
  const testByTask =
    /\b(testleri|testler|test\s+yaz|test\s+çalıştır|test\s+et|testi\s+çalıştır|birim\s+test|entegrasyon\s+test|pytest|jest|vitest|bun\s+test|npm\s+test|go\s+test|cargo\s+test)\b/.test(
      lower,
    );
  const testByTool = calls.some(
    (c) =>
      c.name === "terminal" &&
      typeof c.args.command === "string" &&
      isTestCommand(c.args.command),
  );
  const researchByTask =
    /\b(araştır|araştırma|araştırır|kaynak|kaynağı|kaynakça|kaynakları|referans|referanslı)\b/.test(
      lower,
    );
  const researchByTool = calls.some(
    (c) =>
      !c.isError &&
      (c.name === "web_search" || c.name === "browser_open" || c.name === "browser_read"),
  );
  return {
    file: fileByTask || fileByTool,
    test: testByTask || testByTool,
    research: researchByTask || researchByTool,
  };
}

function readFileSnippet(cwd: string, relPath: string, source: string): FileEvidence | null {
  const clean = String(relPath ?? "").trim();
  if (!clean) return null;
  const full = isAbsolute(clean) ? clean : resolve(cwd, clean);
  try {
    if (!existsSync(full) || statSync(full).isDirectory()) {
      return { path: clean, exists: false, content: "", source };
    }
    const raw = readFileSync(full, "utf8");
    return {
      path: clean,
      exists: true,
      content: raw.slice(0, 2000),
      source,
    };
  } catch {
    return { path: clean, exists: false, content: "", source };
  }
}

/** İşin araç çağrılarından ve diskten bağımsız kanıt toplar (bot iddiasına güvenmez). */
export function gatherJobEvidence(input: {
  cwd: string;
  task: string;
  calls: ToolEvidence[];
  claim?: string;
}): JobEvidence {
  const files: FileEvidence[] = [];
  const tests: TestEvidence[] = [];
  const research: ResearchEvidence[] = [];
  const tools: ToolCallEvidence[] = [];
  let userDenied = false;

  const addFile = (item: FileEvidence | null) => {
    if (!item) return;
    if (
      !files.some(
        (f) => f.path === item.path && f.exists === item.exists && f.source === item.source,
      )
    ) {
      files.push(item);
    }
  };

  for (const call of input.calls) {
    const args = call.args ?? {};
    const output = String(call.output ?? "");
    if (
      call.isError &&
      /kullanıcı bu tool çağrısını reddetti|kullanıcı tarafından reddedildi/i.test(output)
    ) {
      userDenied = true;
    }
    tools.push({
      name: call.name,
      target: toolCallTarget(call),
      output,
      isError: Boolean(call.isError),
    });

    if (call.name === "write_file" && !call.isError) {
      const path = typeof args.path === "string" ? args.path : "";
      addFile(readFileSnippet(input.cwd, path, "write_file"));
    } else if (call.name === "read_file" && !call.isError) {
      const path = typeof args.path === "string" ? args.path : "";
      const fromDisk = readFileSnippet(input.cwd, path, "read_file");
      addFile(
        fromDisk ?? {
          path,
          exists: output.trim().length > 0,
          content: output.slice(0, 2000),
          source: "read_file",
        },
      );
    } else if (call.name === "terminal") {
      const command = typeof args.command === "string" ? args.command : "";
      if (isTestCommand(command)) {
        tests.push({
          command,
          output: output.slice(0, 2000),
          ok: !call.isError && output.trim().length > 0 && !isTestFailure(output),
        });
      } else if (!call.isError) {
        // Terminal ile dosya yazıldıysa (>, touch) çıktıyı değil diskteki dosyayı kanıt say.
        const pathMatches = [
          ...command.matchAll(/(?:>|touch\s+|tee\s+)\s*["']?([A-Za-z0-9_./-]+)["']?/g),
        ]
          .map((m) => m[1])
          .filter(Boolean);
        for (const p of pathMatches) {
          if (/^\/dev\//.test(p) || p === "&1" || p === "&2") continue;
          addFile(readFileSnippet(input.cwd, p, "terminal"));
        }
      }
    } else if (
      (call.name === "web_search" ||
        call.name === "browser_open" ||
        call.name === "browser_read") &&
      !call.isError
    ) {
      const source =
        typeof args.query === "string"
          ? args.query
          : typeof args.url === "string"
            ? args.url
            : call.name;
      const snippet = output.replace(/\s+/g, " ").trim().slice(0, 800);
      if (snippet.length > 0) research.push({ source, snippet });
    }
  }

  for (const path of extractTaskFilePaths(input.task)) {
    addFile(readFileSnippet(input.cwd, path, "task"));
  }

  return { files, tests, research, tools, userDenied };
}

export function missingEvidence(expect: JobExpectations, evidence: JobEvidence): string[] {
  const missing: string[] = [];
  if (expect.file && !evidence.files.some((f) => f.exists)) missing.push("dosya çıktısı");
  if (expect.test && !evidence.tests.some((t) => t.ok)) missing.push("test çıktısı");
  if (expect.research && !evidence.research.some((r) => r.snippet.trim().length > 0)) {
    missing.push("kaynak");
  }
  return missing;
}

/** Yargıcın koşup koşmayacağına karar verir: sohbet cevaplarına yargıç yok. */
export function shouldJudgeJob(input: {
  task: string;
  calls?: ToolEvidence[];
  claim?: string;
  cwd?: string;
}): boolean {
  const calls = input.calls ?? [];
  const expect = analyzeTaskExpectations(input.task, calls);
  if (!expect.file && !expect.test && !expect.research) return false;
  const evidence = gatherJobEvidence({
    cwd: input.cwd ?? process.cwd(),
    task: input.task,
    calls,
    claim: input.claim,
  });
  // Kullanıcı onayı reddettiyse iş kullanıcı tarafından durdurulmuştur; yargıç koşmaz.
  if (evidence.userDenied) return false;
  return true;
}

export function buildJudgePrompt(input: {
  task: string;
  claim: string;
  expectations: JobExpectations;
  evidence: JobEvidence;
}): { system: string; user: string } {
  const system = [
    "You are an independent judge for an AI agent job.",
    "You answer only two questions: was the requested outcome actually produced, and what is the concrete evidence?",
    "Never trust the bot's claim or reasoning. Use ONLY the provided evidence: disk files read back, test command outputs, research sources, and the recorded tool calls (name, target, output).",
    "The 'Araç çağrıları' section lists every tool call with its name, target and output; the read_file output there is the content actually read.",
    "If the required evidence (file content, test output, or research source) is missing or insufficient, reject.",
    "Return ONLY a JSON object with this shape:",
    '{"approved": true|false, "reason": "tek cümle Türkçe gerekçe"}',
    "Rules:",
    "- reason must be ONE short Turkish sentence.",
    "- approved=false if any requested file/test/research output lacks concrete evidence.",
    "- approved=true only when the evidence directly proves the requested outcome.",
  ].join("\n");

  const exp = [
    input.expectations.file ? "dosya" : "",
    input.expectations.test ? "test" : "",
    input.expectations.research ? "araştırma/kaynak" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const evidenceLines: string[] = [];
  if (input.evidence.tools.length > 0) {
    evidenceLines.push("### Araç çağrıları (ad, hedef, çıktı)");
    for (const t of input.evidence.tools) {
      const out = clipEvidence(t.output, TOOL_OUTPUT_LIMIT);
      evidenceLines.push(
        `- ${t.name}${t.isError ? " [hata]" : ""} → ${t.target || "(hedef yok)"}\n${
          out.trim().length > 0 ? out : "(çıktı yok)"
        }`,
      );
    }
  }
  if (input.evidence.files.length > 0) {
    evidenceLines.push("### Dosya kanıtları");
    for (const f of input.evidence.files) {
      evidenceLines.push(
        `- ${f.path} [${f.source}] ${f.exists ? "VAR" : "YOK"}${
          f.exists ? `:\n${f.content.slice(0, 1200) || "(boş dosya)"}` : ""
        }`,
      );
    }
  }
  if (input.evidence.tests.length > 0) {
    evidenceLines.push("### Test çıktıları");
    for (const t of input.evidence.tests) {
      evidenceLines.push(
        `- $ ${t.command} [${t.ok ? "başarılı" : "başarısız/hata"}]\n${t.output.slice(0, 1200)}`,
      );
    }
  }
  if (input.evidence.research.length > 0) {
    evidenceLines.push("### Araştırma kaynakları");
    for (const r of input.evidence.research) {
      evidenceLines.push(`- ${r.source}: ${r.snippet.slice(0, 800)}`);
    }
  }
  if (evidenceLines.length === 0) evidenceLines.push("KANIT YOK");

  const user = [
    `İstenen iş: ${input.task}`,
    `Beklenen çıktılar: ${exp || "(belirsiz)"}`,
    "",
    "### Botun iddiası (kanıt değil, dikkate alma)",
    input.claim.slice(0, 1000) || "(boş)",
    "",
    "### Kanıtlar",
    evidenceLines.join("\n"),
    "",
    `Eksik zorunlu kanıt: ${
      missingEvidence(input.expectations, input.evidence).join(", ") || "yok"
    }`,
  ].join("\n");

  return { system, user };
}

export function parseJudgeResponse(raw: string): JudgeDecision | null {
  if (!raw || !raw.trim()) return null;
  let text = raw.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) text = fence[1].trim();
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.approved !== "boolean") return null;
  const rawReason =
    typeof parsed.reason === "string"
      ? parsed.reason
      : typeof parsed.reason_tr === "string"
        ? parsed.reason_tr
        : "";
  const reason =
    sanitizeLessonText(rawReason) ||
    (parsed.approved
      ? "Kanıtlar istenen çıktıyı doğruluyor."
      : "Kanıt yetersiz olduğu için iş reddedildi.");
  return { approved: parsed.approved, reason };
}

export interface JudgeJobInput {
  config: UlaqConfig;
  task: string;
  claim: string;
  cwd: string;
  calls: ToolEvidence[];
  model?: string;
  fallback?: string[];
  provider?: ProviderFn;
}

export interface JudgeJobResult extends JudgeDecision {
  evidence: JobEvidence;
  expectations: JobExpectations;
}

/** Ayrı bir çağrı ve ayrı promptla işin kanıtını yargılar. */
export async function judgeJob(input: JudgeJobInput): Promise<JudgeJobResult> {
  const expectations = analyzeTaskExpectations(input.task, input.calls);
  const evidence = gatherJobEvidence({
    cwd: input.cwd,
    task: input.task,
    calls: input.calls,
    claim: input.claim,
  });
  const missing = missingEvidence(expectations, evidence);
  const provider = input.provider ?? streamCompletion;
  const prompt = buildJudgePrompt({
    task: input.task,
    claim: input.claim,
    expectations,
    evidence,
  });

  let llmDecision: JudgeDecision | null = null;
  try {
    const chain = buildFallbackChain(input.config, input.model, input.fallback);
    let raw = "";
    const signal = AbortSignal.timeout(30_000);
    for await (const ev of streamWithFallback(
      chain,
      {
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        tools: [],
        signal,
      },
      provider,
      { signal },
    )) {
      if (ev.type === "text_delta") raw += ev.text;
    }
    llmDecision = parseJudgeResponse(raw);
  } catch (err) {
    logError(input.config.home, "judge", `yargıç çağrısı başarısız: ${errorMessage(err)}`);
  }

  if (missing.length > 0) {
    // Model onaylasa bile zorunlu kanıt yoksa iş tamamlanmış sayılmaz.
    if (llmDecision && !llmDecision.approved) {
      return { ...llmDecision, evidence, expectations };
    }
    return {
      approved: false,
      reason: sanitizeLessonText(`Kanıt yok: istenen ${missing.join(" ve ")} doğrulanamadı.`),
      evidence,
      expectations,
    };
  }

  if (llmDecision) {
    return { ...llmDecision, evidence, expectations };
  }
  return {
    approved: true,
    reason: sanitizeLessonText("Kanıtlar istenen çıktının üretildiğini doğruluyor."),
    evidence,
    expectations,
  };
}
