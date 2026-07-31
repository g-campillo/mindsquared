import { test, expect } from "bun:test";
import { hyphenateTag } from "../scripts/tags.ts";

test("converts the seven real corpus tags exactly", () => {
  expect(hyphenateTag("Developer ID")).toBe("Developer-ID");
  expect(hyphenateTag("App Store Connect API key")).toBe("App-Store-Connect-API-key");
  expect(hyphenateTag("team id")).toBe("team-id");
  expect(hyphenateTag("No SSO handler")).toBe("No-SSO-handler");
  expect(hyphenateTag("npm link")).toBe("npm-link");
});

test("preserves case, because the corpus keeps macOS and JSON-RPC", () => {
  expect(hyphenateTag("macOS")).toBe("macOS");
  expect(hyphenateTag("JSON-RPC")).toBe("JSON-RPC");
  expect(hyphenateTag("APFS")).toBe("APFS");
});

test("leaves an already-valid tag untouched and is idempotent", () => {
  expect(hyphenateTag("vpn-split")).toBe("vpn-split");
  expect(hyphenateTag(hyphenateTag("team id"))).toBe("team-id");
});

test("collapses any whitespace run to a single hyphen", () => {
  expect(hyphenateTag("a  b")).toBe("a-b");
  expect(hyphenateTag("a\tb")).toBe("a-b");
  expect(hyphenateTag("a\nb")).toBe("a-b");
});

test("trims leading and trailing whitespace rather than producing edge hyphens", () => {
  expect(hyphenateTag("  lead trail  ")).toBe("lead-trail");
});

test("reduces a whitespace-only tag to empty, which the migrator refuses", () => {
  expect(hyphenateTag("   ")).toBe("");
  expect(hyphenateTag("")).toBe("");
});
