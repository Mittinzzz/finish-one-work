#!/usr/bin/env node

import { createProgram, formatCliError } from "./program.js";

try {
  await createProgram().parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`错误：${formatCliError(error)}\n`);
  process.exitCode = 1;
}
