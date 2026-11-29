#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { run, type Io } from "./program.js";

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;

const io: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  cwd: process.cwd(),
  env: process.env,
  ask: rl
    ? async (question) => {
        try {
          return await rl.question(question);
        } catch {
          return "";
        }
      }
    : undefined,
};

const code = await run(process.argv.slice(2), io);
rl?.close();
process.exitCode = code;
