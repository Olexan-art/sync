// Paths between the format and a real file system (PLAN.md 8.7, 10): what may be created here, what collides on a
// case-insensitive disk, and the folders sync keeps for itself.

/** Where sync keeps its own state, inside the synced folder; never synced. */
export const STATE_DIR = ".hromada";
/** Where replaced and deleted files go; never synced. */
export const TRASH_DIR = ".hromada-trash";
/** A file being received is written next to its target under this suffix, then renamed. */
export const PART_SUFFIX = ".hromada.part";

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Windows forbids control characters in file names
const WIN_BAD_CHARS = /[<>:"\\|?*\x00-\x1f]/;

/** Paths sync keeps for itself: never scanned, never written from a record, whatever any ignore rule says. A record
 * naming one (a hostile writer aiming at .hromada/key) is refused on every replica. */
export function reserved(path: string): boolean {
  // case-insensitive: on NTFS and APFS ".HROMADA/key" opens .hromada/key
  const segs = path.toLowerCase().split("/");
  return segs[0] === STATE_DIR || segs[0] === TRASH_DIR || segs.some((s) => s.endsWith(PART_SUFFIX));
}

/** Why `path` (format-valid) cannot be created on this platform, or undefined when it can. */
export function cannotCreate(path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  for (const seg of path.split("/")) {
    if (platform === "win32") {
      if (WIN_BAD_CHARS.test(seg)) return "a character Windows does not allow";
      if (WIN_RESERVED.test(seg)) return "a name Windows reserves";
      if (/[ .]$/.test(seg)) return "a name ending in a dot or a space";
    }
    if (Buffer.byteLength(seg, "utf8") > 255) return "a name over 255 bytes";
  }
  return undefined;
}

/** The key under which two names collide on a case-insensitive file system. */
export const caseKey = (path: string): string => path.normalize("NFC").toLowerCase();

/** The parent folders of a path, nearest last ("a/b/c" -> ["a", "a/b"]). */
export function parents(path: string): string[] {
  const segs = path.split("/");
  return segs.slice(0, -1).map((_, i) => segs.slice(0, i + 1).join("/"));
}
