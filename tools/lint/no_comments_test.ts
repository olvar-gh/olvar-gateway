import { assertEquals } from "@std/assert";
import plugin, { isAllowedDirective } from "./no_comments.ts";

Deno.test("only behaviour-changing directives pass the comment rule", () => {
  assertEquals(isAllowedDirective(" deno-lint-ignore no-explicit-any"), true);
  assertEquals(isAllowedDirective(" deno-lint-ignore-file no-import-prefix"), true);
  assertEquals(isAllowedDirective(" @ts-expect-error the SDK types lag the API"), true);
  assertEquals(isAllowedDirective('/ <reference types="npm:@supabase/functions-js" />'), true);
  assertEquals(isAllowedDirective(" deno-lint-ignore"), false);
  assertEquals(isAllowedDirective(" explains the code"), false);
  assertEquals(isAllowedDirective(" TODO: later"), false);
});

Deno.test("the plugin reports trailing and block comments but skips strings and named directives", () => {
  const source = [
    'const url = "https://example.org/*path*/"; // note',
    "/* another note */",
    "// deno-lint-ignore no-explicit-any",
    "type Query = any;",
  ].join("\n");
  const diagnostics = Deno.lint.runPlugin(plugin, "example.ts", source);
  assertEquals(diagnostics.map(({ range: [start, end] }) => source.slice(start, end)), [
    "// note",
    "/* another note */",
  ]);
});
