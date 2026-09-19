/** Literal byte redaction; retains enough tail to cover secrets split across chunks. */
export class SecretRedactor {
  private pending: Buffer = Buffer.alloc(0);
  private readonly patterns: Buffer[];
  private readonly longest: number;
  constructor(values: string[]) {
    this.patterns = [...new Set(values.filter(Boolean))].map((value) => Buffer.from(value)).sort((a, b) => b.length - a.length);
    this.longest = this.patterns[0]?.length ?? 0;
  }
  write(data: Buffer, final = false): Buffer {
    if (!this.longest) return data;
    this.pending = Buffer.concat([this.pending, data]);
    const end = final ? this.pending.length : Math.max(0, this.pending.length - this.longest + 1);
    const chunks: Buffer[] = [];
    let offset = 0;
    while (offset < end) {
      let found = -1, size = 0;
      for (const pattern of this.patterns) {
        const index = this.pending.indexOf(pattern, offset);
        if (index >= 0 && (found < 0 || index < found)) { found = index; size = pattern.length; }
      }
      if (found < 0 || found >= end) { chunks.push(this.pending.subarray(offset, end)); offset = end; }
      else { chunks.push(this.pending.subarray(offset, found), Buffer.from("[REDACTED]")); offset = found + size; }
    }
    this.pending = Buffer.from(this.pending.subarray(offset));
    return Buffer.concat(chunks);
  }
  finish(): Buffer { return this.write(Buffer.alloc(0), true); }
}
export function redactBytes(data: Buffer, values: string[]): Buffer { return new SecretRedactor(values).write(data, true); }
