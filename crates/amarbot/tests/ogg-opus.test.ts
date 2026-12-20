import { describe, expect, it } from "bun:test";
import { crc32, muxOggOpus, opusPacketSamples } from "../src/ogg-opus";

/** Split an Ogg file into pages with their header fields. */
function pages(file: Uint8Array) {
  const result = [];
  for (let at = 0; at < file.length;) {
    const view = new DataView(file.buffer, file.byteOffset + at);
    const segments = view.getUint8(26);
    const lacing = [...file.subarray(at + 27, at + 27 + segments)];
    const size = 27 + segments + lacing.reduce((a, b) => a + b, 0);
    const page = file.slice(at, at + size);
    const stored = view.getUint32(22, true);
    new DataView(page.buffer).setUint32(22, 0, true);
    result.push({
      magic: String.fromCharCode(...page.subarray(0, 4)),
      flags: view.getUint8(5),
      granule: view.getBigUint64(6, true),
      sequence: view.getUint32(18, true),
      crcValid: crc32(page) === stored,
      lacing,
      body: page.subarray(27 + segments),
    });
    at += size;
  }
  return result;
}

describe("Ogg Opus", () => {
  it("reads packet durations from the TOC byte", () => {
    const toc = (config: number, code: number) => (config << 3) | code;
    expect(opusPacketSamples(Uint8Array.of(toc(31, 0)))).toBe(960); // CELT 20 ms
    expect(opusPacketSamples(Uint8Array.of(toc(1, 0)))).toBe(960); // SILK 20 ms
    expect(opusPacketSamples(Uint8Array.of(toc(3, 1)))).toBe(5760); // 2 x 60 ms
    expect(opusPacketSamples(Uint8Array.of(toc(14, 0)))).toBe(480); // hybrid 10 ms
    expect(opusPacketSamples(Uint8Array.of(toc(16, 3), 3))).toBe(360); // 3 x 2.5 ms
  });

  it("uses Ogg's unreflected CRC-32", () => {
    // CRC-32/POSIX check value without its final inversion.
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(
      (0x765e7680 ^ 0xffffffff) >>> 0,
    );
  });

  it("writes headers, laced packets, granules, and end of stream", () => {
    const big = new Uint8Array(300).fill(7);
    const file = muxOggOpus(
      [
        { data: new Uint8Array([1, 2, 3]), samples: 960 },
        { data: big, samples: 960 },
      ],
      312,
      16_000,
    );
    const [head, tags, audio, ...rest] = pages(file);
    expect(rest).toEqual([]);
    for (const page of [head!, tags!, audio!]) {
      expect(page.magic).toBe("OggS");
      expect(page.crcValid).toBe(true);
    }
    expect(head!.flags).toBe(0x02);
    expect(String.fromCharCode(...head!.body.subarray(0, 8))).toBe("OpusHead");
    const headView = new DataView(head!.body.buffer, head!.body.byteOffset);
    expect(headView.getUint16(10, true)).toBe(312);
    expect(headView.getUint32(12, true)).toBe(16_000);
    expect(String.fromCharCode(...tags!.body.subarray(0, 8))).toBe("OpusTags");
    expect([head!.sequence, tags!.sequence, audio!.sequence]).toEqual([
      0, 1, 2,
    ]);
    expect(audio!.flags).toBe(0x04);
    expect(audio!.granule).toBe(312n + 1920n);
    expect(audio!.lacing).toEqual([3, 255, 45]);
  });

  it("starts a new page when the lacing table would overflow", () => {
    const packets = Array.from({ length: 300 }, () => ({
      data: new Uint8Array(10),
      samples: 960,
    }));
    const audio = pages(muxOggOpus(packets, 0, 16_000)).slice(2);
    expect(audio.map((page) => page.lacing.length)).toEqual([255, 45]);
    expect(audio.map((page) => page.granule)).toEqual([
      255n * 960n,
      300n * 960n,
    ]);
    expect(audio.map((page) => page.flags)).toEqual([0, 0x04]);
  });
});
