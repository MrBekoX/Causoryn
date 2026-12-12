import { describe, expect, it } from "vitest";

import { detectPackageManifests } from "../src/package-manifests.js";

function manifestEntry(relativePath: string, content: string) {
  return {
    relativePath,
    contentHash: `hash:${relativePath}`,
    content,
  };
}

describe("A-15(4): Gradle rootProject.name is parsed only from settings.gradle(.kts)", () => {
  it("ignores rootProject.name in build.gradle and build.gradle.kts while parsing settings.gradle(.kts)", () => {
    const manifests = detectPackageManifests([
      manifestEntry("build.gradle", "rootProject.name = 'wrong-groovy'\n"),
      manifestEntry("sub/build.gradle.kts", 'rootProject.name = "wrong-kotlin"\n'),
      manifestEntry("settings.gradle", "rootProject.name = 'right-groovy'\n"),
      manifestEntry("sub/settings.gradle.kts", 'rootProject.name = "right-kotlin"\n'),
    ]);

    const byPath = new Map(manifests.map((m) => [m.relativePath, m]));

    expect(byPath.get("build.gradle")?.ecosystem).toBe("gradle");
    expect(byPath.get("build.gradle")?.name).toBeUndefined();

    expect(byPath.get("sub/build.gradle.kts")?.ecosystem).toBe("gradle");
    expect(byPath.get("sub/build.gradle.kts")?.name).toBeUndefined();

    expect(byPath.get("settings.gradle")?.ecosystem).toBe("gradle");
    expect(byPath.get("settings.gradle")?.name).toBe("right-groovy");

    expect(byPath.get("sub/settings.gradle.kts")?.ecosystem).toBe("gradle");
    expect(byPath.get("sub/settings.gradle.kts")?.name).toBe("right-kotlin");
  });
});
