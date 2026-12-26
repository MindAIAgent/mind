/**
 * `tomlString`: a TOML basic string, escaping only what TOML requires (src/soul/serialize.ts). The round trip
 * (`load(serialize(soul))` is the soul) holds for a soul whose text has these characters only if every one of them
 * comes back as it went in, so each short escape is asked for here by name.
 */

import { describe, expect, test } from "bun:test";
import { tomlString } from "../../src/soul/serialize.ts";

describe("tomlString", () => {
  test("escapes the backslash, the quote and the five control characters that have a short form, each as that form", () => {
    expect(tomlString('back\\slash "quote" \b \t \n \f \r')).toBe('"back\\\\slash \\"quote\\" \\b \\t \\n \\f \\r"');
  });

  test("writes any other control character, and DEL, as a four-digit \\u escape, and everything else — Thai included — as it is", () => {
    expect(tomlString("\u0000\u0001\u001f\u007f")).toBe('"\\u0000\\u0001\\u001f\\u007f"');
    expect(tomlString("สวัสดี é 😀")).toBe('"สวัสดี é 😀"');
  });

  test("a TOML reader gets back exactly what went in", () => {
    for (const value of ["plain", 'a "b" \\ c', "tab\tnew\nline\r\n", "\b\f", "\u0001\u007f", "สวัสดี", ""]) {
      const parsed = Bun.TOML.parse(`value = ${tomlString(value)}`) as { value: string };
      expect(parsed.value).toBe(value);
    }
  });
});
