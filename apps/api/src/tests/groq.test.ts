import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../config";
import { DocumentAiProvider } from "../rag/provider";
import { KEYWORD_PROFILE, settings, type Passage } from "../rag/policy";
import { rcaSettings } from "../rca/provider";

const config = parseConfig({
  DOCUMENT_AI_PROVIDER: "groq",
  GROQ_API_KEY: "test-only-groq-credential",
  GROQ_ZDR_CONFIRMED: "true",
  COMMANDCODE_API_KEY: "test-only-legacy-credential",
});

test("Groq uses the existing keyword index and fails closed without explicit privacy confirmation", () => {
  const selected = settings(config);
  assert.equal(selected.answerModel, "openai/gpt-oss-120b");
  assert.equal(selected.profile, KEYWORD_PROFILE);
  assert.equal(selected.embeddingModel, "not-required");
  assert.equal(selected.configured, true);
  assert.equal(
    settings({ ...config, GROQ_ZDR_CONFIRMED: undefined }).configured,
    false,
  );
  assert.equal(
    settings({ ...config, GROQ_API_KEY: undefined }).configured,
    false,
  );
  assert.equal(
    settings({ ...config, DOCUMENT_AI_ENABLED: "false" }).configured,
    false,
  );
  assert.equal(
    settings({ ...config, DOCUMENT_RETRIEVAL_MODE: "hybrid" }).configured,
    false,
  );
  assert.equal(rcaSettings(config).provider, "commandcode");
  assert.equal(rcaSettings(config).model, "deepseek/deepseek-v4.1-flash");
});

test("Groq handles routing, evidence IDs, support checks and rate limiting over strict chat completions", async (t) => {
  const quote = "TEST training draft. The demonstration label is violet.";
  const source = {
    id: "S1",
    title: "TEST manual",
    page: 1,
    text: quote,
  } as Passage;
  const draft = {
    status: "ANSWERED",
    statements: [
      {
        text: "This training draft uses a violet label.",
        citations: [{ sourceId: "S1", quoteId: "S1Q1" }],
      },
    ],
  };
  const replies = [
    { mode: "GENERAL", reply: "Hello!" },
    draft,
    { supported: true },
    { supported: false },
    {
      ...draft,
      statements: [
        {
          ...draft.statements[0],
          citations: [{ sourceId: "S1", quoteId: "S1Q99" }],
        },
      ],
    },
  ];
  const fetchDouble: typeof fetch = async (url, init) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer " + config.GROQ_API_KEY);
    assert.equal(headers.has("x-cmd-zdr"), false);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "openai/gpt-oss-120b");
    assert.equal(body.response_format.json_schema.strict, true);
    assert.equal(body.reasoning_effort, "low");
    assert(body.max_completion_tokens <= 2048);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.tools, undefined);
    assert(!String(init?.body).includes(config.GROQ_API_KEY!));
    const reply = replies.shift();
    return reply
      ? Response.json({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(reply) },
            },
          ],
        })
      : Response.json(
          { error: { code: "rate_limit_exceeded" } },
          { status: 429 },
        );
  };
  const mocked = t.mock.method(globalThis, "fetch", fetchDouble);
  const ai = new DocumentAiProvider(config);
  const disabled = new DocumentAiProvider({
    ...config,
    GROQ_ZDR_CONFIRMED: undefined,
  });
  await assert.rejects(disabled.converse("Hello"), /AI_NOT_CONFIGURED/);
  await assert.rejects(ai.embed(["TEST"]), /EMBEDDINGS_DISABLED/);
  assert.equal(mocked.mock.callCount(), 0);
  assert.deepEqual(await ai.converse("Hello"), {
    mode: "GENERAL",
    reply: "Hello!",
  });
  const answer = await ai.answer("What is the TEST label?", [source]);
  assert.deepEqual(answer.statements[0].citations, [{ sourceId: "S1", quote }]);
  assert.equal(
    await ai.verify("What is the TEST label?", [source], answer),
    true,
  );
  assert.equal(
    await ai.verify("What is the TEST label?", [source], answer),
    false,
  );
  await assert.rejects(
    ai.answer("What is the TEST label?", [source]),
    /INVALID_CITATIONS/,
  );
  await assert.rejects(ai.converse("Hello"), /AI_RATE_LIMITED/);
  assert.equal(mocked.mock.callCount(), 6);
});
