// Existing UI fixtures assert Simplified Chinese regardless of the test host.
if (globalThis.navigator) {
  Object.defineProperty(globalThis.navigator, "language", { configurable: true, value: "zh-CN" });
}
