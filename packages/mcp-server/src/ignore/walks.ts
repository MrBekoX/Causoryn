import path from "node:path";

import {
  compileIgnorePattern,
  DEFAULT_IGNORE_PATTERNS,
  SMART_BIN_IGNORE_PATTERNS,
  type CompiledIgnorePattern,
} from "@causoryn/workspace";

import {
  MAX_CSPROJ_BIN_PATTERNS,
  MAX_CSPROJ_SCAN_DEPTH,
  MAX_CSPROJ_SCAN_DIRS,
  MAX_DISCOVERED_IGNORE_PATTERNS,
  MAX_IGNORE_FILE_BYTES,
  MAX_NESTED_GITIGNORE_DEPTH,
  MAX_NESTED_GITIGNORE_FILES,
  MAX_NESTED_WALK_DIRS,
  type DiscoveryBudget,
} from "./budget.js";
import { parseSafeIgnoreFileContent } from "./pattern-parser.js";
import {
  appendCappedUnique,
  compareLex,
  isGitignoreFileName,
  isRegularNonSymlinkDirectory,
  isRegularNonSymlinkFile,
  isSafeIgnoreDirSegment,
  isSafeRelativeDirPosix,
  isVerifiedChildDirectory,
  readSafeRegularFileText,
  readSortedDirents,
  type WalkQueueItem,
} from "./safe-fs.js";

const DOTNET_PROJECT_FILE_RE = /\.(?:csproj|fsproj|vbproj)$/i;

/**
 * .NET project directories of the bounded scan. It stops early when a total
 * budget runs out; the caller then does not apply the incomplete result.
 */
export function scanDotnetProjectDirs(
  canonicalRoot: string,
  prunePatterns: readonly CompiledIgnorePattern[],
  budget: DiscoveryBudget,
): string[] {
  const foundDirs = new Set<string>();
  const queue: WalkQueueItem[] = [{ absDir: canonicalRoot, relPosix: "", depth: 0 }];
  let head = 0;
  let visitedDirs = 0;

  while (head < queue.length && !budget.walkStopped) {
    const current = queue[head] as WalkQueueItem;
    head += 1;
    visitedDirs += 1;
    if (visitedDirs > MAX_CSPROJ_SCAN_DIRS) {
      break;
    }
    if (current.depth > 0 && !isVerifiedChildDirectory(current.absDir, canonicalRoot)) {
      continue;
    }

    const dirents = readSortedDirents(current.absDir, budget);
    if (dirents === undefined) break;
    let hasProjectFile = false;

    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isFile() && !hasProjectFile && DOTNET_PROJECT_FILE_RE.test(dirent.name)) {
        const candidateFile = path.join(current.absDir, dirent.name);
        if (isRegularNonSymlinkFile(candidateFile)) {
          hasProjectFile = true;
          foundDirs.add(current.relPosix);
        }
        continue;
      }
      if (
        current.depth < MAX_CSPROJ_SCAN_DEPTH &&
        dirent.isDirectory() &&
        queue.length < MAX_CSPROJ_SCAN_DIRS
      ) {
        if (!isSafeIgnoreDirSegment(dirent.name)) {
          continue;
        }
        const childAbs = path.join(current.absDir, dirent.name);
        if (!isRegularNonSymlinkDirectory(childAbs)) {
          continue;
        }
        const childRelPosix =
          current.relPosix === "" ? dirent.name : `${current.relPosix}/${dirent.name}`;
        const pruned = budget.pruned(childRelPosix, prunePatterns);
        if (pruned === undefined) {
          break;
        }
        if (pruned) {
          continue;
        }
        queue.push({
          absDir: childAbs,
          relPosix: childRelPosix,
          depth: current.depth + 1,
        });
      }
    }
  }

  return [...foundDirs].sort(compareLex);
}

export function buildRefinedDefaultIgnore(dotnetProjectDirs: readonly string[]): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (pattern: string): boolean => {
    if (!seen.has(pattern)) {
      seen.add(pattern);
      result.push(pattern);
      return true;
    }
    return false;
  };

  for (const pattern of DEFAULT_IGNORE_PATTERNS) {
    if (pattern === "**/bin/**") {
      for (const smartSubdir of SMART_BIN_IGNORE_PATTERNS) {
        pushUnique(smartSubdir);
      }
      let csprojBinCount = 0;
      for (const dirPosix of dotnetProjectDirs) {
        if (csprojBinCount >= MAX_CSPROJ_BIN_PATTERNS) {
          break;
        }
        if (!isSafeRelativeDirPosix(dirPosix)) {
          continue;
        }
        const rule = dirPosix === "" ? "bin/**" : `${dirPosix}/bin/**`;
        if (pushUnique(rule)) {
          csprojBinCount += 1;
        }
      }
      continue;
    }
    pushUnique(pattern);
  }

  return result;
}

