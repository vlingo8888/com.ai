/**
 * What `com publish` tells the user after a build that succeeded: things that may not work for visitors.
 * The builder returns one flat list of texts (`missingImports`), with notes about packages and CSS among them.
 */
import type { SourceFile } from "./server-code";
import { unavailablePackages } from "./server-code";
import type { PublicEnv } from "./public-env";

/** Only worth a line in the terminal: the published app works the same */
const NOTE = /not in the publisher's package list|no version in package\.json|in package\.json was not found|lacks exports .+ uses, using|^Native Tailwind:/;
/** `app/page.tsx: @/components/x`: an import that points nowhere */
const MISSING_FILE = /^(\S.*\.(?:[jt]sx?|mjs)): ((?:[@~]\/|\.)\S*)$/;
const LENIENT = /\(resolved leniently\)$|run as backend calls on the client/;

export function publishWarnings(input: {
  /** `missingImports` of the build */
  build: string[];
  files?: SourceFile[];
  env?: PublicEnv | null;
  /** Images on the site that this computer does not have */
  keptPublic?: string[];
  /** Asked to be taken off the site, but still in `public/` here */
  stillHere?: string[];
  /** Asked to be taken off the site, which does not have them */
  notOnSite?: string[];
  /** Images this computer has and the cloud copy does not */
  unsaved?: string[];
}): { items: string[]; notes: string[] } {
  const files = input.files ?? [];
  const skipped = (input.env?.skipped ?? []).filter(({ name }) => files.some((f) => f.content?.includes(`process.env.${name}`)));
  const build = input.build.filter((text) => !skipped.some(({ name }) => text.includes(name)));
  const inPublic = (paths: string[]) => paths.map((p) => `public${p}`).join(", ");
  const notes = build.filter((text) => NOTE.test(text));
  if (input.notOnSite?.length) notes.push(`${inPublic(input.notOnSite)}: not on the site, nothing to remove`);
  const rest = build.filter((text) => !NOTE.test(text)).map((text) => {
    const [, importer, spec] = MISSING_FILE.exec(text) ?? [];
    return spec ? `${importer}: cannot find "${spec}"; the page that uses it shows an error` : text;
  });
  const list = (paths: string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? `, and ${paths.length - 5} more` : ""}`;
  const items = [
    // COM Studio reads the paths from this line to offer taking them off the site: name them all, joined by ", ", and first because long lists are cut
    ...(input.keptPublic?.length ? [`${inPublic(input.keptPublic)}: kept on the site although this computer does not have it; get the latest version of the app, or take it off the site with \`com publish --remove-public <path inside public/>\``] : []),
    ...rest.filter((text) => !LENIENT.test(text)),
    ...unavailablePackages(files).map(({ name, files: users }) => `${list(users)}: the package "${name}" is not available on the server of a published app; use fetch or one of the packages listed in AGENTS.md`),
    ...skipped.map(({ name, reason }) =>
      reason === "local"
        ? `${name}: not published, its value points to this computer (localhost); set the address of the live service in .env.production`
        : `${name}: not published, its value refers to another variable that must stay secret; write the value itself`
    ),
    ...(input.unsaved?.length ? [`${list(input.unsaved)}: on the site, but not saved to the cloud because the app is over its size limit; use smaller images`] : []),
    ...(input.stillHere?.length ? [`${inPublic(input.stillHere)}: still on the site because this computer has it; delete it from public/, then publish again`] : []),
    ...rest.filter((text) => LENIENT.test(text)),
  ];
  return { items: [...new Set(items)], notes: [...new Set(notes)] };
}
