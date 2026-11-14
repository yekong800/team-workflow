import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ROLE_TEMPLATES } from "../shared/pipeline-template";
import { ProjectStore } from "./store";

const IGNORED = new Set(["node_modules", ".git", ".team-workflow", "build", "dist", "Pods", ".idea", ".vscode", "DerivedData"]);

export interface ScanResult {
  rootPath: string;
  exists: boolean;
  directories: string[];
  suggestions: Record<string, string>;
  alreadyInitialized: boolean;
}

/** Lists top-level directories and suggests which one each module template maps to. */
export async function scanProjectRoot(input: string): Promise<ScanResult> {
  const rootPath = path.resolve(input);
  let isDir = false;
  try {
    isDir = (await stat(rootPath)).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { rootPath, exists: false, directories: [], suggestions: {}, alreadyInitialized: false };

  const entries = await readdir(rootPath, { withFileTypes: true });
  const directories = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !IGNORED.has(e.name))
    .map((e) => e.name)
    .sort();

  const suggestions: Record<string, string> = {};
  const moduleHints: Record<string, string[]> = {};
  for (const tpl of Object.values(ROLE_TEMPLATES)) {
    moduleHints[tpl.module] = [...(moduleHints[tpl.module] ?? []), ...tpl.dirHints];
  }
  const used = new Set<string>();
  for (const [module, hints] of Object.entries(moduleHints)) {
    const match = directories.find((dir) => !used.has(dir) && hints.some((hint) => dir.toLowerCase() === hint.toLowerCase()));
    if (match) {
      suggestions[module] = match;
      used.add(match);
    }
  }
  // Requirements are created on demand; suggest the default name when nothing matched.
  if (!suggestions.requirements) suggestions.requirements = "requirements";

  return { rootPath, exists: true, directories, suggestions, alreadyInitialized: await ProjectStore.isInitialized(rootPath) };
}
