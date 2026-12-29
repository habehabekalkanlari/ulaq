#!/usr/bin/env bun
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = 'http://localhost:3080';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Bot adı -> branding dosyası (uzantısız gövde) */
const AGENT_ORBS = [
  { agent: 'Araştırmacı', orb: 'searching' },
  { agent: 'Kodcu', orb: 'working' },
  { agent: 'Testçi', orb: 'solving' },
  { agent: 'Eleştirmen', orb: 'shaping' },
  { agent: 'Hata Avcısı', orb: 'connecting' },
  { agent: 'Ulaq', orb: 'breathing' },
] as const;

/**
 * Bilinen agent ID'leri (setup-handoffs.ts ile aynı). Aynı isimde birden fazla kayıt
 * olduğunda (ör. dolu "Araştırmacı" + placeholder "Araştırmacı") doğru olanı seçer.
 * Tüm agent'lar için ID öncelikli eşleştirme yapılır.
 */
const KNOWN_AGENT_IDS: Record<string, string> = {
  Araştırmacı: 'agent_MS-dXmITYlkMtUPVIAPLC',
  Kodcu: 'agent_lOBBIjgSezN3eOPpcWzqY',
  Testçi: 'agent_FLv_rqIoCgGuByeqxievL',
  Eleştirmen: 'agent_zozWsXIUmVDrTWIaMlzdo',
  'Hata Avcısı': 'agent_HC0EKbELLYbslG_-xpgiE',
  Ulaq: 'agent_GPVTAq7fPYIiNM6pJSrA6',
};

/** Asla dokunulmaması gereken agent ID'leri (placeholder kayıtlar). */
const PLACEHOLDER_AGENT_IDS = new Set<string>(['agent_dUphWkL3FhwaV3e2vEVrt']);

/** Ölçüm için kullanılan agent; APNG denenip sonra üzerine yazılabilir. */
const PROBE_AGENT = 'Kodcu';

const BRANDING_DIR = fileURLToPath(new URL('./branding/', import.meta.url));
const EXPECTED_FRAMES = 96;

type AgentRow = { id?: string; _id?: string; name?: string; avatar?: unknown };

interface LoginResponse {
  token?: string;
  message?: string;
  twoFAPending?: boolean;
  twoFASetupRequired?: boolean;
}

interface AgentListResponse {
  data?: AgentRow[];
  has_more?: boolean;
  after?: string | null;
  last_id?: string | null;
}

async function askVisible(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Şifre ekrana basılmaz; değer yalnızca bellekte tutulur, loga/dosyaya yazılmaz. */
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

async function listAgents(baseUrl: string, token: string): Promise<AgentRow[]> {
  const all: AgentRow[] = [];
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

async function uploadAgentAvatar(
  baseUrl: string,
  token: string,
  agentId: string,
  filePath: string,
  fileName: string,
  mimeType: string,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append('file', new Blob([await readFile(filePath)], { type: mimeType }), fileName);

  const res = await fetch(`${baseUrl}/api/files/images/agents/${encodeURIComponent(agentId)}/avatar`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': BROWSER_USER_AGENT,
    },
    body: form,
  });

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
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
    throw new Error(`Avatar yükleme başarısız (${res.status})${detail ? `: ${detail}` : ''}`);
  }

  if (!data || typeof data !== 'object') {
    throw new Error('Avatar yükleme yanıtı JSON değil');
  }

  return data as Record<string, unknown>;
}

