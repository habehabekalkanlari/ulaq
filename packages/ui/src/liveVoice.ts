import { useCallback, useEffect, useRef, useState } from "react";
import { API_BASE } from "./api";

export const PCM_INPUT_RATE = 16000;
export const PCM_OUTPUT_RATE = 24000;

/** Mikrofon sesini hedef örnekleme oranına doğrusal indirger (16kHz PCM). */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const frac = pos - left;
    const a = input[Math.min(left, input.length - 1)] ?? 0;
    const b = input[Math.min(left + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Float32 (-1..1) örnekleri little-endian 16-bit PCM baytlarına çevirir. */
export function floatToPcm16Bytes(input: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i++) {
    const clamped = Math.max(-1, Math.min(1, input[i] ?? 0));
    const sample = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(i * 2, sample, true);
  }
  return new Uint8Array(buffer);
}

/** Mikrofon Float32 parçasını 16kHz PCM16 baytlarına çevirir. */
export function encodeMicChunk(input: Float32Array, inputRate: number): Uint8Array {
  const resampled = resampleLinear(input, inputRate, PCM_INPUT_RATE);
  return floatToPcm16Bytes(resampled);
}

/** Gemini'den gelen 24kHz PCM16 baytlarını Int16 örneklerine çevirir. */
export function decodePcm16Bytes(bytes: Uint8Array | ArrayBuffer): Int16Array {
  const view =
    bytes instanceof Uint8Array
      ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new DataView(bytes);
  const count = Math.floor(view.byteLength / 2);
  const out = new Int16Array(count);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

export interface PlaybackHandle {
  stop(): void;
}

/**
 * Çalma kuyruğu. Barge-in olduğunda tüm çalan/kuyruktaki sesleri durdurur
 * ve zaman çizelgesini sıfırlar.
 */
export class PlaybackQueue {
  private active = new Set<PlaybackHandle>();
  nextStartTime = 0;

  get playing(): boolean {
    return this.active.size > 0;
  }

  track(handle: PlaybackHandle, startAt: number, endAt: number): void {
    this.active.add(handle);
    this.nextStartTime = Math.max(startAt, endAt);
  }

  untrack(handle: PlaybackHandle): void {
    this.active.delete(handle);
    if (this.active.size === 0) this.nextStartTime = 0;
  }

  interrupt(): void {
    for (const handle of [...this.active]) {
      try {
        handle.stop();
      } catch {
        /* zaten durmuş */
      }
    }
    this.active.clear();
    this.nextStartTime = 0;
  }
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const g = window as any;
  return (g.AudioContext ?? g.webkitAudioContext ?? null) as AudioContextCtor | null;
}

function wsBaseUrl(): string {
  if (API_BASE) return API_BASE.replace(/^http/i, "ws").replace(/\/$/, "");
  const proto = typeof location !== "undefined" && location.protocol === "https:" ? "wss:" : "ws:";
  const host = typeof location !== "undefined" ? location.host : "127.0.0.1:4317";
  return `${proto}//${host}`;
}

export interface GeminiVoiceSession {
  active: boolean;
  connecting: boolean;
  speaking: boolean;
  stream: MediaStream | null;
  state: string;
  supported: boolean;
  error: string | null;
  toggle: () => Promise<void>;
  stop: () => void;
  respondApproval: (id: string, decision: { approved: boolean; remember?: boolean }) => boolean;
}

export interface UseGeminiVoiceOptions {
  sessionId: string | null;
  botId: string;
  onEvent: (ev: any) => void | Promise<void>;
}

/**
 * Gemini Live ses oturumu: mikrofonu 16kHz PCM olarak sunucu WebSocket'ine
 * gönderir, gelen 24kHz PCM sesi çalar ve olayları (transkript, tool, onay)
 * sohbete aktarır.
 */
export function useGeminiVoice(opts: UseGeminiVoiceOptions): GeminiVoiceSession {
  const [active, setActive] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeRef = useRef(false);
  activeRef.current = active;
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const wsRef = useRef<WebSocket | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const captureCtxRef = useRef<AudioContext | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const queueRef = useRef<PlaybackQueue>(new PlaybackQueue());
  const manualStopRef = useRef(false);

  const supported =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof WebSocket !== "undefined" &&
    Boolean(getAudioContextCtor());

  const cleanup = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      } catch {
        /* yoksay */
      }
    }
    const processor = processorRef.current;
    processorRef.current = null;
    if (processor) {
      try {
        processor.onaudioprocess = null;
        processor.disconnect();
      } catch {
        /* yoksay */
      }
    }
    try {
      sourceRef.current?.disconnect();
    } catch {
      /* yoksay */
    }
    sourceRef.current = null;
    try {
      gainRef.current?.disconnect();
    } catch {
      /* yoksay */
    }
    gainRef.current = null;
    try {
      queueRef.current.interrupt();
    } catch {
      /* yoksay */
    }
    const captureCtx = captureCtxRef.current;
    captureCtxRef.current = null;
    if (captureCtx) void captureCtx.close().catch(() => {});
    const playCtx = playCtxRef.current;
    playCtxRef.current = null;
    if (playCtx) void playCtx.close().catch(() => {});
    const media = mediaStreamRef.current;
    mediaStreamRef.current = null;
    if (media) {
      for (const track of media.getTracks()) {
        try {
          track.stop();
        } catch {
          /* yoksay */
        }
      }
    }
    activeRef.current = false;
    setStream(null);
    setSpeaking(false);
    setConnecting(false);
    setActive(false);
  }, []);

  const stop = useCallback(() => {
    manualStopRef.current = true;
    cleanup();
  }, [cleanup]);

  const playPcm = useCallback((bytes: Uint8Array) => {
    const ctx = playCtxRef.current;
    if (!ctx) return;
    const samples = decodePcm16Bytes(bytes);
    if (samples.length === 0) return;
    const buffer = ctx.createBuffer(1, samples.length, PCM_OUTPUT_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const queue = queueRef.current;
    const startAt = Math.max(ctx.currentTime + 0.02, queue.nextStartTime);
    const duration = samples.length / PCM_OUTPUT_RATE;
    const handle: PlaybackHandle = {
      stop: () => {
        try {
          src.stop();
        } catch {
          /* zaten durmuş */
        }
      },
    };
    queue.track(handle, startAt, startAt + duration);
    src.onended = () => {
      queue.untrack(handle);
      if (!queue.playing) setSpeaking(false);
    };
    try {
      src.start(startAt);
      setSpeaking(true);
    } catch {
      queue.untrack(handle);
    }
  }, []);

  const startCapture = useCallback(
    (media: MediaStream, ws: WebSocket) => {
      const Ctor = getAudioContextCtor();
      if (!Ctor) throw new Error("Web Audio desteklenmiyor.");
      let captureCtx: AudioContext;
      try {
        captureCtx = new Ctor({ sampleRate: PCM_INPUT_RATE });
      } catch {
        captureCtx = new Ctor();
      }
      captureCtxRef.current = captureCtx;
      const playCtx = new Ctor();
      playCtxRef.current = playCtx;
      void playCtx.resume?.().catch(() => {});

      const source = captureCtx.createMediaStreamSource(media);
      const processor = captureCtx.createScriptProcessor(4096, 1, 1);
      const gain = captureCtx.createGain();
      gain.gain.value = 0;
      source.connect(processor);
      processor.connect(gain);
      gain.connect(captureCtx.destination);
      sourceRef.current = source;
      processorRef.current = processor;
      gainRef.current = gain;
      void captureCtx.resume?.().catch(() => {});

      processor.onaudioprocess = (event) => {
        if (ws.readyState !== WebSocket.OPEN || queueRef.current.playing) return;
        const input = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input);
        // Yerel barge-in: asistan konuşurken kullanıcı sesi yükselirse çalmayı hemen kes.
        let sum = 0;
        for (let i = 0; i < copy.length; i++) sum += copy[i] * copy[i];
        const rms = Math.sqrt(sum / Math.max(1, copy.length));
        if (rms > 0.045 && queueRef.current.playing) {
          queueRef.current.interrupt();
          setSpeaking(false);
        }
        try {
          ws.send(encodeMicChunk(copy, captureCtx.sampleRate));
        } catch {
          /* soket kapanıyor */
        }
      };
    },
    [],
  );

  const start = useCallback(async () => {
    if (activeRef.current) return;
    const Ctor = getAudioContextCtor();
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof WebSocket === "undefined" ||
      !Ctor
    ) {
      setError("Bu tarayıcı sesli konuşmayı desteklemiyor.");
      return;
    }
    setError(null);
    setConnecting(true);
    manualStopRef.current = false;
    let media: MediaStream | null = null;
    let ws: WebSocket | null = null;
    try {
      media = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = media;
      setStream(media);
      activeRef.current = true;

      const params = new URLSearchParams();
      const sessionId = optsRef.current.sessionId;
      if (sessionId) params.set("sessionId", sessionId);
      if (optsRef.current.botId) params.set("botId", optsRef.current.botId);
      const query = params.toString();
      const socket = new WebSocket(`${wsBaseUrl()}/api/voice/live${query ? `?${query}` : ""}`);
      ws = socket;
      socket.binaryType = "arraybuffer";
      wsRef.current = socket;

      let serverClosed = false;
      socket.onopen = () => {
        if (wsRef.current !== socket || !mediaStreamRef.current) return;
        try {
          startCapture(mediaStreamRef.current, socket);
          setActive(true);
        } catch (err) {
          setError((err as Error).message || "Ses yakalama başlatılamadı.");
          stop();
          onEventIncoming({ type: "error", message: (err as Error).message });
        }
      };
      socket.onmessage = (event) => {
        if (wsRef.current !== socket) return;
        if (typeof event.data === "string") {
          let msg: any;
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "interrupted") {
            queueRef.current.interrupt();
            setSpeaking(false);
          } else if (msg.type === "ready") {
            setConnecting(false);
          } else if (msg.type === "error") {
            setError(String(msg.message ?? "Ses oturumu hatası"));
          } else if (msg.type === "closed") {
            serverClosed = true;
            if (!manualStopRef.current) {
              const detail =
                (typeof msg.message === "string" && msg.message.trim()) ||
                (typeof msg.reason === "string" && msg.reason.trim()) ||
                (typeof msg.code === "number" ? `kod ${msg.code}` : "sebep bildirilmedi");
              setError(`Ses oturumu kapandı: ${detail}`);
            }
          }
          onEventIncoming(msg);
        } else {
          const bytes =
            event.data instanceof ArrayBuffer
              ? new Uint8Array(event.data)
              : event.data instanceof Blob
                ? null
                : new Uint8Array(event.data as ArrayBufferLike);
          if (bytes) playPcm(bytes);
          else if (event.data instanceof Blob) {
            void event.data.arrayBuffer().then((buf) => {
              if (wsRef.current === socket) playPcm(new Uint8Array(buf));
            });
          }
        }
      };
      socket.onerror = () => {
        if (wsRef.current !== socket) return;
        setError("Ses sunucusuna bağlanılamadı.");
      };
      socket.onclose = (event) => {
        if (wsRef.current === socket) {
          if (!manualStopRef.current && !serverClosed && event && !event.wasClean) {
            setError(
              `Ses oturumu kapandı: ${event.reason?.trim() || `kod ${event.code}`}`,
            );
          }
          cleanup();
        }
      };
      setActive(true);
    } catch (err) {
      if (media) {
        for (const track of media.getTracks()) track.stop();
      }
      mediaStreamRef.current = null;
      try {
        ws?.close();
      } catch {
        /* yoksay */
      }
      wsRef.current = null;
      activeRef.current = false;
      setStream(null);
      setActive(false);
      setConnecting(false);
      const name = (err as Error)?.name;
      setError(
        name === "NotAllowedError"
          ? "Mikrofon izni verilmedi; sesli konuşma başlatılamadı."
          : name === "NotFoundError"
            ? "Mikrofon bulunamadı."
            : (err as Error)?.message || "Sesli konuşma başlatılamadı.",
      );
    }

    function onEventIncoming(ev: any) {
      try {
        void optsRef.current.onEvent(ev);
      } catch {
        /* yoksay */
      }
    }
  }, [cleanup, playPcm, startCapture, stop]);

  const toggle = useCallback(async () => {
    if (activeRef.current) {
      stop();
      return;
    }
    await start();
  }, [start, stop]);

  const respondApproval = useCallback(
    (id: string, decision: { approved: boolean; remember?: boolean }): boolean => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(
          JSON.stringify({
            type: "approval_response",
            id,
            approved: decision.approved === true,
            remember: decision.remember === true,
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  useEffect(() => () => cleanup(), [cleanup]);

  const state = !active ? "idle" : connecting ? "connecting" : speaking ? "speaking" : "listening";

  return {
    active,
    connecting,
    speaking,
    stream,
    state,
    supported,
    error,
    toggle,
    stop,
    respondApproval,
  };
}
