import type { ToolSpec } from "./provider";

/**
 * Yerel modelin tool çağrısını GBNF ile kilitler: botun izinli tool listesinden
 * (beyaz liste) gramer üretir. Model gramer dışına çıkamaz: kök her zaman bir
 * dizidir, en fazla GRAMMAR_MAX_CALLS çağrı içerir, izinli olmayan tool adı
 * gramerde hiç geçmez ve zorunlu argümanlar boş string olamaz.
 *
 * Mantık atomic-agent'ın grammars/tool-call.gbnf + build-grammar.ts yaklaşımından
 * uyarlanmıştır; bu projede gramer statik dosya değil, tool şemalarından üretilir.
 */

/** Bir tamamlamada en fazla kaç tool çağrısı olabilir (kök dizideki eleman sayısı). */
export const GRAMMAR_MAX_CALLS = 16;

/** Gramerde literal olarak yazılabilecek tool adı karakterleri. Gerisi elenir. */
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Terminal dallar: kendi özel argüman kuralları vardır, tool listesine girmezler. */
const REPLY_TOOL = "reply";
const FINISH_TOOL = "finish";

/** Sabit iskelet kuralları: kök, dizi, boşluk ve JSON gövdesi. */
const STATIC_RULES = String.raw`root ::= call-array
call-array ::= "[" ws call ( ws "," ws call ){0,15} ws "]"

# Boşluk sınırlıdır: sınırsız [ \t\n\r]* olsaydı takılan bir örnekleyici
# n_predict dolana kadar yeni satır üretip akışı sessizce bekletebilirdi.
# 64, gerçekçi her girintiden fazladır; sonrasında mask bir sonraki gerçek
# token'ı zorlar.
ws ::= ( [ \t\n\r] ){0,64}

# reply ve finish terminal dalları: metnin sonu yumuşak karakterde kapanamaz.
# Tokenizer " :" ya da ":\"" gibi birleşik tokenlar üretir; genel string
# kuralı altında bu token geçerli bir kapanış sayılır ve cevap yarıda kesilir.
# reply-soft karakterleri (boşluk, :, (, [, {, =, ,) ardından kapanış yoktur;
# örnekleyici ya devam eder ya da tırnağı kaçırır.
reply-call ::= "{" ws "\"tool\"" ws ":" ws "\"reply\"" ws "," ws "\"args\"" ws ":" ws reply-args ws "}"
reply-args ::= "{" ws "\"text\"" ws ":" ws reply-text ( ws "," ws pair )* ws "}"
finish-call ::= "{" ws "\"tool\"" ws ":" ws "\"finish\"" ws "," ws "\"args\"" ws ":" ws finish-args ws "}"
finish-args ::= "{" ws "\"summary\"" ws ":" ws reply-text ( ws "," ws pair )* ws "}"
reply-text ::= "\"" reply-pending "\""
reply-chars ::= ( reply-hard reply-chars | reply-soft reply-pending )?
reply-pending ::= reply-hard reply-chars | reply-soft reply-pending
reply-hard ::= [^"\\\x00-\x1f :(\[{=,] | "\\" escape
reply-soft ::= [ :(\[{=,]

# Zorunlu string argümanı: boş olamaz (path, command, query, ...).
required-string ::= "\"" chars-nonempty "\""

value ::= object | array | string | number | boolean | null-lit
object ::= "{" ws ( pair ( ws "," ws pair )* )? ws "}"
pair ::= string ws ":" ws value
array ::= "[" ws ( value ( ws "," ws value )* )? ws "]"

string ::= "\"" chars "\""
chars ::= char*
chars-nonempty ::= char chars
char ::= [^"\\\x00-\x1f] | "\\" escape
escape ::= "\"" | "\\" | "/" | "b" | "f" | "n" | "r" | "t" | "u" hex hex hex hex
hex ::= [0-9a-fA-F]

number ::= integer fraction? exponent?
integer ::= "-"? ( "0" | [1-9] [0-9]* )
fraction ::= "." [0-9]+
exponent ::= ("e" | "E") ("+" | "-")? [0-9]+

boolean ::= "true" | "false"
null-lit ::= "null"`;

