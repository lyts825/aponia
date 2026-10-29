import type { Readable } from "node:stream";
import { PosixLoomError } from "../errors.js";
import type { ProcessRunOptions, ProcessOutputEvent } from "./contracts.js";

const TRUNCATION_MARKER = Buffer.from("\n[PosixLoom OUTPUT TRUNCATED]\n");

/** Grow only as output arrives; limits are ceilings, not eager reservations. */
function reserve(buffer: Buffer | undefined, used: number, required: number, limit: number): Buffer {
  if (buffer && buffer.length >= required) return buffer;
  const capacity = Math.min(limit, Math.max(required, (buffer?.length ?? 0) * 2, 4096));
  const grown = Buffer.allocUnsafe(capacity);
  buffer?.copy(grown, 0, 0, used);
  return grown;
}

/** Validate the capture limit before either backend can create a process. */
export function validateOutputLimit(maxBytes: number): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new PosixLoomError("OUTPUT_LIMIT_INVALID", "maxOutputBytes must be positive", { maxBytes });
}

/**
 * 头尾截断式输出收集器。
 *
 * 为什么头尾截断：诊断价值往往集中在输出开头（命令头、配置回显、早期错误）
 * 与结尾（错误摘要、退出信息），只保留头部会丢掉最有价值的尾部，全量保留又
 * 会爆内存。因此在恒定内存占用下保留 headLimit + tailLimit 字节，超出部分
 * 丢弃，并在 finish() 时于两段之间插入 "\n[PosixLoom OUTPUT TRUNCATED]\n" 标记，
 * 让下游能明确感知中间有内容被丢弃。
 *
 * totalBytes 始终按真实字节数累计（与保留策略无关），因此结果里的
 * stdoutBytes/stderrBytes 反映进程真实产出规模而非截断后大小。
 */
export class OutputCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head?: Buffer;
  private tail?: Buffer;
  private headBytes = 0;
  private tailBytes = 0;
  private tailOffset = 0;
  totalBytes = 0;
  constructor(private readonly maxBytes: number) {
    validateOutputLimit(maxBytes);
    this.headLimit = Math.ceil(maxBytes / 2);
    this.tailLimit = Math.floor(maxBytes / 2);
  }
  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.totalBytes += chunk.length;
    const headCount = Math.min(chunk.length, this.headLimit - this.headBytes);
    if (headCount) {
      this.head = reserve(this.head, this.headBytes, this.headBytes + headCount, this.headLimit);
      chunk.copy(this.head, this.headBytes, 0, headCount);
      this.headBytes += headCount;
    }
    const remainder = chunk.subarray(headCount);
    if (!remainder.length || this.tailLimit === 0) return;
    // The head is already full before the tail is needed. Reserving this ring
    // now uses at most twice the bytes already received and avoids growing and
    // copying it repeatedly for sustained output.
    this.tail ??= Buffer.allocUnsafe(this.tailLimit);
    if (remainder.length >= this.tailLimit) {
      remainder.copy(this.tail, 0, remainder.length - this.tailLimit);
      this.tailOffset = 0; this.tailBytes = this.tailLimit;
      return;
    }
    const first = Math.min(remainder.length, this.tailLimit - this.tailOffset);
    remainder.copy(this.tail, this.tailOffset, 0, first);
    remainder.copy(this.tail, 0, first);
    this.tailOffset = (this.tailOffset + remainder.length) % this.tailLimit;
    this.tailBytes = Math.min(this.tailLimit, this.tailBytes + remainder.length);
  }
  finish(): { data: Buffer; truncated: boolean } {
    const truncated = this.totalBytes > this.maxBytes;
    const chunks: Buffer[] = [];
    if (this.head) chunks.push(this.head.subarray(0, this.headBytes));
    if (truncated) chunks.push(TRUNCATION_MARKER);
    if (this.tail) {
      if (this.tailBytes < this.tailLimit) chunks.push(this.tail.subarray(0, this.tailBytes));
      else chunks.push(this.tail.subarray(this.tailOffset), this.tail.subarray(0, this.tailOffset));
    }
    return { data: Buffer.concat(chunks, this.headBytes + this.tailBytes + (truncated ? TRUNCATION_MARKER.length : 0)), truncated };
  }
}

/**
 * 把可读流的 data 事件转发给收集器；chunk 可能是字符串（未设置编码时），
 * 统一转成 Buffer。也可传入自定义 push 复用本函数（如报告 fd 的无截断收集）。
 */
