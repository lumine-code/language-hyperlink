const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
// Asserts where the Tree-sitter grammar decides a URL ends.
//
// `text.hyperlink` is only ever injected in real use, but it is a registered
// grammar like any other, so assigning it to a buffer directly exercises the
// parser and `hyperlink-highlights.scm` without dragging in a host language package —
// which matters, because CI checks out this package on its own.
//
// Extent is the whole point here. The parser's own corpus in
// `lumine-code/tree-sitter-hyperlink` asserts tree *shape*, and shape cannot
// tell `https://example.com` from `https://example.com)**` — both are
// `(prose (url))`. Only a scope range can, so these are the tests that would
// have caught the delimiter bug.

const LINK_SCOPE = "markup.underline.link.hyperlink";

describe("Hyperlink Tree-sitter grammar", () => {
  const inspect = (editor) =>
    editor.analyzeSyntax(require.resolve("../../spec/helpers/syntax-tree"), "inspect");
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-hyperlink");
  });

  // Returns the substring of `text` that carries the link scope, or null when
  // nothing does.
  async function linkIn(text) {
    const editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.hyperlink"));
    editor.setText(text);
    await editor.languageMode.ready;
    await editor.languageMode.refresh?.();

    let start = null;
    for (let column = 0; column <= text.length; column++) {
      const scopes = editor.scopeDescriptorForBufferPosition([0, column]).scopes;
      // A scope reported at `column` covers the character to its right, so the
      // first column that drops the scope is the exclusive end of the run.
      const linked = column < text.length && scopes.includes(LINK_SCOPE);
      if (linked && start === null) start = column;
      if (!linked && start !== null) return text.slice(start, column);
    }
    return null;
  }

  async function openText(text) {
    const editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.hyperlink"));
    await editor.languageMode.ready;
    editor.setText(text);
    await editor.languageMode.atTransactionEnd();
    return editor;
  }

  async function links(editor) {
    return (await inspect(editor)).links;
  }

  async function expectLinkScopes(editor, expected) {
    const nodes = await links(editor);
    await editor.languageMode.refresh?.();
    assert.deepEqual(
      nodes.map((node) => node.text),
      expected,
    );
    for (const node of nodes) {
      const startScopes = editor
        .scopeDescriptorForBufferPosition(node.startPosition)
        .getScopesArray();
      assert.equal(startScopes.includes(LINK_SCOPE), true, JSON.stringify(startScopes));
      const inside = editor.getBuffer().positionForCharacterIndex(node.endIndex - 1);
      assert.equal(
        editor.scopeDescriptorForBufferPosition(inside).getScopesArray().includes(LINK_SCOPE),
        true,
      );
      // EOF has no character to the right and may report the preceding scope.
      if (node.endIndex < editor.getText().length) {
        const endScopes = editor
          .scopeDescriptorForBufferPosition(node.endPosition)
          .getScopesArray();
        assert.equal(endScopes.includes(LINK_SCOPE), false, JSON.stringify(endScopes));
      }
    }
  }

  describe("markdown delimiters", () => {
    it("stops at the closing paren of a link wrapped in emphasis", async () => {
      assert.equal(
        await linkIn("**[Lumine](https://github.com/lumine-code/lumine)**"),
        "https://github.com/lumine-code/lumine",
      );
      assert.equal(await linkIn("*[a](https://example.com)*"), "https://example.com");
      assert.equal(await linkIn("~~[a](https://example.com)~~"), "https://example.com");
    });

    it("stops at emphasis wrapped around a bare URL", async () => {
      assert.equal(await linkIn("see *https://example.com* italic"), "https://example.com");
      assert.equal(await linkIn("see **https://example.com** bold"), "https://example.com");
      assert.equal(await linkIn("see __https://example.com__ bold"), "https://example.com");
      assert.equal(await linkIn("see `https://example.com` code"), "https://example.com");
    });

    it("stops at a closing bracket or brace", async () => {
      assert.equal(await linkIn("https://example.com]**"), "https://example.com");
      assert.equal(await linkIn("https://example.com}**"), "https://example.com");
    });
  });

  describe("parentheses", () => {
    it("starts separate captured and scoped links at HTTP prefixes inside parentheses", async () => {
      for (const [text, expected] of [
        [
          "https://example.com/a(http://other.example/path)",
          ["https://example.com/a", "http://other.example/path"],
        ],
        [
          "https://example.com(https://other.example/a(b)",
          ["https://example.com", "https://other.example/a(b)"],
        ],
      ]) {
        const editor = await openText(text);
        await expectLinkScopes(editor, expected);
        assert.equal((await inspect(editor)).hasError, false);
      }
    });

    it("updates link captures and scopes when parentheses become complete or incomplete", async () => {
      const editor = await openText("https://example.com/a(b");
      await expectLinkScopes(editor, ["https://example.com/a"]);
      editor.getBuffer().append(")");
      await editor.languageMode.atTransactionEnd();
      await expectLinkScopes(editor, ["https://example.com/a(b)"]);
      editor.getBuffer().delete([
        [0, editor.getText().length - 1],
        [0, editor.getText().length],
      ]);
      await editor.languageMode.atTransactionEnd();
      await expectLinkScopes(editor, ["https://example.com/a"]);
      editor.setText("https://example.com/a(https://other.example/path)");
      await editor.languageMode.atTransactionEnd();
      await expectLinkScopes(editor, ["https://example.com/a", "https://other.example/path"]);
      assert.equal((await inspect(editor)).hasError, false);
    });

    it("keeps root parser work linear for repeated incomplete URL groups", async (t) => {
      // This parser-operation diagnostic attaches a logger to the common
      // parsing engine. The URL/runtime cases exercise the selected backend.
      const previous = lumine.grammars.syntaxExecution;
      lumine.grammars.syntaxExecution = "inline";
      try {
        for (const count of [512, 1024]) {
          const editor = await openText("");
          const languageMode = editor.languageMode;
          const acquire = languageMode.acquireParserForLanguage;
          const parsers = new Set();
          let consumed = 0;
          let processed = 0;
          let reduced = 0;
          t.mock.method(languageMode, "acquireParserForLanguage", function (...args) {
            const parser = acquire.apply(this, args);
            parsers.add(parser);
            parser.setLogger((message) => {
              if (message.startsWith("consume")) consumed++;
              if (message.startsWith("process")) processed++;
              if (message.startsWith("reduce")) reduced++;
            });
            return parser;
          });
          try {
            const source = "https://x(".repeat(count);
            editor.setText(source);
            await languageMode.atTransactionEnd();
            assert.equal((await links(editor)).length, count);
            assert.equal((await inspect(editor)).hasError, false);
            assert.ok(consumed > 0);
            assert.ok(consumed < source.length * 8);
            assert.ok(processed < source.length * 5);
            assert.ok(reduced < source.length * 5);
            await expectLinkScopes(editor, Array(count).fill("https://x"));
          } finally {
            for (const parser of parsers) parser.setLogger(null);
          }
        }
      } finally {
        lumine.grammars.syntaxExecution = previous;
      }
    });

    it("keeps a paired pair", async () => {
      assert.equal(
        await linkIn("(see https://en.wikipedia.org/wiki/Foo_(bar))"),
        "https://en.wikipedia.org/wiki/Foo_(bar)",
      );
    });

    it("keeps nested paired pairs", async () => {
      assert.equal(await linkIn("https://example.com/a(b(c)d)e"), "https://example.com/a(b(c)d)e");
    });

    it("stops at an unpaired closing paren", async () => {
      assert.equal(await linkIn("https://example.com)x"), "https://example.com");
      assert.equal(await linkIn("[a](https://example.com)"), "https://example.com");
    });

    it("stops before an incomplete opening group", async () => {
      assert.equal(await linkIn("https://example.com/a(b"), "https://example.com/a");
      assert.equal(await linkIn("https://example.com/a(b(c)d"), "https://example.com/a");
      assert.equal(await linkIn("https://example.com/a(b)c(d"), "https://example.com/a(b)c");
    });
  });

  describe("TeX braces", () => {
    it("stops before the label of a TeX hyperlink", async () => {
      const url =
        "https://dot.ca.gov/-/media/dot-media/programs/engineering/documents/structureconstruction/201906-sc-trenchingshoring-a11y.pdf";
      const editor = await openText(
        `\\href{${url}}{Caltrans, Trenching and Shoring Manual, rozdział 8}`,
      );
      await expectLinkScopes(editor, [url]);
      assert.equal((await inspect(editor)).hasError, false);
    });

    it("stops at raw braces within paths and queries", async () => {
      for (const text of [
        "https://example.com/path{label}tail",
        "https://example.com/path}label{tail",
        "https://example.com/path?q={value}&next=1",
        "https://example.com/path?q=value}label{tail",
      ]) {
        const editor = await openText(text);
        const expected = text.slice(0, text.search(/[{}]/));
        await expectLinkScopes(editor, [expected]);
        assert.equal((await inspect(editor)).hasError, false);
      }
    });

    it("keeps percent-encoded braces within paths and queries", async () => {
      const url = "https://example.com/%7Bname%7D?q=%7bvalue%7d&next=1";
      const editor = await openText(`\\href{${url}}{Label}`);
      await expectLinkScopes(editor, [url]);
      assert.equal((await inspect(editor)).hasError, false);
    });
  });

  describe("URLs that keep their punctuation", () => {
    it("keeps characters that only look like delimiters mid-URL", async () => {
      assert.equal(await linkIn("https://example.com/a_b/c-d"), "https://example.com/a_b/c-d");
      assert.equal(await linkIn("https://example.com/a*b/c"), "https://example.com/a*b/c");
      assert.equal(await linkIn("https://example.com/~user"), "https://example.com/~user");
      assert.equal(
        await linkIn("https://example.com/?filter[name]=x"),
        "https://example.com/?filter[name]=x",
      );
      assert.equal(
        await linkIn("https://user@example.com:8080/x?a=1&b=2"),
        "https://user@example.com:8080/x?a=1&b=2",
      );
    });
  });

  describe("URLs before trailing prose", () => {
    it("recognizes a URL after a NUL character", async () => {
      assert.equal(await linkIn("\0https://example.com/a\0"), "https://example.com/a");
    });

    it("keeps the complete query string", async () => {
      assert.equal(
        await linkIn("before https://example.com/path?q=1 after"),
        "https://example.com/path?q=1",
      );
      assert.equal(
        await linkIn("before https://example.com/?filter[name]=x&page=2 after"),
        "https://example.com/?filter[name]=x&page=2",
      );
      assert.equal(
        await linkIn("before https://example.com/foo?first=1;second=2 after"),
        "https://example.com/foo?first=1;second=2",
      );
      assert.equal(
        await linkIn("before https://example.com/foo?first=1?second=2 after"),
        "https://example.com/foo?first=1?second=2",
      );
    });

    it("keeps punctuation inside the path", async () => {
      assert.equal(
        await linkIn("before https://example.com/a_b/file.name after"),
        "https://example.com/a_b/file.name",
      );
      assert.equal(
        await linkIn("before https://example.com/a,b:c;d after"),
        "https://example.com/a,b:c;d",
      );
    });

    it("keeps fragments with and without a query", async () => {
      assert.equal(
        await linkIn("before https://example.com/path#section after"),
        "https://example.com/path#section",
      );
      assert.equal(
        await linkIn("before https://example.com/path?q=1#section after"),
        "https://example.com/path?q=1#section",
      );
    });

    it("stops at prose punctuation and surrounding delimiters after a query", async () => {
      assert.equal(
        await linkIn("before (https://example.com/path?q=1). after"),
        "https://example.com/path?q=1",
      );
      assert.equal(
        await linkIn("before **[site](https://example.com/path?q=1)** after"),
        "https://example.com/path?q=1",
      );
      assert.equal(
        await linkIn("before <https://example.com/path?q=1> after"),
        "https://example.com/path?q=1",
      );
    });
  });

  describe("accepted truncations", () => {
    // These are the cost of refusing to end a URL on a markdown delimiter, and
    // they are deliberate: GFM's autolink extension excludes `? ! . , : * _ ~`
    // from the end of an autolink and truncates all three of these the same
    // way. Recorded so a future change to the character classes has to argue
    // with them rather than discover them.
    it("trims a genuine trailing asterisk or underscore", async () => {
      assert.equal(
        await linkIn("https://api.example.com/search?q=*"),
        "https://api.example.com/search?q=",
      );
      assert.equal(await linkIn("https://example.com/foo_"), "https://example.com/foo");
    });

    it("cuts a URL short at an unpaired closing paren in its path", async () => {
      assert.equal(await linkIn("https://example.com/a)b/c"), "https://example.com/a");
    });
  });
});
