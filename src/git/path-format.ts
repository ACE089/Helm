export interface FormattedJavaPath {
  fileName: string;
  /** Maven/Gradle sub-module prefix when present (e.g. "order-service"). */
  moduleName: string | null;
  /** Short source-set tag for Java/Kotlin/resource roots: "main", "test", "res", "test-res". */
  sourceTag: "main" | "test" | "res" | "test-res" | null;
  /** Compact package/directory breadcrumb suitable for narrow sidebars. */
  compactDir: string;
  /** Original directory path relative to the repo root. */
  fullDir: string;
}

const JAVA_SOURCE_ROOTS: readonly {
  marker: string;
  tag: FormattedJavaPath["sourceTag"];
  isPackageRoot: boolean;
}[] = [
  { marker: "src/main/java/", tag: "main", isPackageRoot: true },
  { marker: "src/test/java/", tag: "test", isPackageRoot: true },
  { marker: "src/main/kotlin/", tag: "main", isPackageRoot: true },
  { marker: "src/test/kotlin/", tag: "test", isPackageRoot: true },
  { marker: "src/main/resources/", tag: "res", isPackageRoot: false },
  { marker: "src/test/resources/", tag: "test-res", isPackageRoot: false },
];

/**
 * Formats long Java / Maven / Gradle paths for compact sidebars while preserving full clarity.
 * Example:
 *   "order-core/src/main/java/com/ninezero/cloud/order/service/impl/OrderServiceImpl.java"
 *   -> fileName: "OrderServiceImpl.java", moduleName: "order-core", sourceTag: "main",
 *      compactDir: "c.n.c.order.service.impl"
 */
export function formatDisplayPath(relPath: string, compactJava = true): FormattedJavaPath {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const lastSlash = normalized.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const fullDir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";

  if (!compactJava || !fullDir) {
    return {
      fileName,
      moduleName: null,
      sourceTag: null,
      compactDir: fullDir,
      fullDir,
    };
  }

  for (const root of JAVA_SOURCE_ROOTS) {
    const idx = normalized.indexOf(root.marker);
    if (idx === -1) continue;
    // Must match at start or immediately after a slash.
    if (idx > 0 && normalized[idx - 1] !== "/") continue;

    const modulePrefix = idx > 0 ? normalized.slice(0, idx - 1) : null;
    const afterRoot = normalized.slice(idx + root.marker.length);
    const afterSlash = afterRoot.lastIndexOf("/");
    const subDir = afterSlash >= 0 ? afterRoot.slice(0, afterSlash) : "";

    if (!root.isPackageRoot) {
      return {
        fileName,
        moduleName: modulePrefix,
        sourceTag: root.tag,
        compactDir: subDir || root.marker.replace(/\/$/, ""),
        fullDir,
      };
    }

    const segments = subDir ? subDir.split("/").filter(Boolean) : [];
    // IntelliJ-style package abbreviation: keep last 3 segments full, abbreviate leading segments to 1 char.
    const compactPkg =
      segments.length <= 3
        ? segments.join(".")
        : [
            ...segments.slice(0, segments.length - 3).map((seg) => seg[0] ?? seg),
            ...segments.slice(segments.length - 3),
          ].join(".");

    return {
      fileName,
      moduleName: modulePrefix,
      sourceTag: root.tag,
      compactDir: compactPkg || "(default)",
      fullDir,
    };
  }

  // Non-Java paths: abbreviate deep paths cleanly.
  const dirSegments = fullDir.split("/").filter(Boolean);
  const compactDir =
    dirSegments.length <= 3 ? fullDir : `…/${dirSegments.slice(dirSegments.length - 2).join("/")}`;

  return {
    fileName,
    moduleName: null,
    sourceTag: null,
    compactDir,
    fullDir,
  };
}
