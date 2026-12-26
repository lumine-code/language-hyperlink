const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("hyperlink injection service", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-hyperlink");
  });

  it("returns one disposable that owns every registered node type", (t) => {
    const registrations = [];
    t.mock.method(lumine.grammars, "addInjectionPoint", () => {
      const registration = { dispose: t.mock.fn() };
      registrations.push(registration);
      return registration;
    });

    const service = lumine.packages
      .getActivePackage("language-hyperlink")
      .mainModule.provideHyperlinkInjection();
    const disposable = service.addInjectionPoint("source.test", {
      types: ["comment", "string"],
    });

    assert.equal(registrations.length, 2);
    disposable.dispose();
    assert.ok(registrations[0].dispose.mock.callCount() > 0);
    assert.ok(registrations[1].dispose.mock.callCount() > 0);
  });

  it("preserves URL eligibility and declarative overrides", (t) => {
    const points = [];
    t.mock.method(lumine.grammars, "addInjectionPoint", (_scope, point) => {
      points.push(point);
      return { dispose() {} };
    });
    const service = lumine.packages
      .getActivePackage("language-hyperlink")
      .mainModule.provideHyperlinkInjection();
    const ordinary = { text: "an ordinary comment" };
    for (const text of ["http://example.com", "https://example.com"]) {
      assert.equal(service.testText(text), true);
      assert.equal(service.testText(text), true);
    }
    for (const text of [ordinary.text, "nothttps://example.com", "ftp://example.com"])
      assert.equal(service.testText(text), false);

    service.addInjectionPoint("source.test", { types: "comment" });
    service.addInjectionPoint("source.test", {
      types: "comment",
      language: "hyperlink",
    });
    service.addInjectionPoint("source.test", { types: "comment", language: null });
    assert.equal(points[0].language(ordinary), undefined);
    assert.equal(points[1].language(ordinary), "hyperlink");
    assert.equal(points[2].language({ text: "https://example.com" }), null);
  });
});
