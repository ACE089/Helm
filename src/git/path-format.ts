export interface FormattedPath {
  fileName: string;
  /** Directory shown beside the file name; long paths keep the first and the last two segments. */
  compactDir: string;
  /** Original directory path relative to the repo root. */
  fullDir: string;
}

export function formatDisplayPath(relPath: string): FormattedPath {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  const lastSlash = normalized.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const fullDir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";

  const segments = fullDir.split("/").filter(Boolean);
  const compactDir =
    segments.length <= 4
      ? fullDir
      : `${segments[0]}/…/${segments[segments.length - 2]}/${segments[segments.length - 1]}`;

  return { fileName, compactDir, fullDir };
}
