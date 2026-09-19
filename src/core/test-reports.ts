import { PosixLoomError } from "./errors.js";
import { isRecord } from "./execution-request.js";

export interface TestCase { name: string; suite: string; status: "passed" | "failed" | "skipped"; durationMs: number; message?: string }
export interface TestReport {
  path: string; format: "junit" | "json"; total: number; passed: number; failed: number; skipped: number;
  durationMs: number; passRate: number; cases: TestCase[]; truncated: boolean;
}
function invalid(message: string): never { throw new PosixLoomError("TEST_REPORT_INVALID", message); }
function xmlText(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (raw, entity: string) => {
    if (entity[0] !== "#") return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[entity] ?? raw;
    const code = entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : invalid("Invalid XML character reference");
  });
}
function junit(text: string): TestCase[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) invalid("XML declarations with DTD/entities are not supported");
  const cases: TestCase[] = [], stack: Array<{ name: string; attributes: Record<string, string> }> = [];
  let current: TestCase | undefined, offset = 0, roots = 0;
  const token = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml[\s\S]*?\?>|<\/?[A-Za-z_][\w:.-]*(?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?>|[^<]+/gy;
  for (;;) {
    token.lastIndex = offset;
    const match = token.exec(text);
    if (!match) break;
    offset = token.lastIndex;
    const value = match[0];
    if (value.startsWith("<!--") || value.startsWith("<?xml")) continue;
    if (value.startsWith("<![CDATA[") || value[0] !== "<") {
      if (current && ["failure", "error"].includes(stack.at(-1)?.name ?? "")) current.message = ((current.message ?? "") + (value.startsWith("<![CDATA[") ? value.slice(9, -3) : xmlText(value))).slice(0, 512);
      else if (!stack.length && value.trim()) invalid("Text outside the XML root");
      continue;
    }
    const name = value.match(/^<\/?([\w:.-]+)/)![1];
    if (value.startsWith("</")) {
      if (stack.pop()?.name !== name) invalid("Mismatched XML tags");
      if (name === "testcase" && current) { cases.push(current); current = undefined; }
      continue;
    }
    const attributes: Record<string, string> = Object.create(null);
    for (const attribute of value.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (Object.hasOwn(attributes, attribute[1])) invalid("Duplicate XML attribute");
      attributes[attribute[1]] = xmlText(attribute[2] ?? attribute[3]);
    }
    if (!stack.length) { roots++; if (roots !== 1 || !["testsuites", "testsuite"].includes(name)) invalid("Expected a JUnit testsuite root"); }
    if (stack.length >= 64) invalid("XML nesting limit exceeded");
    if (name === "testcase") {
      if (current || cases.length >= 10000) invalid("JUnit testcase limit exceeded or nested testcase");
      const duration = Number(attributes.time ?? 0) * 1000;
      if (!Number.isFinite(duration) || duration < 0) invalid("Invalid testcase duration");
      current = { name: (attributes.name ?? "Unnamed test").slice(0, 256), suite: (attributes.classname ?? [...stack].reverse().find((item) => item.name === "testsuite")?.attributes.name ?? "").slice(0, 128), status: "passed", durationMs: duration };
    } else if (current && (name === "failure" || name === "error")) {
      current.status = "failed"; current.message = (attributes.message ?? "").slice(0, 512);
    } else if (current && name === "skipped" && current.status !== "failed") current.status = "skipped";
    if (!value.endsWith("/>")) stack.push({ name, attributes });
    else if (name === "testcase" && current) { cases.push(current); current = undefined; }
  }
  if (offset !== text.length || stack.length || roots !== 1) invalid("Incomplete or unsupported JUnit XML");
  return cases;
}
export function parseTestReport(data: Buffer, format: "junit" | "json", path = ""): TestReport {
  if (data.length > 1024 * 1024) invalid("Test report exceeds 1 MiB");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch { return invalid("Test report must be UTF-8"); }
  let cases: TestCase[];
  if (format === "junit") cases = junit(text);
  else {
    let value: unknown;
    try { value = JSON.parse(text); } catch { return invalid("Test report is not valid JSON"); }
    if (!isRecord(value) || !Array.isArray(value.tests) || value.tests.length > 10000) invalid("JSON report requires a tests array of at most 10000 cases");
    cases = value.tests.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string" || !["passed", "failed", "skipped"].includes(entry.status as string) || (entry.durationMs !== undefined && (typeof entry.durationMs !== "number" || !Number.isFinite(entry.durationMs) || entry.durationMs < 0)) || (entry.suite !== undefined && typeof entry.suite !== "string") || (entry.message !== undefined && typeof entry.message !== "string")) invalid("Invalid test case");
      return { name: entry.name.slice(0, 256), suite: (entry.suite as string ?? "").slice(0, 128), status: entry.status as TestCase["status"], durationMs: entry.durationMs as number ?? 0, ...(entry.message ? { message: (entry.message as string).slice(0, 512) } : {}) };
    });
  }
  const passed = cases.filter((entry) => entry.status === "passed").length;
  const failed = cases.filter((entry) => entry.status === "failed").length;
  return { path, format, total: cases.length, passed, failed, skipped: cases.length - passed - failed, durationMs: cases.reduce((sum, entry) => sum + entry.durationMs, 0), passRate: passed + failed ? passed / (passed + failed) : 0, cases: [...cases.filter((entry) => entry.status === "failed"), ...cases.filter((entry) => entry.status !== "failed")].slice(0, 50), truncated: cases.length > 50 };
}
