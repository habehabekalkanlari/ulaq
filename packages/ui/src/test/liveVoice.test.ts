import { describe, expect, mock, test } from "bun:test";
import {
  PCM_INPUT_RATE,
  PCM_OUTPUT_RATE,
  PlaybackQueue,
  decodePcm16Bytes,
  encodeMicChunk,
  floatToPcm16Bytes,
  resampleLinear,
} from "../liveVoice";

describe("sesli mod PCM yardımcıları", () => {
  test("48kHz örnekleri 16kHz'e indirger ve PCM16 baytlarına çevirir", () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) input[i] = i % 2 === 0 ? 0.5 : -0.5;
    const down = resampleLinear(input, 48000, PCM_INPUT_RATE);
    expect(down.length).toBe(1600);
    const bytes = encodeMicChunk(input, 48000);
    // 1600 örnek × 2 bayt
    expect(bytes.byteLength).toBe(3200);
    const samples = decodePcm16Bytes(bytes);
    expect(samples.length).toBe(1600);
    expect(samples[0]).toBeGreaterThan(16000);
    expect(samples[1]).toBeLessThan(-16000);
  });

  test("float -> PCM16 -> Int16 gidiş-dönüşü", () => {
    const bytes = floatToPcm16Bytes(new Float32Array([0, 0.5, -0.5, 1, -1]));
    const samples = decodePcm16Bytes(bytes);
    expect(samples[0]).toBe(0);
    expect(samples[1]).toBe(16384);
    expect(samples[2]).toBe(-16384);
    expect(samples[3]).toBe(32767);
    expect(samples[4]).toBe(-32768);
    expect(PCM_OUTPUT_RATE).toBe(24000);
  });

  test("barge-in tüm çalan sesleri durdurur ve kuyruğu sıfırlar", () => {
    const queue = new PlaybackQueue();
    const stopA = mock(() => {});
    const stopB = mock(() => {});
    queue.track({ stop: stopA }, 0, 0.5);
    queue.track({ stop: stopB }, 0.5, 1);
    expect(queue.playing).toBe(true);
    expect(queue.nextStartTime).toBe(1);

    queue.interrupt();
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
    expect(queue.playing).toBe(false);
    expect(queue.nextStartTime).toBe(0);
  });
});
