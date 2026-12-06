import { Buffer } from "node:buffer";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import path from "node:path";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import type { WorkspaceAccessPolicy } from "@causoryn/workspace";

/**
 * Content fingerprint of one workspace file for the WorkspaceWatcher (see
 * watcher.ts): the bounded, TOCTOU-safe read and hash that decides whether a
 * file event is a real change.
 */

const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Tek dosyanın güncel içerik karması. TŞ §19 TOCTOU sözleşmesi bu açma
 * noktasında da uygulanır (workspace-access-policy.ts:27-32; envanterdeki
 * karşılığı inventory.ts:75-121): (1) leksik sınır + null byte koruması,
 * (2) `O_RDONLY | O_NOFOLLOW` ile tek fd açılıp `fstatSync` + sınırlı
 * `readSync` (≤ `maxFileBytes + 1`) okuması (TOCTOU yarış penceresi yok),
 * (3) okuma sonrası `policy.checkFile` ile YENİDEN denetim (realpath kapsamı
 * + ignore + boyut). checkPath ile hash arasında symlink takasıyla kök
 * dışına çıkan dosya hash'LENMEZ.
 *
 * Dönüş: string = içerik karması; null = yok/dizin/kural-dışı (silinme-
 * benzeri semantik: indekslenmişse değişim sayılır, hiç indekslenmemişse
 * geçici dosya sayılır); undefined = okunamaz/boyut aşımı (konservatif
 * değişim).
 *
 * `meter` (optional) accumulates the bytes actually read, so a caller that
 * fingerprints many paths in one go can bound the work (WorkspaceWatcher's
 * `maxHashBytesPerFlush`).
 */
export function hashWorkspaceFile(
  policy: WorkspaceAccessPolicy,
  canonicalRoot: string,
  relativePosix: string,
  maxFileBytes: number,
  meter?: { bytesRead: number },
): string | undefined | null {
  // Leksik + null byte koruması (savunma derinliği): olay anındaki
  // checkPath `..`/mutlak yolu zaten reddeder; hash kendi girdisinde de
  // zorunlu kılar (açma, policy kararından farklı zamanda olur).
  if (
    relativePosix.length === 0 ||
    relativePosix.includes("\0") ||
    relativePosix.split("/").some((segment) => segment === "..")
  ) {
    return null;
  }
  const absolute = path.resolve(canonicalRoot, relativePosix);
  if (absolute !== canonicalRoot && !absolute.startsWith(canonicalRoot + path.sep)) {
    return null;
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(absolute, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
    if (
      code === "ENOENT" ||
      code === "ENOTDIR" ||
      code === "EISDIR" ||
      code === "ELOOP"
    ) {
      return null; // yok/dizin/symlink → yok sayılır (silinme fingerprints tarafında)
    }
    return undefined; // açılamadı: konservatif değişim
  }
  let content: string;
  let sizeBytes: number;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) return null; // dosya değil (dizin/FIFO vb.) → yok sayılır
    if (fdStat.size > maxFileBytes) return undefined; // okunmaz: konservatif değişim
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const hardCap = maxFileBytes + 1;
    while (totalRead < hardCap) {
      const toRead = Math.min(READ_CHUNK_BYTES, hardCap - totalRead);
      const chunk = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, chunk, 0, toRead, null);
      if (bytesRead <= 0) break;
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
    if (meter !== undefined) meter.bytesRead += totalRead;
    if (totalRead > maxFileBytes) {
      return undefined; // okuma sırasında boyut sınırı aşıldı: konservatif değişim
    }
    content = Buffer.concat(chunks, totalRead).toString("utf8");
    sizeBytes = Buffer.byteLength(content, "utf8");
    if (sizeBytes > maxFileBytes) {
      return undefined;
    }
  } catch {
    return undefined; // okunamadı: konservatif değişim
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Kapatma hatası yutulur.
    }
  }
  // TŞ §19 "file handle sonrası path tekrar kontrolü": okunan gerçek
  // boyutla politika kararı YENİDEN alınır; deny → workspace dışı içerik.
  // Event names come from the OS (fs.watch), and the hash only decides whether
  // a refresh runs (its inventory walks the listings): no spelling re-check.
  const postDecision = policy.checkFile(canonicalRoot, relativePosix, sizeBytes, {
    namesFromDirectoryListing: true,
  });
  if (!postDecision.allowed) {
    return null;
  }
  return sha256Hex(utf8Encode(content));
}
