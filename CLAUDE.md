# Working on NS3H

## Version number

Bump the version with every set of changes that is committed and pushed — the user builds
installers from the branch and reads the number in Settings → About to know which build
they have.

- Change it in **both** `package.json` and `package-lock.json` (the top-level `version` and
  `packages[""].version`), and nowhere else: the app reads it from `package.json` at runtime.
- Patch bump (1.2.1 → 1.2.2) for fixes and small changes; minor bump (1.2.x → 1.3.0) for a
  batch of new features.
- Bump once per round of work, in the same commit or push as the changes — not once per commit.
- Tell the user the new number when reporting the work.
