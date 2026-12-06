# @causoryn/workspace

Workspace gateway and single-source OS/I/O boundary enforcing trusted-root authorization, symlink-safe bounded file reads, ignore matching, executable resolution, read-only Git access, and Windows ACL checks.

## Agent Map

- **Onion Ring:** `Ring 2` — Infrastructure & OS Boundary
- **Public Entrypoints:** `src/index.ts` (`@causoryn/workspace`), `src/exec/index.ts` (`@causoryn/workspace/exec`), `src/security/index.ts` (`@causoryn/workspace/security`), `src/git/index.ts` (`@causoryn/workspace/git`), `src/io/index.ts` (`@causoryn/workspace/io`)
- **Allowed Dependencies:** `@causoryn/domain/ports`, `zod`, and Node.js OS/fs/process built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run packages/workspace/test`

### Key Modules

- `src/workspace-access-policy*.ts`, `src/path-safety.ts`, `src/ignore-matcher.ts`, `src/bounded-file-read.ts`, `src/on-disk-spelling.ts` — Default-deny root authorization, UNC/device pre-checks, polynomial ignore matching, and descriptor-bound text reads.
- `src/output-policy.ts`, `src/policy-config.ts`, `src/policy-error.ts` — Independent `OutputAccessPolicy` atomic export publishing and policy schemas.
- `src/exec/` — Hardened absolute executable resolution and untrusted-root `PATH` filtering (`@causoryn/workspace/exec`).
- `src/security/` — Windows data-directory DACL/SDDL evaluation and tiered fallback inspection (`@causoryn/workspace/security`).
- `src/git/` — Hardened read-only Git execution (`cat-file`, `ls-tree`, constrained `rev-parse`, and `log` in one validated form: `git-log-validation.ts`) and `GitReader` port adapter (`@causoryn/workspace/git`).
- `src/io/` — `SourceRevisionReader`, `WikiArtifactWriter`, and bounded optional file-read adapters (`@causoryn/workspace/io`).
