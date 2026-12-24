// Opus, compiled to WebAssembly: no native build on the customer's server. Loaded with the first call.

interface OpusModule {
  Encoder: new (o: { channels: number; sample_rate: number; application: string }) => { encode(pcm: Int16Array): Uint8Array; ctl(cmd: number, arg?: number): number; drop(): void };
  Decoder: new (o: { channels: number; sample_rate: number }) => { decode(packet: Uint8Array): Uint8Array; drop(): void };
}

const SET_BITRATE = 4002;
const SET_INBAND_FEC = 4012;
const SET_PACKET_LOSS_PERCENT = 4014;
const SET_SIGNAL = 4024;
const SIGNAL_VOICE = 3001;

export interface OpusEncoder {
  encode(frame: Int16Array): Uint8Array;
  close(): void;
}
export interface OpusDecoder {
  decode(packet: Uint8Array): Int16Array;
  close(): void;
}

let loading: Promise<OpusModule> | undefined;

export async function loadOpus(): Promise<{ encoder(): OpusEncoder; decoder(): OpusDecoder }> {
  // @ts-expect-error the wasm entry has no type declarations
  const m = await (loading ??= import("@evan/opus/wasm/index.js").then((x: { default?: OpusModule } & OpusModule) => x.default ?? x));
  return {
    encoder() {
      const e = new m.Encoder({ channels: 1, sample_rate: 48_000, application: "voip" });
      e.ctl(SET_BITRATE, 32_000);
      e.ctl(SET_INBAND_FEC, 1);
      e.ctl(SET_PACKET_LOSS_PERCENT, 5);
      e.ctl(SET_SIGNAL, SIGNAL_VOICE);
      return { encode: (f) => Uint8Array.from(e.encode(f)), close: () => e.drop() };
    },
    decoder() {
      const d = new m.Decoder({ channels: 1, sample_rate: 48_000 });
      return {
        decode: (p) => {
          const b = Uint8Array.from(d.decode(p)); // copied: the view must be aligned, and the decoder reuses memory
          return new Int16Array(b.buffer, 0, b.length >> 1);
        },
        close: () => d.drop(),
      };
    },
  };
}
