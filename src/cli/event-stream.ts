import type { Writable } from "node:stream";
import { PosixLoomError } from "../core/errors.js";

// Durable job events contain at most 64 KiB of output plus Base64/JSON framing.
const MAX_FRAME_BYTES = 1024 * 1024;

/** Forward NDJSON with bounded framing, output backpressure and producer cleanup. */
export async function forwardEventStream(body: ReadableStream<Uint8Array>, output: Writable): Promise<void> {
  const reader = body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = Buffer.allocUnsafe(64 * 1024), length = 0, complete = false;
  let outputError: Error | undefined;
  let rejectWrite: ((error: Error) => void) | undefined;
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  const onError = (error: Error): void => { outputError ??= error; rejectWrite?.(outputError); cancel(); };
  const onClose = (): void => onError(new PosixLoomError("HTTP_STREAM_OUTPUT_CLOSED", "Event output closed before the stream finished"));
  output.on("error", onError);
  output.on("close", onClose);
  const append = (bytes: Uint8Array): void => {
    const required = length + bytes.length;
    if (required > MAX_FRAME_BYTES) throw new PosixLoomError("HTTP_STREAM_FRAME_TOO_LARGE", "Event stream frame exceeds 1 MiB");
    if (required > pending.length) {
      const grown = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(required, pending.length * 2)));
      pending.copy(grown, 0, 0, length); pending = grown;
    }
    pending.set(bytes, length); length = required;
  };
  const emit = async (): Promise<void> => {
    if (outputError) throw outputError;
    let line: string;
    try {
      const text = decoder.decode(pending.subarray(0, length));
      length = 0;
      if (!text.trim()) return;
      line = JSON.stringify(JSON.parse(text)) + "\n";
    } catch { throw new PosixLoomError("HTTP_STREAM_INVALID", "Event stream contains invalid UTF-8 or JSON"); }
    // Waiting for the write callback bounds pending output even when the sink's
    // high water mark is large, and propagates asynchronous write failures.
    try {
      await new Promise<void>((resolve, reject) => {
        rejectWrite = reject;
        output.write(line, (error) => {
          // Keep the error listener until Writable emits its deferred error,
          // even when the sink invokes this callback from a Promise continuation.
          if (error) process.nextTick(() => reject(error));
          else resolve();
        });
      });
    } finally { rejectWrite = undefined; }
  };
  try {
    if (output.destroyed || output.writableEnded) onClose();
    for (;;) {
      if (outputError) throw outputError;
      const { value, done } = await reader.read();
      if (outputError) throw outputError;
      if (done) break;
      let start = 0;
      for (;;) {
        const newline = value.indexOf(10, start);
        if (newline < 0) { append(value.subarray(start)); break; }
        append(value.subarray(start, newline));
        await emit(); start = newline + 1;
      }
    }
    if (length) await emit();
    if (outputError) throw outputError;
    complete = true;
  } finally {
    if (!complete) cancel();
    reader.releaseLock();
    output.off("error", onError);
    output.off("close", onClose);
  }
}
