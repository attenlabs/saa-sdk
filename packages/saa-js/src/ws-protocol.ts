export const MSG_AUDIO = 0x01;
export const MSG_VIDEO = 0x02;

export type ServerMessage =
  | {
      type: "prediction";
      class: number | null;
      // Server's UI-preferred class (e.g. low-conf class-2 relabelled to
      // class-1). Falls back to `class` when absent.
      display_class?: number | null;
      confidence: number | null;
      source: string;
      num_faces: number;
      responding?: boolean;
    }
  | { type: "vad"; is_speech: boolean; probability: number }
  | { type: "state"; state: "listening" | "sending" | "cancelled" }
  | {
      type: "turn_ready";
      duration: number;
      audio_base64: string;
      frames?: Array<{ ts_offset_s: number; image_base64: string }>;
      /** Optional turn-context tag (e.g., "interjection_follow_up"). */
      context?: string;
      server_turn_ready_ts_ms?: number;
    }
  | { type: "started"; session_id?: string | null; interrupts?: boolean }
  | { type: "warmup_complete"; session_id?: string | null }
  | { type: "config"; model_class2_threshold?: number; interrupts?: boolean; reason?: string }
  | { type: "interrupt"; fade_ms?: number; confidence?: number }
  | {
      type: "interjection";
      reason: string;
      audio_base64: string;
      duration_s: number;
    }
  | {
      type: "utterance_ended";
      seq: number;
      text: string;
      prediction: 1 | 2 | null;
      confidence: number | null;
      decision: "respond" | "not_respond";
      reason: string;
      start_s: number;
      end_s: number;
      truncated: boolean;
      assistant_turns: number;
      preview: boolean;
      latency_ms: number | null;
      audio_base64?: string;
    }
  | {
      type: "utterance_config";
      enabled: boolean;
      class1_threshold: number;
      preview: boolean;
      reason?: string;
    }
  | {
      type: "error";
      message: string;
      detail?: string;
      /** "video_stall" | "no_video" from the video-stall guard, which then closes 1011. */
      code?: string;
    }
  | { type: "pong"; client_ts?: number; server_ts?: number };

export function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
}

export function frameBinary(tag: number, payload: ArrayBufferLike): ArrayBuffer {
  const src = new Uint8Array(payload);
  const out = new Uint8Array(1 + src.byteLength);
  out[0] = tag;
  out.set(src, 1);
  return out.buffer;
}