/** GBNF literal'i üretir: `foo` → `"foo"`. Ters bölü ve tırnak kaçırılır. */
function quoteGbnf(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Tool adının JSON kopyası: `read_file` → `"\"read_file\""` (GBNF literal içinde JSON string). */
function toolNameLiteral(name: string): string {
  return quoteGbnf(`"${name}"`);
}

/** `write_file` → `write-file` (GBNF kural adı alt çizgi kabul etmez). */
function ruleStem(name: string): string {
  return name
    .replace(/[^A-Za-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

interface FieldSchema {
  type?: string;
}

function schemaField(tool: ToolSpec, key: string): FieldSchema {
  const parameters = tool.parameters ?? {};
  const properties = parameters.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return {};
  const field = (properties as Record<string, unknown>)[key];
  if (!field || typeof field !== "object" || Array.isArray(field)) return {};
  const type = (field as { type?: unknown }).type;
  return { type: typeof type === "string" ? type : undefined };
}

/** Şemadaki zorunlu argüman adları: tanımdaki `required` dizisinin sırası korunur. */
function requiredFields(tool: ToolSpec): string[] {
  const required = tool.parameters?.required;
  if (!Array.isArray(required)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of required) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Şema tipine göre argüman kuralı. Zorunlu string boş olamaz. */
function argRule(type: string | undefined, required: boolean): string {
  switch (type) {
    case "string":
      return required ? "required-string" : "string";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return "array";
    case "object":
      return "object";
    default:
      return "value";
  }
}

/** Bir tool için çağrı ve argüman kurallarını üretir. */
function toolRules(tool: ToolSpec, stem: string): string[] {
  const required = requiredFields(tool);
  const lines: string[] = [];
  const callRule = `call-${stem}`;
  if (required.length === 0) {
    // Zorunlu argüman yoksa args serbest JSON nesnesidir ({} dahil).
    lines.push(
      `${callRule} ::= "{" ws "\\"tool\\"" ws ":" ws ${toolNameLiteral(tool.name)} ws "," ws "\\"args\\"" ws ":" ws object ws "}"`,
    );
    return lines;
  }
  const argsRule = `args-${stem}`;
  const head = required
    .map((key) => {
      const rule = argRule(schemaField(tool, key).type, true);
      return `${quoteGbnf(`"${key}"`)} ws ":" ws ${rule}`;
    })
    .join(' ws "," ws ');
  lines.push(
    `${callRule} ::= "{" ws "\\"tool\\"" ws ":" ws ${toolNameLiteral(tool.name)} ws "," ws "\\"args\\"" ws ":" ws ${argsRule} ws "}"`,
  );
  lines.push(`${argsRule} ::= "{" ws ${head} ( ws "," ws pair )* ws "}"`);
  return lines;
}

/** Tool listesinden kural adı çakışmayan, güvenli adlar seçer. */
function assignStems(tools: ToolSpec[]): Array<{ tool: ToolSpec; stem: string }> {
  const used = new Set<string>();
  const out: Array<{ tool: ToolSpec; stem: string }> = [];
  for (const tool of tools) {
    const name = String(tool?.name ?? "");
    if (!SAFE_TOOL_NAME_RE.test(name)) continue;
    if (name === REPLY_TOOL || name === FINISH_TOOL) continue;
    const base = ruleStem(name) || "tool";
    let stem = base;
    let suffix = 2;
    while (used.has(stem)) {
      stem = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(stem);
    out.push({ tool, stem });
  }
  return out;
}

/**
 * Botun izinli tool listesinden GBNF grameri üretir.
 * listede olmayan tool adı gramerde hiç geçmez; reply ve finish her zaman vardır.
 */
export function buildToolCallGrammar(tools: ToolSpec[]): string {
  const entries = assignStems(tools ?? []);
  const branches = ["reply-call", "finish-call", ...entries.map((e) => `call-${e.stem}`)];
  const lines: string[] = [...STATIC_RULES.split("\n")];
  lines.push("");
  lines.push(`call ::= ${branches.join(" | ")}`);
  for (const { tool, stem } of entries) {
    for (const line of toolRules(tool, stem)) lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}
