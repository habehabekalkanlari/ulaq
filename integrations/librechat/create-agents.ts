#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = 'http://localhost:3080';
const PROVIDER = 'freepi';
const MODEL = 'deepseek-v4.1-flash';
const MCP_SERVER = 'ulaq';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TARGET_AGENTS = ['Kodcu', 'Testçi', 'Eleştirmen', 'Hata Avcısı'] as const;

type AgentSpec = {
  name: string;
  description: string;
  tools: string[];
  instructions: string;
};

interface LoginResponse {
  token?: string;
  message?: string;
  twoFAPending?: boolean;
  twoFASetupRequired?: boolean;
}

interface AgentListResponse {
  data?: Array<{ id?: string; _id?: string; name?: string }>;
  has_more?: boolean;
  after?: string | null;
  last_id?: string | null;
}

interface CreatedAgent {
  id: string;
  _id?: string;
  name: string;
}

export function parseAgents(markdown: string): Map<string, AgentSpec> {
  const text = markdown.replace(/\r\n/g, '\n');
  const headingRe = /^##\s+(?:\d+\.\s+)?(.+?)\s*$/gm;
  const headings: Array<{ name: string; start: number; bodyStart: number }> = [];
  let match: RegExpExecArray | null;

  while ((match = headingRe.exec(text)) !== null) {
    headings.push({
      name: match[1].trim(),
      start: match.index,
      bodyStart: headingRe.lastIndex,
    });
  }

  const agents = new Map<string, AgentSpec>();

  for (let i = 0; i < headings.length; i++) {
    const heading = headings[i];
    if (!(TARGET_AGENTS as readonly string[]).includes(heading.name)) {
      continue;
    }
    const end = i + 1 < headings.length ? headings[i + 1].start : text.length;
    const body = text.slice(heading.bodyStart, end);

    const readField = (label: string): string => {
      const fieldRe = new RegExp(
        `\\*\\*${label}\\*\\*[^\\n]*\\n[ \\t]*\`\`\`[^\\n]*\\n([\\s\\S]*?)\\n\`\`\``,
      );
      const fieldMatch = body.match(fieldRe);
      if (!fieldMatch) {
        throw new Error(`agents.md: "${heading.name}" bölümünde **${label}** alanı bulunamadı`);
      }
      return fieldMatch[1].trim();
    };

    const name = readField('Ad');
    const description = readField('Açıklama');
    const tools = readField('Araçlar')
      .split(/[,\n]/)
      .map((tool) => tool.trim())
      .filter(Boolean);
    const instructions = readField('Instructions');

    agents.set(name, { name, description, tools, instructions });
  }

  return agents;
}

async function askVisible(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function askHidden(question: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('Gizli giriş için bir terminal (TTY) gerekli');
  }

  process.stdout.write(question);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');

  return await new Promise<string>((resolve, reject) => {
    let value = '';

    const finish = (callback: () => void) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      callback();
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish(() => resolve(value));
          return;
        }
        if (ch === '\u0003') {
          finish(() => reject(new Error('Giriş iptal edildi')));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = Array.from(value).slice(0, -1).join('');
          continue;
        }
        if (ch >= ' ') {
          value += ch;
        }
      }
    };

    stdin.on('data', onData);
  });
}

async function apiRequest<T>(
  baseUrl: string,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': BROWSER_USER_AGENT,
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  });

  const text = await res.text();
  let data: unknown = null;
  let parsedJson = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedJson = true;
    } catch {
      data = text;
    }
  }

  if (!res.ok) {
    const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    const detail =
      typeof payload?.message === 'string'
        ? payload.message
        : typeof payload?.error === 'string'
          ? payload.error
          : typeof data === 'string'
            ? data.slice(0, 200)
            : '';
    throw new Error(`LibreChat API ${res.status}${detail ? `: ${detail}` : ''}`);
  }

  if (!parsedJson || data === null || typeof data !== 'object') {
    throw new Error(
      `LibreChat API JSON döndürmedi (${res.status})${text ? `: ${text.slice(0, 200)}` : ''}`,
    );
  }

  return data as T;
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const data = await apiRequest<LoginResponse>(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });

  if (data.twoFAPending || data.twoFASetupRequired) {
    throw new Error('Bu hesapta iki adımlı doğrulama açık; script 2FA desteklemiyor');
  }
  if (!data.token) {
    throw new Error('LibreChat giriş yanıtında token yok');
  }

  return data.token;
}

