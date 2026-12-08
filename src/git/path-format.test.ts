import { describe, expect, it } from "vitest";
import { formatDisplayPath } from "./path-format";

describe("formatDisplayPath", () => {
  it("handles root-level file with no directory", () => {
    expect(formatDisplayPath("pom.xml")).toEqual({
      fileName: "pom.xml",
      moduleName: null,
      sourceTag: null,
      compactDir: "",
      fullDir: "",
    });
  });

  it("abbreviates deep Maven/Java package keeping last 3 segments", () => {
    expect(
      formatDisplayPath(
        "order-core/src/main/java/com/ninezero/cloud/order/service/impl/OrderServiceImpl.java",
      ),
    ).toEqual({
      fileName: "OrderServiceImpl.java",
      moduleName: "order-core",
      sourceTag: "main",
      compactDir: "c.n.c.order.service.impl",
      fullDir: "order-core/src/main/java/com/ninezero/cloud/order/service/impl",
    });
  });

  it("handles short package and test source roots without module prefix", () => {
    expect(formatDisplayPath("src/test/java/com/example/AppTest.java")).toEqual({
      fileName: "AppTest.java",
      moduleName: null,
      sourceTag: "test",
      compactDir: "com.example",
      fullDir: "src/test/java/com/example",
    });
  });

  it("handles default package under Java/Kotlin source root", () => {
    expect(formatDisplayPath("app/src/main/kotlin/Main.kt")).toEqual({
      fileName: "Main.kt",
      moduleName: "app",
      sourceTag: "main",
      compactDir: "(default)",
      fullDir: "app/src/main/kotlin",
    });
  });

  it("handles resource and test-resource directories", () => {
    expect(formatDisplayPath("billing/src/main/resources/application.yml")).toEqual({
      fileName: "application.yml",
      moduleName: "billing",
      sourceTag: "res",
      compactDir: "src/main/resources",
      fullDir: "billing/src/main/resources",
    });
    expect(formatDisplayPath("src/test/resources/fixtures/sample.json")).toEqual({
      fileName: "sample.json",
      moduleName: null,
      sourceTag: "test-res",
      compactDir: "fixtures",
      fullDir: "src/test/resources/fixtures",
    });
  });

  it("abbreviates deep non-Java paths and preserves shallow ones", () => {
    expect(formatDisplayPath("src/ui/ReviewPane.tsx")).toEqual({
      fileName: "ReviewPane.tsx",
      moduleName: null,
      sourceTag: null,
      compactDir: "src/ui",
      fullDir: "src/ui",
    });
    expect(formatDisplayPath("packages/web/src/components/review/DiffRow.tsx")).toEqual({
      fileName: "DiffRow.tsx",
      moduleName: null,
      sourceTag: null,
      compactDir: "…/components/review",
      fullDir: "packages/web/src/components/review",
    });
  });

  it("returns raw directory when compactJava is false and normalizes slashes", () => {
    expect(
      formatDisplayPath(
        ".\\order-core\\src\\main\\java\\com\\example\\OrderService.java",
        false,
      ),
    ).toEqual({
      fileName: "OrderService.java",
      moduleName: null,
      sourceTag: null,
      compactDir: "order-core/src/main/java/com/example",
      fullDir: "order-core/src/main/java/com/example",
    });
  });

  it("does not match partial directory names before source root marker", () => {
    expect(formatDisplayPath("mysrc/main/java/com/example/Foo.java")).toEqual({
      fileName: "Foo.java",
      moduleName: null,
      sourceTag: null,
      compactDir: "…/com/example",
      fullDir: "mysrc/main/java/com/example",
    });
  });
});
