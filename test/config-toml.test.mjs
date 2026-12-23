import assert from "node:assert/strict";
import test from "node:test";

import {
  parseToml,
  removeEmptyTomlSection,
  removeTomlSectionField,
  updateTomlSectionFields,
  updateTopLevelTomlField
} from "../lib/config/toml.mjs";

test("targeted TOML edits preserve unrelated bytes and high-precision timestamps", () => {
  const source = `title = "user config"
large_integer = 9223372036854775807
float_value = 1.0
created_at = 1979-05-27T07:32:00.123456Z # exact precision
matrix = [[1, 2], [3, 4]]

[unknown]
enabled = true
inline = { label = "keep", count = 2 }

[[unknown.entries]]
name = "first"
`;
  const updated = updateTopLevelTomlField(source, "model_provider", "abelworkflow");

  assert.match(updated, /^title = "user config"$/mu);
  assert.match(updated, /^matrix = \[\[1, 2\], \[3, 4\]\]$/mu);
  assert.match(updated, /created_at = 1979-05-27T07:32:00\.123456Z # exact precision/u);
  assert.match(updated, /large_integer = 9223372036854775807/u);
  assert.equal(parseToml(updated).model_provider, "abelworkflow");
});

test("TOML helpers fail closed on invalid input", () => {
  for (const source of [
    "value = [1,\n",
    "[duplicate]\nvalue = 1\n[duplicate]\nvalue = 2\n",
    "value = nope\n"
  ]) {
    assert.throws(() => parseToml(source));
  }
});

test("targeted TOML section edits preserve comments and remove only owned fields", () => {
  const source = `# keep top comment
[model_providers.abelworkflow]
name = "Old" # replace
custom_literal = 0xDEADBEEF # keep literal
env_key = "STALE"

[unrelated]
value = '''keep
multiline'''
`;
  let content = removeTomlSectionField(source, "model_providers.abelworkflow", "env_key");
  content = updateTomlSectionFields(content, "model_providers.abelworkflow", {
    name: "New",
    base_url: "https://example.com/v1"
  });

  assert.match(content, /^# keep top comment$/mu);
  assert.match(content, /custom_literal = 0xDEADBEEF # keep literal/u);
  assert.match(content, /value = '''keep\nmultiline'''/u);
  assert.doesNotMatch(content, /env_key/u);
  assert.equal(parseToml(content).model_providers.abelworkflow.name, "New");
});

test("targeted TOML replacements preserve spacing and inline comments", () => {
  const source = `model_provider = "old"   # keep top comment

[model_providers.abelworkflow]
base_url = "https://old.example/v1"  # keep section comment
`;
  let content = updateTopLevelTomlField(source, "model_provider", "abelworkflow");
  content = updateTomlSectionFields(content, "model_providers.abelworkflow", {
    base_url: "https://new.example/v1"
  });

  assert.match(content, /^model_provider = "abelworkflow"   # keep top comment$/mu);
  assert.match(content, /^base_url = "https:\/\/new\.example\/v1"  # keep section comment$/mu);
});

test("inline table edits preserve unrelated literals", () => {
  const source = `features = {
  created_at = 1979-05-27T07:32:00.123456Z,
  custom_literal = 0xDEADBEEF,
  responses_websockets_v2 = true,
  multi_agent = false,
} # keep inline comment
`;
  let content = removeTomlSectionField(source, "features", "responses_websockets_v2");
  content = updateTomlSectionFields(content, "features", {
    multi_agent: true,
    guardian_approval: true
  });

  assert.match(content, /created_at = 1979-05-27T07:32:00\.123456Z/u);
  assert.match(content, /custom_literal = 0xDEADBEEF/u);
  assert.match(content, /\} # keep inline comment/u);
  assert.doesNotMatch(content, /responses_websockets_v2/u);
  assert.deepEqual(parseToml(content).features, {
    created_at: parseToml(source).features.created_at,
    custom_literal: 3735928559n,
    multi_agent: true,
    guardian_approval: true
  });
});

test("removeEmptyTomlSection removes empty tables while preserving comments and non-empty tables", () => {
  const middle = `model = "gpt-test"

[agents]

[features]

[model_providers.abelworkflow]
name = "AbelWorkflow"
`;
  let cleaned = removeEmptyTomlSection(middle, "agents");
  cleaned = removeEmptyTomlSection(cleaned, "features");
  assert.equal(cleaned, `model = "gpt-test"\n\n[model_providers.abelworkflow]\nname = "AbelWorkflow"\n`);

  const trailing = `model = "gpt-test"\n\n[features]\n`;
  assert.equal(removeEmptyTomlSection(trailing, "features"), `model = "gpt-test"\n`);

  const commented = `model = "gpt-test"\n\n[features]\n# keep note\n`;
  assert.equal(removeEmptyTomlSection(commented, "features"), commented);

  const headerCommented = `model = "gpt-test"\n\n[features] # keep header\n`;
  assert.equal(removeEmptyTomlSection(headerCommented, "features"), headerCommented);

  const nonEmpty = `[features]\nfast_mode = true\n`;
  assert.equal(removeEmptyTomlSection(nonEmpty, "features"), nonEmpty);

  const inlineEmpty = `model = "gpt-test"\nfeatures = { }\n`;
  assert.equal(removeEmptyTomlSection(inlineEmpty, "features"), `model = "gpt-test"\n`);

  const inlineCommented = `model = "gpt-test"\nfeatures = { } # keep\n`;
  assert.equal(removeEmptyTomlSection(inlineCommented, "features"), inlineCommented);
});