/** Harici araç (ffmpeg/ffprobe) çalıştırır; çıktıyı döndürür. */
async function run(cmd: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function countFrames(filePath: string): Promise<number> {
  const probe = await run([
    'ffprobe',
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'csv=p=0',
    filePath,
  ]);
  if (!probe.ok) {
    throw new Error(`ffprobe başarısız: ${probe.stderr.slice(0, 200)}`);
  }
  const frames = Number.parseInt(probe.stdout.split('\n')[0] ?? '', 10);
  if (!Number.isFinite(frames)) {
    throw new Error(`ffprobe kare sayısı okunamadı: ${probe.stdout.slice(0, 100)}`);
  }
  return frames;
}

/** APNG -> GIF (şeffaflık korunur). Çıktı yolu döner. */
async function apngToGif(inputPath: string, outputPath: string): Promise<string> {
  const result = await run([
    'ffmpeg',
    '-v',
    'error',
    '-y',
    '-i',
    inputPath,
    '-filter_complex',
    '[0:v]split[a][b];[a]palettegen=max_colors=96:reserve_transparent=1:stats_mode=full[p];' +
      '[b][p]paletteuse=dither=sierra2_4a:alpha_threshold=96',
    '-loop',
    '0',
    outputPath,
  ]);
  if (!result.ok) {
    throw new Error(`GIF dönüşümü başarısız: ${result.stderr.slice(0, 200)}`);
  }

  const frames = await countFrames(outputPath);
  if (frames !== EXPECTED_FRAMES) {
    throw new Error(`GIF kare sayısı beklenmedik: ${frames} (beklenen ${EXPECTED_FRAMES})`);
  }
  return outputPath;
}

/** Avatar alanından tam dosya yolunu (sorgu dizesi atılmış) çıkarır. */
function avatarFilePath(avatar: unknown): string | null {
  if (!avatar || typeof avatar !== 'object') {
    return null;
  }
  const filepath = (avatar as Record<string, unknown>).filepath;
  if (typeof filepath !== 'string') {
    return null;
  }
  const clean = filepath.split('?')[0] ?? '';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

/** Avatar alanından dosya adını çıkarır (sorgu dizesi atılır). */
function avatarFileName(avatar: unknown): string | null {
  const filepath = avatarFilePath(avatar);
  if (!filepath) {
    return null;
  }
  const name = filepath.split('/').filter(Boolean).pop();
  return name && name.length > 0 ? name : null;
}

async function fetchAgentAvatar(
  baseUrl: string,
  token: string,
  agentId: string,
): Promise<{ filepath: string; name: string } | null> {
  const data = await apiRequest<Record<string, unknown>>(baseUrl, `/api/agents/${agentId}`, {
    token,
  });
  const filepath = avatarFilePath(data.avatar);
  const name = avatarFileName(data.avatar);
  if (!filepath || !name) {
    return null;
  }
  return { filepath: filepath, name: name };
}

/**
 * Depolanan avatarı indirir; kaç kare olduğunu ölçer.
 * URL, avatar.filepath'in tamamıdır (`/images/<userId>/<dosya>`); dosya adına
 * indirgenirse userId segmenti kaybolur ve istek 401/404 döner.
 */
async function inspectStoredAvatar(
  baseUrl: string,
  token: string,
  filepath: string,
): Promise<{ bytes: number; frames: number; magic: string }> {
  const res = await fetch(`${baseUrl}${filepath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': BROWSER_USER_AGENT,
    },
  });
  if (!res.ok) {
    throw new Error(`Avatar dosyası indirilemedi (${res.status}): ${filepath}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  const magic = buffer.subarray(0, 8).toString('latin1');
  const name = filepath.split('/').filter(Boolean).pop() ?? 'avatar';
  const dir = await mkdtemp(join(tmpdir(), 'ulaq-avatar-'));
  const filePath = join(dir, name);
  try {
    await writeFile(filePath, buffer);
    const frames = await countFrames(filePath);
    return { bytes: buffer.length, frames, magic };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

  console.log(`\nGiriş: ${baseUrl}`);
  const token = await login(baseUrl, email, password);
  console.log('giriş tamam (token loga yazılmadı)');

  const agents = await listAgents(baseUrl, token);
  const byId = new Map<string, AgentRow>();
  const byName = new Map<string, AgentRow[]>();
  for (const agent of agents) {
    const id = agent.id ?? agent._id;
    if (id) {
      byId.set(id, agent);
    }
    const name = agent.name?.trim();
    if (name) {
      const bucket = byName.get(name) ?? [];
      bucket.push(agent);
      byName.set(name, bucket);
    }
  }

  const targets = AGENT_ORBS.map((entry) => {
    const knownId = KNOWN_AGENT_IDS[entry.agent];
    if (knownId) {
      if (PLACEHOLDER_AGENT_IDS.has(knownId)) {
        throw new Error(`"${entry.agent}" için bilinen ID placeholder; eşleme hatalı`);
      }
      const row = byId.get(knownId);
      if (!row) {
        throw new Error(`LibreChat'te "${entry.agent}" bilinen ID ile bulunamadı (${knownId})`);
      }
      if (row.name?.trim() !== entry.agent) {
        throw new Error(
          `"${entry.agent}" ID'sinin adı farklı: ${row.name} (beklenen ${entry.agent})`,
        );
      }
      return { agent: entry.agent, orb: entry.orb, id: knownId };
    }

    /* Ulaq gibi ID'si bilinmeyen botlar: placeholder olmayan tek kayıt olmalı. */
    const candidates = (byName.get(entry.agent) ?? []).filter((row) => {
      const id = row.id ?? row._id;
      return id != null && !PLACEHOLDER_AGENT_IDS.has(id);
    });
    if (candidates.length === 0) {
      throw new Error(`LibreChat'te "${entry.agent}" agentı bulunamadı`);
    }
    if (candidates.length > 1) {
      const ids = candidates.map((row) => row.id ?? row._id).join(', ');
      throw new Error(`"${entry.agent}" için birden fazla kayıt var, ID belirtilmeli: ${ids}`);
    }
    const row = candidates[0];
    const id = row.id ?? row._id;
    if (!id) {
      throw new Error(`"${entry.agent}" agentının id alanı yok`);
    }
    return { agent: entry.agent, orb: entry.orb, id };
  });

  console.log(`\n${targets.length} agent eşleşti:`);
  for (const target of targets) {
    console.log(`  - ${target.agent} (${target.id}) -> ${target.orb}`);
  }

  const work = await mkdtemp(join(tmpdir(), 'ulaq-avatars-'));

  try {
    const probe = targets.find((target) => target.agent === PROBE_AGENT) ?? targets[0];
    const apngPath = join(BRANDING_DIR, `agent-orb-${probe.orb}.png`);

    console.log(`\n[1/3] Ölçüm — ${probe.agent} agentına APNG yükleniyor (${probe.orb})`);
    const apngFrames = await countFrames(apngPath);
    console.log(`  kaynak APNG: ${apngFrames} kare`);

    await uploadAgentAvatar(
      baseUrl,
      token,
      probe.id,
      apngPath,
      `agent-orb-${probe.orb}.png`,
      'image/png',
    );
    const probeFile = await fetchAgentAvatar(baseUrl, token, probe.id);
    if (!probeFile) {
      throw new Error('Yükleme sonrası avatar alanı boş');
    }
    const apngStored = await inspectStoredAvatar(baseUrl, token, probeFile.filepath);
    console.log(
      `  depolanan dosya: ${probeFile.filepath} — ${apngStored.frames} kare, ${apngStored.bytes} bayt`,
    );

    const apngSafe = apngStored.frames === EXPECTED_FRAMES;
    console.log(
      apngSafe
        ? '  SONUÇ: animasyon korundu (APNG sunucudan geçti)'
        : `  SONUÇ: animasyon KAYBOLDU (${apngStored.frames} kare) — GIF'e çevrilecek`,
    );
    const usedFormat = apngSafe ? 'apng' : 'gif';

    // 2) Uygulama: APNG güvenliyse APNG, değilse GIF.
    console.log(`\n[2/3] ${targets.length} agent'a uygulanıyor (${usedFormat})`);
    const results: Array<{ agent: string; id: string; filepath: string; frames: number }> = [];

    for (const target of targets) {
      const sourcePath = join(BRANDING_DIR, `agent-orb-${target.orb}.png`);
      let uploadPath = sourcePath;
      let uploadName = `agent-orb-${target.orb}.png`;
      let mimeType = 'image/png';

      if (!apngSafe) {
        uploadPath = join(work, `agent-orb-${target.orb}.gif`);
        await apngToGif(sourcePath, uploadPath);
        uploadName = `agent-orb-${target.orb}.gif`;
        mimeType = 'image/gif';
      }

      await uploadAgentAvatar(baseUrl, token, target.id, uploadPath, uploadName, mimeType);

      const stored = await fetchAgentAvatar(baseUrl, token, target.id);
      if (!stored) {
        throw new Error(`${target.agent}: yükleme sonrası avatar alanı boş`);
      }
      const info = await inspectStoredAvatar(baseUrl, token, stored.filepath);
      if (info.frames !== EXPECTED_FRAMES) {
        throw new Error(
          `${target.agent}: depolanan avatar ${info.frames} kare (beklenen ${EXPECTED_FRAMES}) — ${stored.filepath}`,
        );
      }

      results.push({
        agent: target.agent,
        id: target.id,
        filepath: stored.filepath,
        frames: info.frames,
      });
      console.log(`  ${target.agent}: ${stored.filepath} — ${info.frames} kare ✓`);
    }

    // 3) Doğrulama: agent listesi üzerinden bağımsız ikinci okuma.
    console.log('\n[3/3] Doğrulama — /api/agents üzerinden tekrar okunuyor');
    const fresh = await listAgents(baseUrl, token);
    const freshById = new Map<string, AgentRow>();
    for (const row of fresh) {
      const id = row.id ?? row._id;
      if (id) {
        freshById.set(id, row);
      }
    }
    let failures = 0;

    for (const result of results) {
      const row = freshById.get(result.id);
      const storedPath = avatarFilePath(row?.avatar);
      const ok = storedPath !== null && storedPath === result.filepath;
      console.log(
        `  ${result.agent}: ${ok ? 'avatar atanmış ✓' : 'avatar EŞLEŞMEDİ ✗'} — ${storedPath ?? 'yok'}`,
      );
      if (!ok) {
        failures++;
      }
    }

    /* Placeholder'a dokunulmadığını da doğrula. */
    for (const placeholderId of PLACEHOLDER_AGENT_IDS) {
      const before = byId.get(placeholderId);
      const after = freshById.get(placeholderId);
      if (!before || !after) {
        continue;
      }
      const same =
        JSON.stringify(before.avatar ?? null) === JSON.stringify(after.avatar ?? null);
      console.log(
        `  ${after.name} (${placeholderId}): placeholder ${same ? 'değişmedi ✓' : 'DEĞİŞTİ ✗'}`,
      );
      if (!same) {
        failures++;
      }
    }

    console.log('\n--- Özet ---');
    console.log(`ölçüm: APNG depolamada ${apngStored.frames} kare -> ${usedFormat} kullanıldı`);
    console.log(`uygulanan: ${results.length}/${targets.length}`);
    console.log(`doğrulama hatası: ${failures}`);

    if (failures > 0) {
      throw new Error(`${failures} agent doğrulanamadı`);
    }
    console.log(`\nTAMAM: ${results.length} agent avatarı atandı ve doğrulandı.`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Hata: ${message}`);
    process.exit(1);
  });
}
