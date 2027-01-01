import { parentPort } from "node:worker_threads";
import { createContext, runInContext } from "node:vm";
import { CODEMODE_TRUNCATED_NOTE, truncateOutput } from "./codemode";
import type { CodemodeFromWorker, CodemodeRunMessage, CodemodeToWorker } from "./codemode";

/**
 * exec_code Worker girişi. Model kodu `node:vm` ile açılan izole bir realm'de çalışır:
 * process/Bun/require/fetch bu realm'de tanımlı değildir, `import` sözdizimi Script
 * modunda geçersizdir, `Function` kurucu bile yalnızca realm içi global'e erişir.
 *
 * Dış realm'den içeriye hiçbir *obje* geçmez; köprü yalnızca primitive (string/number)
 * taşır ve `tools` objesi realm içinde tanımlanır. Böylece `tools.constructor.constructor`
 * gibi zincirlerle dış dünyaya ulaşılamaz.
 */

/** Realm içinde tanımlanan köprü: `tools.<ad>(args)` çağrıyı kuyruğa alır, ana process sonucu verir. */
const BOOTSTRAP = String.raw`
"use strict";
var __pending = [];
var __seq = 0;
var __waiters = {};
var __wake = null;
var __allowed = [];
var __prefix = "";
var __logLines = [];
var __logsLen = 0;
var __maxLogs = 2000;
var __logsCut = false;
var __logNote = "[log kırpıldı]";

// console: çıktı realm içinde biriktirilir (en fazla __maxLogs karakter), kod bitince sonuçla birlikte döner.
function __fmt(parts) {
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    if (typeof p === "string") out.push(p);
    else {
      try { out.push(JSON.stringify(p) ?? String(p)); }
      catch (e) { out.push(String(p)); }
    }
  }
  return out.join(" ");
}
function __log() {
  if (__logsCut) return;
  // room: kalan karakter (her satır 1 ayraç payıyla sayılır)
  var room = __maxLogs - __logsLen - 1;
  var line = __fmt(arguments);
  // Bu satır + kırpma notu sığmıyorsa satır kesilir ve sonraki loglar yutulur.
  if (line.length + __logNote.length + 2 > room) {
    line = line.slice(0, Math.max(0, room - __logNote.length - 2)) + "\n" + __logNote;
    __logsCut = true;
  }
  __logLines.push(line);
  __logsLen += line.length + 1;
}
globalThis.console = { log: __log, info: __log, warn: __log, error: __log, debug: __log };
globalThis.__logs = function () {
  var s = __logLines.join("\n").slice(0, __maxLogs);
  __logLines = [];
  __logsLen = 0;
  return s;
};

globalThis.tools = new Proxy({}, {
  get: function (_target, name) {
    if (typeof name !== "string") return undefined;
    return function () {
      var args = arguments.length <= 1 ? arguments[0] : Array.prototype.slice.call(arguments);
      var p = new Promise(function (resolve, reject) {
        if (__allowed.indexOf(name) === -1) {
          reject(new Error('Tool "' + name + '" exec_code içinden çağrılamaz. İzinli araçlar: ' + (__allowed.length ? __allowed.join(", ") : "(yok)")));
          return;
        }
        var argsJson;
        try {
          argsJson = JSON.stringify(args === undefined ? {} : args);
        } catch (e) {
          reject(new Error("Tool argümanları JSON'a serileştirilemedi: " + (e && e.message)));
          return;
        }
        // callId = <runId>-<sayaç>: eşzamanlı çağrılar ve farklı çalıştırmalar karışmaz.
        var id = __prefix + "-" + (++__seq);
        __waiters[id] = { resolve: resolve, reject: reject };
        __pending.push({ id: id, name: name, argsJson: argsJson });
        if (__wake) {
          var w = __wake;
          __wake = null;
          w();
        }
      });
      // Beklenmeyen çağrılar unhandledRejection üretmesin; await eden taraf yine reddi görür.
      p.catch(function () {});
      return p;
    };
  },
});
globalThis.__init = function (namesJson, prefix, maxLogs) {
  __allowed = JSON.parse(namesJson);
  __prefix = prefix;
  __maxLogs = maxLogs;
};
globalThis.__drain = function () { var p = __pending; __pending = []; return p; };
globalThis.__resolve = function (id, ok, json) {
  var w = __waiters[id];
  delete __waiters[id];
  if (!w) return;
  if (ok) w.resolve(JSON.parse(json));
  else w.reject(new Error(json));
};
globalThis.__next = function () {
  if (__pending.length) return Promise.resolve();
  return new Promise(function (res) { __wake = res; });
};
`;

