import type { Writable } from "node:stream";
import { PosixLoomError } from "../core/errors.js";

/** Wait for each chunk so a slow pipe cannot retain an entire task's log. */
export async function writeOutput(output: Writable, data: string | Uint8Array, timeoutMs: number): Promise<void> {
  let rejectWrite: ((error: Error) => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const closed = (): PosixLoomError => new PosixLoomError("CLI_OUTPUT_CLOSED", "Command output closed before writing finished");
  const onError = (error: Error): void => { rejectWrite?.(error); };
  const onClose = (): void => onError(closed());
  output.on("error", onError);
  output.on("close", onClose);
  try {
    if (output.destroyed || output.writableEnded) throw closed();
    await new Promise<void>((resolve, reject) => {
      rejectWrite = reject;
      timer = setTimeout(() => {
        reject(new PosixLoomError("CLI_OUTPUT_TIMEOUT", "Command output did not drain before the configured deadline", { timeoutMs }));
        output.destroy();
      }, timeoutMs);
      output.write(data, (error) => {
        // Writable may schedule its error event after this callback, including
        // when a custom sink fails from a Promise continuation.
        if (error) process.nextTick(() => reject(error));
        else resolve();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    output.off("error", onError);
    output.off("close", onClose);
  }
}
