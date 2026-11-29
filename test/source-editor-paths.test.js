import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isEditorSourcePath } from "../src/source-authoring/source-path.js";
import { assistantPathAllowed } from "../src/source-authoring/editor-assistant.js";

const schemas = ["operator-source-draft", "source-realization-change-set"].map(name => {
  const schema = JSON.parse(readFileSync(new URL(`../contracts/delivery-art-work-session/${name}.schema.json`, import.meta.url)));
  return new RegExp(schema.properties.operations.items.properties.path.pattern);
});

test("editor paths and both save contracts admit literal route folders", () => {
  for (const value of ["src/[itemId]/route.ts", "src/[...segments]/route.ts", "src/[[...segments]]/route.ts", "src/app/page.tsx"]) {
    assert.equal(isEditorSourcePath(value), true, value);
    assert.equal(assistantPathAllowed(value), true, value);
    for (const schema of schemas) assert.equal(schema.test(value), true, value);
  }
  for (const value of ["/src/route.ts", "src/../route.ts", "src//route.ts", "src/.GIT/config", "src/[../]//route.ts",
    "src/[unclosed/route.ts", "src/[literal].ts", "src/[]/route.ts", "src/[[params]]/route.ts", "src/[id]\\route.ts"]) {
    assert.equal(isEditorSourcePath(value), false, value);
    assert.equal(assistantPathAllowed(value), false, value);
    for (const schema of schemas) assert.equal(schema.test(value), false, value);
  }
  assert.equal(assistantPathAllowed("src/[params]/.env.local"), false);
});
