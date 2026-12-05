import { isUncOrDevicePath } from "@causoryn/workspace";

/**
 * The one lexical UNC/device guard of `causoryn check`. It runs before any file system call:
 * resolving a UNC or Win32 device path would start a network handshake (and could leak
 * credentials), so such a path is refused on its text alone, as typed, trimmed and resolved.
 */
export function rejectsUncOrDevice(raw: string, absolute: string): boolean {
  return isUncOrDevicePath(raw) || isUncOrDevicePath(raw.trim()) || isUncOrDevicePath(absolute);
}
