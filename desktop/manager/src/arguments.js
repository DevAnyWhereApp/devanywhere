// arguments.js — the manager's argv grammar, in one place.
//
// The grammar is small: `<command> [--component <name>] [--force]`. It is here, and
// exported, because the first version of it was a one-liner — "the first token that
// is not a flag is the command" — and `--component workbench check` then read
// `workbench` as the command and reported "unknown command: workbench". Measured on
// a developer machine, 2026-09-17; that is exactly the kind of defect a runtime
// path exercises once and a test pins forever.
//
// Unrecognised `--flags` are accepted and ignored: the Rust shell passes `--json`
// by long-standing convention (the fact is emitted as JSON either way), and a
// manager that refused an unknown flag would break a caller that is otherwise fine.

/**
 * Parses the manager's arguments.
 *
 * `component` distinguishes "no selection was asked for" (`null`) from "the flag
 * was given an empty value" (`''`), because the second is a malformed request that
 * must fail rather than quietly act on the default component.
 */
export function parseManagerArguments(argv) {
  let command = null;
  let component = null;
  let componentRequested = false;
  let force = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--component') {
      componentRequested = true;
      component = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (token.startsWith('--component=')) {
      componentRequested = true;
      component = token.slice('--component='.length);
      continue;
    }
    if (token === '--force') {
      force = true;
      continue;
    }
    if (token.startsWith('--')) continue;
    if (command === null) command = token;
  }

  return { command: command ?? 'start', component, componentRequested, force };
}
