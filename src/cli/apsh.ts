#!/usr/bin/env node
process.argv.splice(2, 0, "apsh");
await import("./main.js");
