import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fr } from "@/lang/fr";

const SRC = join(import.meta.dirname, "..");
const FUNCTIONS: Record<string, number[]> = { tr: [0], trNodes: [0], trn: [1, 2] };

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return ["__tests__", "lang"].includes(entry.name) ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) && !/lib\/(i18n|trNodes)/.test(path) ? [path] : [];
  });
}

/** Every text the pages give to tr(), trn() and trNodes(), and the calls that hide theirs in a variable. */
function used() {
  const texts = new Set<string>();
  const hidden: string[] = [];
  for (const path of sources(SRC)) {
    const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        for (const index of FUNCTIONS[node.expression.getText()] ?? []) {
          const text = node.arguments[index];
          if (text && ts.isStringLiteralLike(text)) texts.add(text.text);
          else hidden.push(`${path}: ${node.getText().slice(0, 80)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return { texts: [...texts], hidden };
}

const names = (text: string) => [...new Set(text.match(/\{\{\w+\}\}/g))].sort();

describe("French texts", () => {
  const { texts, hidden } = used();

  it("exist for everything the pages show", () => {
    expect(hidden).toEqual([]);
    expect(texts.filter((text) => !fr[text])).toEqual([]);
  });

  it("keep the same values as the English text", () => {
    expect(Object.entries(fr).filter(([en, text]) => names(en).join() !== names(text).join()).map(([en]) => en)).toEqual([]);
  });

  it("are all in use", () => {
    expect(Object.keys(fr).filter((text) => !texts.includes(text))).toEqual([]);
  });
});