const HEAD = '(async function () {\n"use strict";\n';
const TAIL = "\n})()";

interface PendingCall {
  id: string;
  name: string;
  argsJson: string;
}

type ResolveFn = (id: string, ok: boolean, json: string) => void;

let resolveCall: ResolveFn | null = null;

const post = (msg: CodemodeFromWorker) => parentPort?.postMessage(msg);

/** Realm'den gelen hatayı metne çevirir ( instanceof cross-realm çalışmaz ). */
function describeError(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as { name?: unknown; message?: unknown };
    if (typeof err.message === "string") {
      return `${typeof err.name === "string" ? `${err.name}: ` : ""}${err.message}`;
    }
  }
  return String(e);
}

/**
 * Dönen değeri JSON'a çevirip çıktı sınırına kırpar. console çıktısı varsa sonuç
 * `{"result":…,"logs":…}` sarmalayıcısına alınır; logs önce yer alır ki kırma sonucu yutmasın.
 */
function serialize(
  value: unknown,
  logs: string,
  maxOutput: number,
): { ok: true; json: string } | { ok: false; error: string } {
  try {
    const json = JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "null";
    if (!logs) return { ok: true, json: truncateOutput(json, maxOutput) };
    const logsJson = JSON.stringify(logs);
    // {"result": (10) + ,"logs": (8) + } (1)
    const budget = Math.max(0, maxOutput - 19 - logsJson.length);
    const wrapped = `{"result":${truncateOutput(json, budget)},"logs":${logsJson}}`;
    return { ok: true, json: truncateOutput(wrapped, maxOutput) };
  } catch (err) {
    return { ok: false, error: `Sonuç JSON'a serileştirilemedi: ${describeError(err)}` };
  }
}

async function runCode(msg: CodemodeRunMessage): Promise<void> {
  const ctx = createContext({});
  runInContext(BOOTSTRAP, ctx);
  const init = runInContext("__init", ctx) as (namesJson: string, prefix: string, maxLogs: number) => void;
  const drain = runInContext("__drain", ctx) as () => PendingCall[];
  const readLogs = runInContext("__logs", ctx) as () => string;
  resolveCall = runInContext("__resolve", ctx) as ResolveFn;
  const next = runInContext("__next", ctx) as () => Promise<void>;
  init(JSON.stringify(msg.toolNames), msg.runId, msg.maxLogs);

  let promise: Promise<unknown>;
  try {
    promise = runInContext(HEAD + msg.code + TAIL, ctx) as Promise<unknown>;
  } catch (err) {
    post({ type: "done", ok: false, error: describeError(err) });
    return;
  }

  let finished = false;
  promise.then(
    (value) => {
      finished = true;
      post({ type: "done", ...serialize(value, readLogs(), msg.maxOutput) });
    },
    (err) => {
      finished = true;
      post({ type: "done", ok: false, error: describeError(err), logs: readLogs() });
    },
  );

  // Tool çağrılarını ana process'e aktar; kod bitene kadar kuyruğu boşalt.
  while (!finished) {
    for (const call of drain()) {
      post({ type: "tool_call", callId: call.id, name: call.name, argsJson: call.argsJson });
    }
    if (finished) break;
    await next();
  }
}

if (!parentPort) throw new Error("exec_code worker: parentPort yok");

// Kullanıcının yakalamadığı bir Promise reddi worker'ı düşürmesin; sonucu yine `done` belirler.
process.on("unhandledRejection", () => {});

parentPort.on("message", (msg: CodemodeToWorker) => {
  if (msg.type === "run") void runCode(msg);
  else if (msg.type === "tool_result" && resolveCall) {
    resolveCall(msg.callId, msg.ok, msg.ok ? (msg.json ?? "null") : (msg.error ?? "Tool hata döndürdü."));
  }
});
