const ALLOWED_DIRECTIVES = [
  /^\s*deno-lint-ignore(-file)?(\s+[\w/-]+)+\s*$/,
  /^\s*deno-fmt-ignore(-file)?\s*$/,
  /^\s*@ts-expect-error\b/,
  /^\/\s*<reference\s/,
];

export function isAllowedDirective(value: string): boolean {
  return ALLOWED_DIRECTIVES.some((pattern) => pattern.test(value));
}

const plugin: Deno.lint.Plugin = {
  name: "olvar",
  rules: {
    "no-comments": {
      create(context) {
        return {
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type === "Line" && isAllowedDirective(comment.value)) continue;
              context.report({
                range: comment.range,
                message: "Comments are not allowed in code; move the intent into names, types or tests.",
              });
            }
          },
        };
      },
    },
  },
};

export default plugin;
