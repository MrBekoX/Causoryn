import { describe, expect, it } from "vitest";

import { detectPackageManifests, isPackageManifestPath } from "../src/package-manifests.js";

function entry(relativePath: string, content = "") {
  return {
    relativePath,
    sizeBytes: content.length,
    contentHash: `hash:${relativePath}`,
    content,
  };
}

function nameOf(relativePath: string, content: string): string | undefined {
  return detectPackageManifests([entry(relativePath, content)])[0]?.name;
}

const POM_PARENT_FIRST = `<?xml version="1.0"?>
<project>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.2.0</version>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>demo-app</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.x</groupId>
      <artifactId>some-dependency</artifactId>
    </dependency>
  </dependencies>
</project>
`;

describe("maven pom.xml", () => {
  it("reads the project artifactId and skips the parent block that comes first", () => {
    const [manifest] = detectPackageManifests([entry("pom.xml", POM_PARENT_FIRST)]);
    expect(manifest?.ecosystem).toBe("maven");
    expect(manifest?.directory).toBe(".");
    expect(manifest?.name).toBe("demo-app");
  });

  it("reads the project artifactId when it comes before the parent block", () => {
    const content = "<project><artifactId>first</artifactId><parent><artifactId>p</artifactId></parent></project>";
    expect(nameOf("svc/pom.xml", content)).toBe("first");
  });

  it("ignores an artifactId that only appears inside dependencies", () => {
    const content =
      "<project><dependencies><dependency><artifactId>only-dep</artifactId></dependency></dependencies></project>";
    expect(nameOf("pom.xml", content)).toBeUndefined();
  });

  it("ignores artifactIds inside comments, plugins and dependencyManagement", () => {
    const content = `<project>
      <!-- <artifactId>commented</artifactId> -->
      <build><plugins><plugin><artifactId>maven-plugin-x</artifactId></plugin></plugins></build>
      <dependencyManagement><dependencies><dependency><artifactId>managed</artifactId></dependency></dependencies></dependencyManagement>
      <artifactId>real</artifactId>
    </project>`;
    expect(nameOf("pom.xml", content)).toBe("real");
  });

  it("rejects control characters and names over 214 characters", () => {
    expect(nameOf("pom.xml", "<project><artifactId>a\u0007b</artifactId></project>")).toBeUndefined();
    expect(nameOf("pom.xml", "<project><artifactId>a‮b</artifactId></project>")).toBeUndefined();
    expect(nameOf("pom.xml", `<project><artifactId>${"x".repeat(215)}</artifactId></project>`)).toBeUndefined();
    expect(nameOf("pom.xml", `<project><artifactId>${"x".repeat(214)}</artifactId></project>`)).toBe("x".repeat(214));
  });

  it("does not scan content over 256 KiB", () => {
    const padding = " ".repeat(256 * 1024 + 1);
    expect(nameOf("pom.xml", `${padding}<project><artifactId>late</artifactId></project>`)).toBeUndefined();
  });
});

describe("gradle", () => {
  it("reads rootProject.name from the Groovy DSL with single and double quotes", () => {
    expect(nameOf("settings.gradle", "rootProject.name = 'groovy-app'\n")).toBe("groovy-app");
    expect(nameOf("settings.gradle", 'rootProject.name="groovy-two"\n')).toBe("groovy-two");
  });

  it("reads rootProject.name from the Kotlin DSL", () => {
    const [manifest] = detectPackageManifests([entry("settings.gradle.kts", 'rootProject.name = "kotlin-app"\n')]);
    expect(manifest?.ecosystem).toBe("gradle");
    expect(manifest?.name).toBe("kotlin-app");
  });

  it("recognises build files as gradle manifests without inventing a name", () => {
    const manifests = detectPackageManifests([entry("build.gradle", "plugins { id 'java' }"), entry("a/build.gradle.kts")]);
    expect(manifests.map((m) => [m.relativePath, m.ecosystem, m.name])).toEqual([
      ["a/build.gradle.kts", "gradle", undefined],
      ["build.gradle", "gradle", undefined],
    ]);
  });

  it("ignores commented-out assignments and non-literal values", () => {
    expect(nameOf("settings.gradle", "// rootProject.name = 'old'\n")).toBeUndefined();
    expect(nameOf("settings.gradle", "rootProject.name = someVariable\n")).toBeUndefined();
  });

  it("rejects control characters and names over 214 characters", () => {
    expect(nameOf("settings.gradle", "rootProject.name = 'a\u0001b'")).toBeUndefined();
    expect(nameOf("settings.gradle", `rootProject.name = '${"y".repeat(215)}'`)).toBeUndefined();
  });

  it("does not scan content over 256 KiB", () => {
    const padding = "\n".repeat(256 * 1024 + 1);
    expect(nameOf("settings.gradle", `${padding}rootProject.name = 'late'`)).toBeUndefined();
  });
});

describe("composer.json", () => {
  it("reads the package name", () => {
    const [manifest] = detectPackageManifests([entry("composer.json", '{"name":"acme/shop","require":{}}')]);
    expect(manifest?.ecosystem).toBe("composer");
    expect(manifest?.name).toBe("acme/shop");
  });

  it("rejects control characters, over-long names, non-strings and broken JSON", () => {
    expect(nameOf("composer.json", JSON.stringify({ name: "a\u0000b" }))).toBeUndefined();
    expect(nameOf("composer.json", JSON.stringify({ name: "z".repeat(215) }))).toBeUndefined();
    expect(nameOf("composer.json", '{"name": 7}')).toBeUndefined();
    expect(nameOf("composer.json", "{not json")).toBeUndefined();
  });

  it("does not scan content over 256 KiB", () => {
    const content = JSON.stringify({ name: "acme/big", pad: "p".repeat(256 * 1024) });
    expect(nameOf("composer.json", content)).toBeUndefined();
  });
});

describe("ignored locations and path detection", () => {
  it("ignores manifests below node_modules, and below vendor for composer only", () => {
    const manifests = detectPackageManifests([
      entry("node_modules/x/pom.xml", POM_PARENT_FIRST),
      entry("a/node_modules/y/settings.gradle", "rootProject.name = 'n'"),
      entry("node_modules/z/composer.json", '{"name":"a/b"}'),
      entry("vendor/acme/lib/composer.json", '{"name":"acme/lib"}'),
      entry("app/vendor/acme/lib/composer.json", '{"name":"acme/lib"}'),
      entry("vendor/pom.xml", POM_PARENT_FIRST),
      entry("vendor/package.json", '{"name":"kept-npm"}'),
    ]);
    expect(manifests.map((m) => [m.relativePath, m.ecosystem])).toEqual([
      ["vendor/package.json", "npm"],
      ["vendor/pom.xml", "maven"],
    ]);
  });

  it("isPackageManifestPath is true for the new names and respects the ignored locations", () => {
    for (const path of [
      "pom.xml",
      "svc/pom.xml",
      "settings.gradle",
      "settings.gradle.kts",
      "build.gradle",
      "build.gradle.kts",
      "composer.json",
      "a\\b\\composer.json",
    ]) {
      expect(isPackageManifestPath(path), path).toBe(true);
    }
    for (const path of [
      "vendor/acme/composer.json",
      "node_modules/x/pom.xml",
      "pom.xml.bak",
      "mypom.xml",
      "composer.lock",
      "Pom.xml",
    ]) {
      expect(isPackageManifestPath(path), path).toBe(false);
    }
    expect(isPackageManifestPath("vendor/pom.xml")).toBe(true);
  });
});
