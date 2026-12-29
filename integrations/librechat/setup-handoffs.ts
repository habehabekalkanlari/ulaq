#!/usr/bin/env bun
import { createInterface } from 'node:readline/promises';

const DEFAULT_BASE_URL = 'http://localhost:3080';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type GraphEdge = {
  from: string | string[];
  to: string | string[];
  edgeType?: 'handoff' | 'direct';
  description?: string;
  prompt?: string;
  promptKey?: string;
  excludeResults?: boolean;
  condition?: unknown;
  [key: string]: unknown;
};

interface AgentDoc {
  id?: string;
  _id?: string;
  name?: string;
  edges?: GraphEdge[];
}

interface LoginResponse {
  token?: string;
  message?: string;
  twoFAPending?: boolean;
  twoFASetupRequired?: boolean;
}

const ARASTIRMACI_ID = 'agent_MS-dXmITYlkMtUPVIAPLC';
const KODCU_ID = 'agent_lOBBIjgSezN3eOPpcWzqY';
const TESTCI_ID = 'agent_FLv_rqIoCgGuByeqxievL';
const ELESTIRMEN_ID = 'agent_zozWsXIUmVDrTWIaMlzdo';
const PLACEHOLDER_ARASTIRMACI_ID = 'agent_dUphWkL3FhwaV3e2vEVrt';
const HATA_AVCISI_ID = 'agent_HC0EKbELLYbslG_-xpgiE';

const HANDOFFS = [
  {
    sourceId: ARASTIRMACI_ID,
    sourceName: 'Araştırmacı',
    targetId: KODCU_ID,
    targetName: 'Kodcu',
    description:
      'Görev araştırma ve kaynak toplama aşamasını tamamladıysa; artık kod yazma, dosya düzenleme veya teknik uygulama gerekiyorsa konuşmayı Kodcu’ya devret. Devretmeden önce bulguları ve yapılacak işi kısaca özetle.',
  },
  {
    sourceId: KODCU_ID,
    sourceName: 'Kodcu',
    targetId: TESTCI_ID,
    targetName: 'Testçi',
    description:
      'Kod veya dosya değişikliği tamamlandıysa ya da çalışan kodun doğrulanması/test edilmesi gerekiyorsa konuşmayı Testçi’ye devret. Yapılan değişiklikleri ve test beklentilerini kısaca aktar.',
  },
  {
    sourceId: TESTCI_ID,
    sourceName: 'Testçi',
    targetId: ELESTIRMEN_ID,
    targetName: 'Eleştirmen',
    description:
      'Test ve doğrulama tamamlandıysa ya da çıktıların kod kalitesi, doğruluk ve risk açısından bağımsız incelenmesi gerekiyorsa konuşmayı Eleştirmen’e devret. Test sonuçlarını ve açık kalan sorunları özetle.',
  },
] as const;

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

async function getAgent(baseUrl: string, token: string, id: string): Promise<AgentDoc> {
  const agent = await apiRequest<AgentDoc>(
    baseUrl,
    `/api/agents/${encodeURIComponent(id)}/expanded`,
    { token },
  );
  if (agent.id !== id || typeof agent.name !== 'string' || !agent.name.trim()) {
    throw new Error(`Agent GET yanıtı geçersiz: ${id}`);
  }
  return agent;
}

function sameEndpoint(value: string | string[], expected: string): boolean {
  return Array.isArray(value) ? value.length === 1 && value[0] === expected : value === expected;
}

function isHandoffEdgeFromTo(edge: GraphEdge, sourceId: string, targetId: string): boolean {
  const edgeType = edge.edgeType ?? 'handoff';
  return (
    edgeType === 'handoff' &&
    sameEndpoint(edge.from, sourceId) &&
    sameEndpoint(edge.to, targetId)
  );
}

function edgeSummary(edges: GraphEdge[] | undefined): string[] {
  return (edges ?? []).map((edge) => {
    const from = Array.isArray(edge.from) ? edge.from.join(',') : edge.from;
    const to = Array.isArray(edge.to) ? edge.to.join(',') : edge.to;
    return `${edge.edgeType ?? 'handoff'}: ${from} -> ${to}`;
  });
}

