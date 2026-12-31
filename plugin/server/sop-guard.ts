import { realpath } from "node:fs/promises";
import path from "node:path";
import type { SopFile, SopNode } from "../shared/sop";
import { nodeForPath } from "../shared/sop-project";

// Refuses file writes outside a session's own workspace (PRD F-WS-6). Only sessions in modes that ask permission
// reach this; the default "auto" mode writes without asking (tech-sop-evaluation 7.6), which F-WS-7 covers later.

const WRITE_TOOLS: Record<string, string[]> = {
  Write: ["file_path"],
  Edit: ["file_path"],
  MultiEdit: ["file_path"],
  NotebookEdit: ["notebook_path"],
};

/** The file a permission request wants to write, or null when it is not a file write we understand. */
export function writeTarget(request: { name: string; input?: Record<string, unknown> | null }): string | null {
  const keys = WRITE_TOOLS[request.name];
  if (!keys || !request.input) return null;
  for (const k of keys) {
    const v = request.input[k];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/**
 * Why the write must be refused, or null to leave the request to the user. `node` null = the project root (总控),
 * which must not change node directories (review-closure B5).
 */
export function guardReason(input: { root: string; sop: SopFile; dirs: Record<string, string>; node: SopNode | null; cwd: string; target: string }): string | null {
  const abs = path.resolve(input.cwd, input.target);
  const rel = path.relative(input.root, abs);
  const insideRoot = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  const nodes = input.sop.nodes.filter((n) => n.workspace).map((n) => ({ nodeId: n.id, dir: input.dirs[n.id] ?? n.workspace!.path }));
  const owner = insideRoot ? nodeForPath(nodes, rel) : null;
  const ownerName = owner ? input.sop.nodes.find((n) => n.id === owner)!.workspace!.title : null;
  const ownerDir = owner ? nodes.find((n) => n.nodeId === owner)!.dir : null;
  if (input.node) {
    const mine = input.dirs[input.node.id] ?? input.node.workspace!.path;
    if (insideRoot && (rel === mine || rel.startsWith(`${mine}/`))) return null;
    const where = ownerName ? `它属于「${ownerName}」工作区（${ownerDir}/），请让用户到那里的会话去改` : "它不在本工程的任何工作区里";
    return `Team Workflow：这个会话属于「${input.node.workspace!.title}」工作区，只能写 ${mine}/ 里的文件。${abs} 不在本工作区，${where}。`;
  }
  if (owner) return `Team Workflow：总控会话不改节点目录。${abs} 属于「${ownerName}」工作区（${ownerDir}/），请让用户到那里的会话去改。`;
  return null;
}

/**
 * The real path of `p` even when it does not exist yet: the nearest existing ancestor is resolved (so /tmp and
 * /private/tmp, or symlinked homes, compare equal) and the rest is appended.
 */
export async function canonicalPath(p: string): Promise<string> {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(await realpath(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}
