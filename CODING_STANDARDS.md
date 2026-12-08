# Coding standards (review)

Rules a reviewer checks on a diff. Mechanical rules live in Biome, `tsc` and the tests instead.

## Trust boundary

- **Paths come from main, never from the page.** A route that touches the filesystem outside the
  open vault takes its path from main: a native dialog (`services.pickFolder`, save dialogs) or a
  ticket main granted (`DropGrants`). A route body that carries an absolute path the page chose is a
  finding, even when the page "got it from a drop".
- **OS-granted paths are read through `ReaderGrants`.** Every read of a path the OS granted (the
  reader file, reader assets, the reader import) goes through `ReaderGrants` / `useRegular`: open
  with `O_NOFOLLOW | O_NONBLOCK`, regular file only, then an after-read `realpath` and dev+ino
  check. A bare `readFile`, `realpath` or `copyFile` on a granted path is a finding.
- **Vault access goes through `src/vault`.** Controllers and the CLI read and write notes through
  `Vault` methods (atomic, traversal-checked, `#track`ed); a direct `fs` write into the vault is a
  finding.
- **Saves are conditional.** Writes that replace a note the user or an agent may have edited pass the
  hash they are based on (`baseHash`), and a `{ status: 'conflict' }` result from `Vault.writeNote` becomes a
  conflict (409 / `CONFLICT`), not an overwrite. An adapter that reads, edits and saves a note uses
  `Vault.editNote(id, baseHash, edit)`; adapters never compare hashes themselves.
- **`css()` values are validated where they enter.** A value that reaches a `css()` mixin is written
  unescaped into a page-wide rule, so it is checked at its entry point (vault config read, legacy
  import, API, `settings.json` load) against the strictest shape the feature needs: a hex colour of
  3, 4, 6 or 8 digits; a font name free of `;`, `{`, `}`, `<`, `>`, `/*` and backslash.

## UI (Remix 3)

- **Controlled inputs update.** An input with `value={x}` sets `x` and calls `handle.update()` in its
  input handler. Code that writes into a field from an async task while the user may be typing is a
  finding (offer the value as a button). See `docs/modernisation/REMIX-NOTES.md`.

## Tests

- **Typing is typed.** An e2e test of a text field uses `page.keyboard.type`, not `fill()`.
- **Fixtures stay put.** The shared `test.use({ files })` fixture of a spec is not changed for a new
  test; the new test seeds its own files (`writeFiles` then wait for the note, or its own
  `test.describe` with `test.use`).
- **Smoke on copies.** Scripts and tests open temp vaults or copies (`pnpm smoke --vault-copy`), with
  a temp `--user-data-dir`; a path to a real vault (`~/…`) in a test or script is a finding.
- **E2e tests find elements by role, accessible name or a `data-*` hook.**
- **E2e helpers come from `tests/e2e/fixtures.ts`.** A spec reuses `readSettings`, `openLooseFile`,
  `cspViolations`, `failableSaves` and the other helpers there, and a new shared helper goes there too.
- **App-test helpers come from `tests/app/helpers.ts`.** As e2e helpers go in `tests/e2e/fixtures.ts`, a
  helper that two app tests (`tests/app/*.test.ts`) need goes in `tests/app/helpers.ts` (`TestApp`,
  `folderWith`, `heldClient`, `exists`, …) instead of a copy in each test file. To hold only the first
  request a match names, pass `once` to `HeldClient.hold`, not a `let first` closure.
- **An `expect.poll` function never throws.** Playwright's `expect.poll` does not retry when its
  function throws, so a throw fails the test at once (and often only under full-suite load). The
  function returns a value for "not yet" instead: for example `undefined` for a file that does not
  exist yet, not a bare `readFile` that rejects with `ENOENT`.
- **E2e specs are split by concern.** A new test joins the spec for its concern or starts a new one;
  `pnpm run check` fails when `app.spec.ts` grows (`scripts/check-app-spec.ts`).

## Docs

- **Docs move in the same diff.** A diff that changes `package.json` engines or a framework version,
  the router middleware chain, or a CSP policy also updates `readme.md` / `contributing.md` and the
  matching lines of `docs/modernisation/PLAN.md` and `docs/modernisation/REMIX-NOTES.md`.

## Review

- **Match markdown-it by its output.** When the live preview must match markdown-it, decide with
  markdown-it's rendered output, not a hand copy of its rules. A copied list (tags, block starters,
  and so on) needs a test that compares it with markdown-it.
