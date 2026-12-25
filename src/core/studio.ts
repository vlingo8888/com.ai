/**
 * Machine-readable events for COM Studio (the desktop app), which sets `COM_STUDIO=1` when it runs
 * `com dev`. Each event is one stdout line `::com-studio::{json}`; the app reads it instead of parsing
 * the human output (QR art, coloured banners). Nothing is printed outside the studio.
 */
export const STUDIO_PREFIX = "::com-studio::";

export type StudioEvent =
  /** The link the Zalo QR code encodes (open the mini app on a phone) */
  | { type: "zalo-qr"; url: string; appId: string; clientIp: string }
  /** A tunnel reconnected on a new public URL: links printed before it no longer work */
  | { type: "tunnel-url-changed"; label: string; url: string; previous: string }
  /** `com publish`: a build stage started (`percent` is where it starts on the 0–100 bar). Stages that
   * transfer data repeat with the bytes moved so far (`totalBytes` missing = size unknown). In the upload stage
   * `sentBytes === totalBytes` = waiting for the server */
  | { type: "publish-progress"; stage: string; percent: number; sentBytes?: number; totalBytes?: number }
  /** `com push`: how far the save is (0–100): scan, prepare, upload, commit, done */
  | { type: "save-progress"; stage: "scan" | "prepare" | "upload" | "commit" | "done"; percent: number; sentBytes?: number; totalBytes?: number }
  /** `com push`: files over the per-file limit, left out of the save (the copy on the cloud, if any, is kept) */
  | { type: "save-skipped-large"; files: Array<{ path: string; size: number }>; limit: number }
  /** `com push`: refused, the project is over the per-app limit; `largest` = biggest files first */
  | { type: "save-too-large"; totalBytes: number; limit: number; largest: Array<{ path: string; size: number }> }
  /** `com push`: code files that do not compile (`message` starts with "path:line:"). A plain save keeps them and
   * goes on; before a publish (`--code-only`) only the ones the server runs are listed, and nothing is saved */
  | { type: "save-failed-compile"; files: Array<{ path: string; message: string }> }
  /** `com publish`: what the build let through but may fail for visitors, most serious first */
  | { type: "publish-warnings"; items: string[] };

export const inStudio = () => process.env.COM_STUDIO === "1";

export function studioEvent(event: StudioEvent): void {
  if (inStudio()) console.log(`${STUDIO_PREFIX}${JSON.stringify(event)}`);
}
