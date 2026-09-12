import { rm } from "node:fs/promises";

// Keep generated output aligned with the current source tree. TypeScript does
// not remove stale files when sources are renamed or deleted.
await rm("dist", { recursive: true, force: true });