async function main(): Promise<void> {
  const baseUrl = (process.env.LIBRECHAT_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '');

  const email = await askVisible('LibreChat e-posta: ');
  if (!email) {
    throw new Error('E-posta boş olamaz');
  }
  const password = await askHidden('LibreChat şifre (gizli): ');
  if (!password) {
    throw new Error('Şifre boş olamaz');
  }

  const token = await login(baseUrl, email, password);

  // Dokunulmaması gereken iki ajanın mevcut kenarlarını karşılaştırma için kaydet.
  const placeholderBefore = await getAgent(baseUrl, token, PLACEHOLDER_ARASTIRMACI_ID);
  const hataAvcisiBefore = await getAgent(baseUrl, token, HATA_AVCISI_ID);

  for (const step of HANDOFFS) {
    const agent = await getAgent(baseUrl, token, step.sourceId);
    if (agent.name !== step.sourceName) {
      throw new Error(
        `Kaynak ajan adı beklenenden farklı: ${step.sourceId} = ${agent.name} (beklenen ${step.sourceName})`,
      );
    }

    const target = await getAgent(baseUrl, token, step.targetId);
    if (target.name !== step.targetName) {
      throw new Error(
        `Hedef ajan adı beklenenden farklı: ${step.targetId} = ${target.name} (beklenen ${step.targetName})`,
      );
    }

    const existingEdges = Array.isArray(agent.edges) ? agent.edges : [];
    const newEdge: GraphEdge = {
      from: step.sourceId,
      to: step.targetId,
      edgeType: 'handoff',
      description: step.description,
    };

    // Aynı kaynak->hedef handoff varsa güncelle; diğer tüm kenarları aynen koru.
    let replaced = false;
    const nextEdges: GraphEdge[] = [];
    for (const edge of existingEdges) {
      if (isHandoffEdgeFromTo(edge, step.sourceId, step.targetId)) {
        if (!replaced) {
          nextEdges.push(newEdge);
          replaced = true;
        }
        continue;
      }
      nextEdges.push(edge);
    }
    if (!replaced) {
      nextEdges.push(newEdge);
    }

    const response = await apiRequest<AgentDoc>(
      baseUrl,
      `/api/agents/${encodeURIComponent(step.sourceId)}`,
      {
        method: 'PATCH',
        token,
        body: { edges: nextEdges },
      },
    );
    if (response.id !== step.sourceId || !Array.isArray(response.edges)) {
      throw new Error(`PATCH yanıtı beklenen agent JSON'ı değil: ${step.sourceName}`);
    }
    const saved = response.edges.some((edge) =>
      isHandoffEdgeFromTo(edge, step.sourceId, step.targetId),
    );
    if (!saved) {
      throw new Error(`PATCH sonrası kenar yanıtta yok: ${step.sourceName} -> ${step.targetName}`);
    }

    console.log(
      `${step.sourceName} -> ${step.targetName}: ${replaced ? 'güncellendi' : 'eklendi'} (${step.sourceId} -> ${step.targetId})`,
    );
  }

  // GET ile doğrula: 3 kenar doğru kaynak/hedef/açıklamayla duruyor mu?
  let verifiedCount = 0;
  for (const step of HANDOFFS) {
    const agent = await getAgent(baseUrl, token, step.sourceId);
    const matching = (agent.edges ?? []).filter((edge) =>
      isHandoffEdgeFromTo(edge, step.sourceId, step.targetId),
    );
    if (matching.length !== 1) {
      throw new Error(
        `Doğrulama başarısız: ${step.sourceName} -> ${step.targetName} sayısı ${matching.length}`,
      );
    }
    if (matching[0].description !== step.description) {
      throw new Error(
        `Doğrulama başarısız: ${step.sourceName} -> ${step.targetName} açıklaması farklı`,
      );
    }
    verifiedCount++;
    console.log(
      `doğrulandı: ${agent.name} (${agent.id}) kenar=${edgeSummary(agent.edges).join(' | ')}`,
    );
  }
  if (verifiedCount !== HANDOFFS.length) {
    throw new Error(`Doğrulanan kenar sayısı beklenenden farklı: ${verifiedCount}`);
  }

  // Korunan ajanları doğrula (sadece GET; kenarları değişmemiş olmalı).
  const placeholderAfter = await getAgent(baseUrl, token, PLACEHOLDER_ARASTIRMACI_ID);
  const hataAvcisiAfter = await getAgent(baseUrl, token, HATA_AVCISI_ID);
  if (
    JSON.stringify(placeholderBefore.edges ?? []) !== JSON.stringify(placeholderAfter.edges ?? [])
  ) {
    throw new Error('Placeholder Araştırmacı kenarları beklenmedik şekilde değişti');
  }
  if (JSON.stringify(hataAvcisiBefore.edges ?? []) !== JSON.stringify(hataAvcisiAfter.edges ?? [])) {
    throw new Error('Hata Avcısı kenarları beklenmedik şekilde değişti');
  }
  console.log(
    `dokunulmadı: ${placeholderAfter.name} (${placeholderAfter.id}) [${placeholderAfter._id}] kenar=0, ` +
      `${hataAvcisiAfter.name} (${hataAvcisiAfter.id}) kenar=0`,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Hata: ${message}`);
  process.exit(1);
});
