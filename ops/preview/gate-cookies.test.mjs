import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCookies } from "./gate-cookies.mjs";

test("normal signed preview cookie parses", () => {
  assert.equal(parseCookies("tgs_uat=abc.def").tgs_uat, "abc.def");
});

test("malformed percent encoding cannot crash the preview gate", () => {
  assert.equal(parseCookies("anything=%").tgs_uat, undefined);
  assert.equal(parseCookies("tgs_uat=%ZZ").tgs_uat, undefined);
});

test("bad unrelated cookie does not discard a good signed session", () => {
  assert.equal(parseCookies("anything=%; tgs_uat=abc.def").tgs_uat, "abc.def");
});

test("encoded cookie value is decoded without changing normal sessions", () => {
  assert.equal(parseCookies("other=hello%20world").other, "hello world");
});

test("untrusted cookie names cannot modify the parser prototype", () => {
  const result = parseCookies("__proto__=adversarial; tgs_uat=good.sig");
  assert.equal(result.tgs_uat, "good.sig");
  assert.equal(Object.getPrototypeOf(result), null);
});

test("oversized or absent cookie header fails closed", () => {
  assert.equal(parseCookies("x".repeat(8193)).tgs_uat, undefined);
  assert.equal(parseCookies(undefined).tgs_uat, undefined);
});
