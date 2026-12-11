/**
 * Whether `brane <argv>` should skip citty's `runMain`, which shows usage
 * whenever `--help` or `-h` appears anywhere in argv. Two cases:
 *
 * - After `--` the words belong to the command being passed through
 *   (`brane watch -- grep -h …`, `brane spawn -- --help`); only the words
 *   before it are brane's.
 * - `brane watch` parses its own argv and prints its own usage, which says
 *   what citty's generated one cannot (that it is not UNIX `watch`).
 *
 * Kept out of `cli.ts`, which runs on import, so the suite can pin it.
 */
export function bypassesCittyHelp(argv: readonly string[]): boolean {
  if (argv[0] === "watch") return true;
  const passthrough = argv.indexOf("--");
  if (passthrough === -1) return false;
  const own = argv.slice(0, passthrough);
  return !own.includes("--help") && !own.includes("-h");
}
