/**
 * Opus in an Ogg container (RFC 7845), encoded with WebCodecs. Speech at
 * 24 kb/s is roughly a tenth of 16 kHz WAV and transcribes the same, which
 * keeps uploads off a slow link's critical path. Browsers ship an Opus
 * encoder but no Ogg writer, so pages are written here.
 */

const bitrate = 24_000;
/** libopus encoder lookahead, used when the encoder does not report one. */
const defaultPreSkip = 312;

/** Ogg granule positions count 48 kHz samples regardless of input rate. */
export interface OpusPacket {
  data: Uint8Array;
  /** Duration in 48 kHz samples. */
  samples: number;
}

const supported = new Map<number, Promise<boolean>>();

/** Whether this runtime can encode mono Opus at `sampleRate`. */
export function canEncodeOpus(sampleRate: number): Promise<boolean> {
  let result = supported.get(sampleRate);
  if (!result) {
    result =
      typeof AudioEncoder !== "function" || typeof AudioData !== "function"
        ? Promise.resolve(false)
        : AudioEncoder.isConfigSupported(config(sampleRate))
            .then((support) => support.supported === true)
            .catch(() => false);
    supported.set(sampleRate, result);
  }
  return result;
}

function config(sampleRate: number): AudioEncoderConfig {
  return { codec: "opus", sampleRate, numberOfChannels: 1, bitrate };
}

/** Encode mono 16-bit PCM as an `audio/ogg` Opus file. Rejects if unsupported. */
export async function encodeOggOpus(
  samples: Int16Array,
  sampleRate: number,
): Promise<Blob> {
  if (!(await canEncodeOpus(sampleRate)))
    throw new Error("Opus encoding is unavailable");
  const packets: OpusPacket[] = [];
  let preSkip = defaultPreSkip;
  let failure: unknown;
  const encoder = new AudioEncoder({
    output(chunk, metadata) {
      const description = metadata?.decoderConfig?.description;
      if (description) preSkip = opusHeadPreSkip(description) ?? preSkip;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      // WebKitGTK reports each chunk's duration as the whole input's, so
      // read it from the packet itself.
      packets.push({ data, samples: opusPacketSamples(data) });
    },
    error(error) {
      failure = error;
    },
  });
  try {
    encoder.configure(config(sampleRate));
    const frame = new AudioData({
      format: "s16",
      sampleRate,
      numberOfChannels: 1,
      numberOfFrames: samples.length,
      timestamp: 0,
      data: samples,
    });
    encoder.encode(frame);
    frame.close();
    await encoder.flush();
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  if (failure) throw failure;
  if (!packets.length) throw new Error("Opus encoder produced no audio");
  return new Blob([muxOggOpus(packets, preSkip, sampleRate)], {
    type: "audio/ogg",
  });
}

/** Duration of an Opus packet in 48 kHz samples, from its TOC (RFC 6716 §3.1). */
export function opusPacketSamples(packet: Uint8Array): number {
  const toc = packet[0] ?? 0;
  const config = toc >> 3;
  // SILK: 10/20/40/60 ms; hybrid: 10/20 ms; CELT: 2.5/5/10/20 ms.
  const frame =
    config < 12
      ? [480, 960, 1920, 2880][config % 4]!
      : config < 16
        ? [480, 960][config % 2]!
        : [120, 240, 480, 960][config % 4]!;
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return frame * frames;
}

/** Read pre-skip from an `OpusHead` decoder description, if it is one. */
function opusHeadPreSkip(description: AllowSharedBufferSource) {
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(
        description.buffer,
        description.byteOffset,
        description.byteLength,
      )
    : new Uint8Array(description);
  if (
    bytes.length < 19 ||
    String.fromCharCode(...bytes.subarray(0, 8)) !== "OpusHead"
  )
    return undefined;
  return bytes[10]! | (bytes[11]! << 8);
}

/** Write Opus packets as a single-stream Ogg file. */
export function muxOggOpus(
  packets: OpusPacket[],
  preSkip: number,
  inputSampleRate: number,
  serial = 0x616d6172, // "amar"
): Uint8Array {
  const pages: Uint8Array[] = [];
  let sequence = 0;
  const page = (
    data: Uint8Array[],
    granule: bigint,
    flags: number,
  ): Uint8Array => {
    const lacing: number[] = [];
    for (const packet of data) {
      for (let left = packet.length; ; left -= 255) {
        lacing.push(Math.min(left, 255));
        if (left < 255) break;
      }
    }
    const size = data.reduce((total, packet) => total + packet.length, 0);
    const bytes = new Uint8Array(27 + lacing.length + size);
    const view = new DataView(bytes.buffer);
    bytes.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
    view.setUint8(5, flags);
    view.setBigUint64(6, granule, true);
    view.setUint32(14, serial, true);
    view.setUint32(18, sequence++, true);
    view.setUint8(26, lacing.length);
    bytes.set(lacing, 27);
    let offset = 27 + lacing.length;
    for (const packet of data) {
      bytes.set(packet, offset);
      offset += packet.length;
    }
    view.setUint32(22, crc32(bytes), true);
    return bytes;
  };

  const head = new Uint8Array(19);
  const headView = new DataView(head.buffer);
  head.set(ascii("OpusHead"));
  head[8] = 1; // version
  head[9] = 1; // channels
  headView.setUint16(10, preSkip, true);
  headView.setUint32(12, inputSampleRate, true);
  pages.push(page([head], 0n, 0x02));

  const vendor = ascii("amarcode");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(ascii("OpusTags"));
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  pages.push(page([tags], 0n, 0));

  // Fill each page up to the 255-entry lacing table; a page's granule is
  // the position at the end of its last packet.
  let granule = BigInt(preSkip);
  let batch: Uint8Array[] = [];
  let segments = 0;
  packets.forEach((packet, index) => {
    const needed = Math.floor(packet.data.length / 255) + 1;
    if (segments + needed > 255) {
      pages.push(page(batch, granule, 0));
      batch = [];
      segments = 0;
    }
    batch.push(packet.data);
    segments += needed;
    granule += BigInt(packet.samples);
    if (index === packets.length - 1) pages.push(page(batch, granule, 0x04));
  });

  const total = pages.reduce((sum, bytes) => sum + bytes.length, 0);
  const file = new Uint8Array(total);
  let offset = 0;
  for (const bytes of pages) {
    file.set(bytes, offset);
    offset += bytes.length;
  }
  return file;
}

function ascii(text: string) {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

let crcTable: Uint32Array | undefined;

/** Ogg's CRC-32: polynomial 0x04c11db7, unreflected, zero initial value. */
export function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index++) {
      let value = index << 24;
      for (let bit = 0; bit < 8; bit++)
        value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0;
  for (const byte of bytes)
    crc = ((crc << 8) ^ crcTable[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
}
