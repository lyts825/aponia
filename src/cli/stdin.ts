import { TextDecoder } from "node:util";

/**
 * Read a shell script from standard input as strict UTF-8.
 * Invalid byte sequences are rejected instead of being silently replaced.
 */
export async function readStandardInput(input: AsyncIterable<Buffer | string> = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1024 * 1024) throw new Error("Shell stdin script exceeds 1 MiB");
    chunks.push(buffer);
  }
  try {
    // fatal=true prevents malformed input from changing the script via U+FFFD.
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).replace(/^\uFEFF/, "");
  } catch {
    throw new Error("Shell stdin is not valid UTF-8");
  }
}
