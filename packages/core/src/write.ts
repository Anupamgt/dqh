import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Components, DesignSystemDraft, Screens } from "./design-system.js";
import { ConfigError } from "./settings.js";
import { renderPreview } from "./preview.js";

export interface WriteOptions {
  /** Overwrite an existing design system. */
  force?: boolean;
  /** Also write preview.html. Default true. */
  preview?: boolean;
  components?: Components;
  screens?: Screens;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** True when `dir` already contains a design system. */
export function designSystemExists(dir: string): Promise<boolean> {
  return exists(path.join(dir, "system.json"));
}

const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

/** Write a design system as plain files. Refuses to overwrite unless `force` is set. Returns the files written. */
export async function writeDesignSystem(dir: string, draft: DesignSystemDraft, options: WriteOptions = {}): Promise<string[]> {
  const systemFile = path.join(dir, "system.json");
  if (!options.force && (await exists(systemFile))) {
    throw new ConfigError(`${systemFile}: a design system already exists here (use --force to overwrite)`);
  }
  await mkdir(dir, { recursive: true });

  const files: [string, string][] = [
    ["system.json", json(draft.system)],
    ["tokens.json", json(draft.tokens)],
    ["rules.md", draft.rules.endsWith("\n") ? draft.rules : draft.rules + "\n"],
  ];
  if (options.components) files.push(["components.json", json(options.components)]);
  if (options.screens) files.push(["screens.json", json(options.screens)]);
  if (options.preview !== false) files.push(["preview.html", renderPreview(draft)]);

  for (const [name, content] of files) await writeFile(path.join(dir, name), content, "utf8");
  return files.map(([name]) => path.join(dir, name));
}