async function listAgents(
  baseUrl: string,
  token: string,
): Promise<Array<{ id?: string; _id?: string; name?: string }>> {
  const all: Array<{ id?: string; _id?: string; name?: string }> = [];
  let cursor: string | undefined;

  for (let page = 0; page < 100; page++) {
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) {
      params.set('cursor', cursor);
    }

    const data = await apiRequest<AgentListResponse>(baseUrl, `/api/agents?${params}`, { token });
    if (!Array.isArray(data.data)) {
      throw new Error('LibreChat agent listesi beklenen JSON biçiminde değil');
    }
    const agents = data.data;
    all.push(...agents);

    if (!data.has_more) {
      break;
    }

    const last = agents[agents.length - 1];
    const next = data.after ?? data.last_id ?? last?.id ?? last?._id;
    if (!next || next === cursor) {
      break;
    }
    cursor = next;
  }

  return all;
}

async function createAgent(
  baseUrl: string,
  token: string,
  spec: AgentSpec,
): Promise<CreatedAgent> {
  const data = await apiRequest<Partial<CreatedAgent>>(baseUrl, '/api/agents', {
    method: 'POST',
    token,
    body: {
      name: spec.name,
      description: spec.description,
      instructions: spec.instructions,
      provider: PROVIDER,
      model: MODEL,
      model_parameters: {},
      tools: spec.tools.map((tool) => `${tool}_mcp_${MCP_SERVER}`),
    },
  });

  if (
    typeof data.id !== 'string' ||
    data.id.trim() === '' ||
    typeof data.name !== 'string' ||
    data.name.trim() === ''
  ) {
    throw new Error(`LibreChat agent oluşturma yanıtı geçersiz: id/name eksik (${spec.name})`);
  }
  if (data.name !== spec.name) {
    throw new Error(
      `LibreChat agent oluşturma yanıtı yanlış isim döndürdü: ${data.name} (beklenen ${spec.name})`,
    );
  }

  return { id: data.id, _id: data._id, name: data.name };
}

async function main(): Promise<void> {
  const baseUrl = (process.env.LIBRECHAT_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const agentsPath = fileURLToPath(new URL('./agents.md', import.meta.url));

  const parsed = parseAgents(await readFile(agentsPath, 'utf8'));
  const specs = TARGET_AGENTS.map((name) => {
    const spec = parsed.get(name);
    if (!spec) {
      throw new Error(`agents.md içinde "${name}" bölümü bulunamadı`);
    }
    return spec;
  });

  const email = await askVisible('LibreChat e-posta: ');
  if (!email) {
    throw new Error('E-posta boş olamaz');
  }
  const password = await askHidden('LibreChat şifre (gizli): ');
  if (!password) {
    throw new Error('Şifre boş olamaz');
  }

  const token = await login(baseUrl, email, password);
  const existing = await listAgents(baseUrl, token);
  const existingNames = new Set(
    existing
      .map((agent) => agent.name?.trim())
      .filter((name): name is string => Boolean(name)),
  );

  for (const spec of specs) {
    if (existingNames.has(spec.name)) {
      console.log(`atlandı (zaten var): ${spec.name}`);
      continue;
    }

    const created = await createAgent(baseUrl, token, spec);
    existingNames.add(spec.name);
    console.log(`oluşturuldu: ${created.name} (${created.id})`);
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Hata: ${message}`);
    process.exit(1);
  });
}
