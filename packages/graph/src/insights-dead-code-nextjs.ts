import { posixBase } from "./insights-graph-shared.js";

/**
 * Next.js App Router and `next.config.*` convention rules for dead-code exclusion (R-15).
 * Pure string matching (O(path.length), zero regex backtracking) covering monorepo subpackages.
 */

type NextjsConventionalFileKind =
  | "app-ui"
  | "route"
  | "app-metadata"
  | "middleware"
  | "instrumentation"
  | "next-config";

const JS_TS_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
]);

const NEXTJS_APP_UI_STEMS: ReadonlySet<string> = new Set([
  "page",
  "layout",
  "loading",
  "not-found",
  "error",
  "global-error",
  "template",
  "default",
]);

const NEXTJS_APP_METADATA_STEMS: ReadonlySet<string> = new Set([
  "robots",
  "sitemap",
  "manifest",
  "opengraph-image",
  "twitter-image",
  "icon",
  "apple-icon",
]);

const NEXTJS_APP_UI_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "default",
  "page",
  "layout",
  "loading",
  "notFound",
  "error",
  "globalError",
  "template",
  "generateMetadata",
  "generateStaticParams",
  "generateViewport",
  "generateImageMetadata",
  "metadata",
  "viewport",
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
  "maxDuration",
]);

const NEXTJS_ROUTE_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "generateStaticParams",
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
  "maxDuration",
  "config",
]);

const NEXTJS_APP_METADATA_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "default",
  "robots",
  "sitemap",
  "generateSitemaps",
  "manifest",
  "generateImageMetadata",
  "size",
  "contentType",
  "alt",
  "runtime",
]);

const NEXTJS_MIDDLEWARE_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "middleware",
  "default",
  "config",
]);

const NEXTJS_INSTRUMENTATION_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "register",
  "onRequestError",
  "default",
]);

const NEXTJS_CONFIG_EXPORT_NAMES: ReadonlySet<string> = new Set([
  "default",
  "config",
  "nextConfig",
  "rewrites",
  "headers",
  "redirects",
  "webpack",
  "generateBuildId",
  "exportPathMap",
]);

/** Classifies a Next.js App Router / config conventional file in any monorepo subpackage (O(n), ReDoS-free). */
export function classifyNextjsConventionalFile(relativePath: string): NextjsConventionalFileKind | undefined {
  const base = posixBase(relativePath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const ext = base.slice(dot).toLowerCase();
  if (!JS_TS_EXTENSIONS.has(ext)) return undefined;
  const stem = base.slice(0, dot).toLowerCase();
  if (stem === "next.config") return "next-config";
  if (stem === "middleware") return "middleware";
  if (stem === "instrumentation") return "instrumentation";
  const lowerPath = relativePath.toLowerCase();
  const underAppDir = lowerPath.startsWith("app/") || lowerPath.includes("/app/");
  if (!underAppDir) return undefined;
  if (stem === "route") return "route";
  if (NEXTJS_APP_UI_STEMS.has(stem)) return "app-ui";
  if (NEXTJS_APP_METADATA_STEMS.has(stem)) return "app-metadata";
  return undefined;
}

/** True when a TS/JS symbol is a Next.js App Router or next.config framework-invoked export. */
export function isNextjsFrameworkExport(
  relativePath: string | undefined,
  language: string | undefined,
  nodeKind: string,
  simple: string,
): boolean {
  if (relativePath === undefined || (language !== "typescript" && language !== "javascript")) return false;
  const kind = classifyNextjsConventionalFile(relativePath);
  if (kind === undefined) return false;
  const isComponentKind = nodeKind === "Function" || nodeKind === "Class";
  switch (kind) {
    case "app-ui":
      return NEXTJS_APP_UI_EXPORT_NAMES.has(simple) || (isComponentKind && /^\p{Lu}/u.test(simple));
    case "route":
      return NEXTJS_ROUTE_EXPORT_NAMES.has(simple);
    case "app-metadata":
      return NEXTJS_APP_METADATA_EXPORT_NAMES.has(simple) || (isComponentKind && /^\p{Lu}/u.test(simple));
    case "middleware":
      return NEXTJS_MIDDLEWARE_EXPORT_NAMES.has(simple);
    case "instrumentation":
      return NEXTJS_INSTRUMENTATION_EXPORT_NAMES.has(simple);
    case "next-config":
      return (
        NEXTJS_CONFIG_EXPORT_NAMES.has(simple) ||
        ((nodeKind === "Function" || nodeKind === "Method") && /config$/i.test(simple))
      );
  }
}
