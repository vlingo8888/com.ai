/**
 * What this machine knows about the published site, in `.nata/publish.json` (never saved to the cloud):
 * enough to tell a file the user deleted from one that only exists on another computer, and to publish
 * again when only `NEXT_PUBLIC_*` values changed.
 */
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

export interface PublishState {
  viewId: number;
  /** `public/` URL paths of the last publish from this machine ("/logo.png") */
  publicPaths?: string[];
  /** `public/` URL paths deleted here and saved since */
  deletedPublic?: string[];
  /** Project files the last save before a publish left out of the cloud (project over the size limit) */
  unsaved?: string[];
  /** Hash of the `NEXT_PUBLIC_*` values of the last publish from this machine */
  envHash?: string;
}

const file = (dir: string) => join(dir, ".nata", "publish.json");

export function readPublishState(dir: string, viewId: number): PublishState {
  try {
    const state = JSON.parse(readFileSync(file(dir), "utf-8")) as PublishState;
    // Linked to another app since: nothing here is about that one
    if (state.viewId === viewId) return state;
  } catch {}
  return { viewId };
}

export function writePublishState(dir: string, state: PublishState): void {
  // Losing it only costs a warning at the next publish
  try {
    if (!existsSync(join(dir, ".nata"))) mkdirSync(join(dir, ".nata"), { recursive: true });
    writeFileSync(file(dir), JSON.stringify(state, null, 2) + "\n");
  } catch {}
}

/** "public/a b.png" → "/a b.png" as the publisher names it; null outside `public/` */
export const publicUrlPath = (path: string) => (path.startsWith("public/") ? path.slice("public".length).normalize("NFC") : null);

/** After a save: `public/` files it deleted (the next publish takes them off the site) and those it left out */
export function recordPublicSave(dir: string, viewId: number, deleted: string[], unsaved: string[]): void {
  const paths = deleted.map(publicUrlPath).filter((p): p is string => p !== null);
  const state = readPublishState(dir, viewId);
  if (paths.length === 0 && unsaved.length === 0 && !state.unsaved) return;
  writePublishState(dir, {
    ...state,
    deletedPublic: [...new Set([...(state.deletedPublic ?? []), ...paths])].sort(),
    unsaved: unsaved.length > 0 ? unsaved : undefined,
  });
}

export function envHash(values: Record<string, string>): string | undefined {
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? undefined : createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 16);
}
