/**
 * The files of a namespace and of the namespaces below it, found by the folded name (PHP: names ignore ASCII case, and `use Lib;` followed by `Lib\Sub\K` names a class of a
 * namespace below `Lib`; PHP manual, Namespaces: Aliasing and importing, Name resolution rules). The table holds one entry per file, sorted by the folded namespace of the file, built on
 * the first question; a question is two binary searches and the answer, so it costs the answer plus a logarithm of the files, and it stops after `limit` files.
 */
import type { OutlineFile } from "../types.js";

interface Entry {
  readonly key: string;
  readonly file: OutlineFile;
}

/** The files of a namespace tree, and whether more files than the limit lie in it. */
export interface NamespaceFiles {
  readonly files: readonly OutlineFile[];
  readonly truncated: boolean;
}

/** The first position of a sorted list at which `before(entry)` is false. */
function lowerBound(entries: readonly Entry[], before: (entry: Entry) => boolean): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (before(entries[middle] as Entry)) low = middle + 1;
    else high = middle;
  }
  return low;
}

export class NamespaceTree {
  private entries: readonly Entry[] | undefined;

  constructor(
    private readonly files: () => readonly OutlineFile[],
    private readonly fold: (name: string) => string,
    private readonly separator: string,
  ) {}

  /** The files whose namespace is `namespace` or lies below it, in the order of their folded namespace, at most `limit` of them. */
  under(namespace: string, limit: number): NamespaceFiles {
    this.entries ??= this.files()
      .map((file) => ({ key: this.fold(file.namespace), file }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : left.file.path < right.file.path ? -1 : left.file.path > right.file.path ? 1 : 0));
    const entries = this.entries;
    const exact = this.fold(namespace);
    const below = `${exact}${this.separator}`;
    const found: OutlineFile[] = [];
    let truncated = false;
    const take = (from: number, matches: (key: string) => boolean): void => {
      for (let at = from; at < entries.length && matches((entries[at] as Entry).key); at += 1) {
        if (found.length >= limit) {
          truncated = true;
          return;
        }
        found.push((entries[at] as Entry).file);
      }
    };
    take(lowerBound(entries, (entry) => entry.key < exact), (key) => key === exact);
    take(lowerBound(entries, (entry) => entry.key < below), (key) => key.startsWith(below));
    return { files: found, truncated };
  }
}
