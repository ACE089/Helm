import { describe, expect, it } from "vitest";
import { formatDisplayPath } from "./path-format";

describe("formatDisplayPath", () => {
  it("handles a root-level file", () => {
    expect(formatDisplayPath("pom.xml")).toEqual({
      fileName: "pom.xml",
      compactDir: "",
      fullDir: "",
    });
  });

  it("keeps directories with up to four segments unchanged", () => {
    expect(formatDisplayPath("src/ui/ReviewPane.tsx")).toEqual({
      fileName: "ReviewPane.tsx",
      compactDir: "src/ui",
      fullDir: "src/ui",
    });
    expect(formatDisplayPath("packages/web/src/components/Button.tsx")).toEqual({
      fileName: "Button.tsx",
      compactDir: "packages/web/src/components",
      fullDir: "packages/web/src/components",
    });
  });

  it("abbreviates deep directories to the first and last two segments", () => {
    expect(formatDisplayPath("packages/web/src/components/review/DiffRow.tsx")).toEqual({
      fileName: "DiffRow.tsx",
      compactDir: "packages/…/components/review",
      fullDir: "packages/web/src/components/review",
    });
  });

  it("normalizes backslashes and a leading ./", () => {
    expect(formatDisplayPath(".\\src\\ui\\Icons.tsx")).toEqual({
      fileName: "Icons.tsx",
      compactDir: "src/ui",
      fullDir: "src/ui",
    });
  });

  it("treats Maven-style source paths like any other path", () => {
    expect(
      formatDisplayPath(
        "order-core/src/main/java/com/acme/order/service/impl/OrderServiceImpl.java",
      ),
    ).toEqual({
      fileName: "OrderServiceImpl.java",
      compactDir: "order-core/…/service/impl",
      fullDir: "order-core/src/main/java/com/acme/order/service/impl",
    });
  });
});