export function collectNestedGitignorePatterns(
  canonicalRoot: string,
  extraIgnore: string[],
  seenExtra: Set<string>,
  initialPrunePatterns: readonly string[],
  budget: DiscoveryBudget,
): void {
  if (extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS) {
    return;
  }

  const prunePatterns: CompiledIgnorePattern[] = initialPrunePatterns.map(compileIgnorePattern);
  const pruneSeen = new Set<string>(initialPrunePatterns);
  const queue: WalkQueueItem[] = [{ absDir: canonicalRoot, relPosix: "", depth: 0 }];
  const maxQueueSize = MAX_NESTED_WALK_DIRS + 1;
  let head = 0;
  let visitedDirs = 0;
  let nestedFilesRead = 0;

  while (head < queue.length && !budget.walkStopped) {
    if (
      nestedFilesRead >= MAX_NESTED_GITIGNORE_FILES ||
      extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS
    ) {
      break;
    }

    const current = queue[head] as WalkQueueItem;
    head += 1;
    if (current.depth > 0) {
      visitedDirs += 1;
      if (visitedDirs > MAX_NESTED_WALK_DIRS) {
        break;
      }
      if (!isVerifiedChildDirectory(current.absDir, canonicalRoot)) {
        continue;
      }
    }

    const dirents = readSortedDirents(current.absDir, budget);
    if (dirents === undefined) {
      break;
    }

    if (current.depth > 0) {
      const gitignoreEntry = dirents.find(
        (d) => !d.isSymbolicLink() && d.isFile() && isGitignoreFileName(d.name),
      );
      if (gitignoreEntry !== undefined) {
        const content = readSafeRegularFileText(
          path.join(current.absDir, gitignoreEntry.name),
          canonicalRoot,
          MAX_IGNORE_FILE_BYTES,
        );
        if (content !== null) {
          nestedFilesRead += 1;
          const remaining = MAX_DISCOVERED_IGNORE_PATTERNS - extraIgnore.length;
          const scopedPatterns = parseSafeIgnoreFileContent(content, current.relPosix, remaining, budget);
          appendCappedUnique(
            extraIgnore,
            seenExtra,
            scopedPatterns,
            MAX_DISCOVERED_IGNORE_PATTERNS,
          );
          for (const p of scopedPatterns) {
            if (p.startsWith("!")) {
              pruneSeen.clear();
              prunePatterns.push(compileIgnorePattern(p));
            } else if (!pruneSeen.has(p)) {
              pruneSeen.add(p);
              prunePatterns.push(compileIgnorePattern(p));
            }
          }
          if (
            nestedFilesRead >= MAX_NESTED_GITIGNORE_FILES ||
            extraIgnore.length >= MAX_DISCOVERED_IGNORE_PATTERNS
          ) {
            break;
          }
        }
      }
    }

    if (current.depth < MAX_NESTED_GITIGNORE_DEPTH && queue.length < maxQueueSize) {
      for (const dirent of dirents) {
        if (queue.length >= maxQueueSize) {
          break;
        }
        if (dirent.isSymbolicLink() || !dirent.isDirectory()) {
          continue;
        }
        if (!isSafeIgnoreDirSegment(dirent.name)) {
          continue;
        }
        const childAbs = path.join(current.absDir, dirent.name);
        if (!isRegularNonSymlinkDirectory(childAbs)) {
          continue;
        }
        const childRelPosix =
          current.relPosix === "" ? dirent.name : `${current.relPosix}/${dirent.name}`;
        const pruned = budget.pruned(childRelPosix, prunePatterns);
        if (pruned === undefined) {
          return;
        }
        if (pruned) {
          continue;
        }
        queue.push({
          absDir: childAbs,
          relPosix: childRelPosix,
          depth: current.depth + 1,
        });
      }
    }
  }
}