export function pipeReadable(stream: Readable | null, collector: { push(chunk: Buffer): void }): void {
  if (!stream) return;
  stream.on("data", (chunk: Buffer | string) => collector.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
}

/** 单个控制协议输出事件的最大原始字节数，Base64 后仍远低于 16 MiB 帧上限。 */
export const MAX_STREAM_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_OUTPUT_DRAIN_TIMEOUT_MS = 5000;
export const DEFAULT_MAX_REPORT_BYTES = 1024 * 1024;

type OutputDeliveryOutcome = { ok: true } | { ok: false; error: unknown };
interface OutputDeliveryToken {
  start?: () => void;
  finish?: (outcome: OutputDeliveryOutcome) => void;
}

// A sink may keep its Promise alive forever. Its reactions must retain only a
// detachable token, never the forwarder, process handles or queued output.
function finishOutputDelivery(token: OutputDeliveryToken, outcome: OutputDeliveryOutcome): void {
  const finish = token.finish;
  token.start = token.finish = undefined;
  finish?.(outcome);
}
function observeOutputDelivery(token: OutputDeliveryToken, result: void | Promise<void>): void {
  void Promise.resolve(result).then(
    () => finishOutputDelivery(token, { ok: true }),
    (error) => finishOutputDelivery(token, { ok: false, error }),
  );
}
function scheduleOutputDelivery(token: OutputDeliveryToken): void {
  queueMicrotask(() => {
    const start = token.start;
    token.start = undefined;
    start?.();
  });
}

/**
 * 把同步到达的 stdout/stderr 分片串行转发给异步接收器。
 *
 * 第一个待发送事件入队时暂停上游；队列完全排空后恢复。这样慢 Harness
 * 不会让 Promise 写队列无限积累。接收器异常只通知一次，由进程后端终止
 * 子进程并把结果收敛为 OUTPUT_SINK_FAILED。
 */
export class ProcessOutputForwarder {
  private sequence = 0;
  private readonly pending: ProcessOutputEvent[] = [];
  private readonly drainWaiters = new Set<() => void>();
  private active?: OutputDeliveryToken;
  private paused = false;
  private sinkFailed = false;

  constructor(
    private readonly sink: ProcessRunOptions["onOutput"],
    private readonly pause: () => void,
    private readonly resume: () => void,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  private fail(error: unknown): void {
    if (this.sinkFailed) return;
    this.sinkFailed = true;
    if (this.active) {
      this.active.start = this.active.finish = undefined;
      this.active = undefined;
    }
    this.pending.length = 0;
    try { this.onFailure(error); }
    finally { this.finishDraining(); }
  }

  private finishDraining(): void {
    if (this.paused) {
      this.paused = false;
      this.resume();
    }
    if (!this.active && !this.pending.length) {
      for (const resolve of this.drainWaiters) resolve();
    }
  }

  private pump(): void {
    if (this.active || this.sinkFailed) return;
    const event = this.pending.shift();
    if (!event) { this.finishDraining(); return; }
    const token: OutputDeliveryToken = {};
    this.active = token;
    token.finish = (outcome) => {
      this.active = undefined;
      if (outcome.ok) this.pump();
      else this.fail(outcome.error);
    };
    token.start = () => {
      try { observeOutputDelivery(token, this.sink?.(event)); }
      catch (error) { finishOutputDelivery(token, { ok: false, error }); }
    };
    scheduleOutputDelivery(token);
  }

  push(stream: ProcessOutputEvent["stream"], data: Buffer): void {
    if (!this.sink || !data.length || this.sinkFailed) return;
    for (let offset = 0; offset < data.length; offset += MAX_STREAM_CHUNK_BYTES) {
      const chunk = Buffer.from(data.subarray(offset, Math.min(offset + MAX_STREAM_CHUNK_BYTES, data.length)));
      const event: ProcessOutputEvent = { sequence: this.sequence++, stream, data: chunk };
      this.pending.push(event);
    }
    if (!this.paused) { this.paused = true; this.pause(); }
    this.pump();
  }

  async drain(timeoutMs: number): Promise<void> {
    if (!this.active && !this.pending.length) return;
    await new Promise<void>((resolve) => {
      const complete = (): void => {
        clearTimeout(timer);
        this.drainWaiters.delete(complete);
        resolve();
      };
      const timer = setTimeout(() => {
        this.fail(new PosixLoomError("OUTPUT_SINK_TIMEOUT", "Output sink did not drain before the configured deadline", { timeoutMs }));
      }, timeoutMs);
      this.drainWaiters.add(complete);
    });
  }

  get failed(): boolean {
    return this.sinkFailed;
  }
}
