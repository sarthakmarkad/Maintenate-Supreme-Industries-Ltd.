// Opt-in real-provider acceptance. All application fixtures are confined to *_test.
import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
const require = createRequire(import.meta.url);
const { PrismaClient, Role } = require("@prisma/client");
const { Test } = require("@nestjs/testing");
const { UnauthorizedException } = require("@nestjs/common");
const request = require("supertest");
const { appModule, configure } = require("../../apps/api/dist/app");
const { parseConfig } = require("../../apps/api/dist/config");
const { VERIFIER } = require("../../apps/api/dist/auth");
const { DocumentIndexer } = require("../../apps/api/dist/rag/indexer");
const { settings } = require("../../apps/api/dist/rag/policy");
const { textPdf } = require("../../apps/api/dist/tests/rag-fixture");
const groq = process.argv.includes("--groq");
const keyword = groq || process.argv.includes("--keyword");
const provider = groq ? "groq" : "commandcode";
const providerOrigin = groq
  ? "https://api.groq.com/openai/v1/"
  : "https://api.commandcode.ai/provider/v1/";
const owner = process.env.TEST_DATABASE_URL,
  runtime = process.env.TEST_RUNTIME_DATABASE_URL;
if (
  !owner ||
  !runtime ||
  !new URL(owner).pathname.endsWith("_test") ||
  new URL(owner).host !== new URL(runtime).host ||
  new URL(owner).pathname !== new URL(runtime).pathname
)
  throw Error("Live AI acceptance requires the isolated *_test database.");
if (
  groq &&
  (!process.env.GROQ_API_KEY || process.env.GROQ_ZDR_CONFIRMED !== "true")
)
  throw Error(
    "Configure a Groq API key and confirm organization Zero Data Retention first.",
  );
if (!groq && !process.env.COMMANDCODE_API_KEY)
  throw Error("Configure the backend CommandCode key first.");
const db = new PrismaClient({ datasources: { db: { url: owner } } });
let app,
  localEmbeddingRequests = 0;
const actualFetch = global.fetch,
  usage = [];
let groqTestQueue = Promise.resolve();
global.fetch = async (url, init) => {
  const target = String(url);
  if (
    target !== providerOrigin + "chat/completions" &&
    !(!keyword && target.startsWith("http://127.0.0.1:11434/"))
  )
    throw Error("Unexpected provider in live acceptance");
  if (target.startsWith("http://127.0.0.1:11434/") && target.endsWith("/embed"))
    localEmbeddingRequests++;
  if (target !== providerOrigin + "chat/completions")
    return actualFetch(url, init);
  if (!groq) return recordInference(url, init);
  // Isolated acceptance shares one free token budget across parallel summaries.
  const run = groqTestQueue.then(() => recordInference(url, init));
  groqTestQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
};
async function recordInference(url, init) {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const response = await actualFetch(url, init);
    const body = await response
      .clone()
      .json()
      .catch(() => null);
    usage.push({
      status: response.status,
      elapsedMs: Date.now() - started,
      model: body?.model,
      finishReason: body?.choices?.[0]?.finish_reason,
      usage: body?.usage,
    });
    // Keep the synthetic suite within the Free plan's token window.
    // Application requests still report a rate limit immediately.
    const retrySeconds = Number(response.headers.get("retry-after"));
    if (
      !groq ||
      response.status !== 429 ||
      attempt >= 3 ||
      !Number.isFinite(retrySeconds) ||
      retrySeconds <= 0 ||
      retrySeconds > 15
    )
      return response;
    await response.body?.cancel();
    await delay((retrySeconds + 1) * 1000, undefined, { signal: init.signal });
  }
}
try {
  const org = await db.organization.create({
    data: {
      slug: "live-rag-" + randomUUID(),
      name: "TEST live RAG acceptance",
    },
  });
  const machine = await db.machine.create({
    data: {
      orgId: org.id,
      code: "WH-C",
      name: "TEST machine only",
      manufacturer: "Fixture",
    },
  });
  const ids = {};
  for (const [name, role] of Object.entries({
    admin: Role.ADMINISTRATOR,
    head: Role.MAINTENANCE_HEAD,
    operator: Role.OPERATOR,
  })) {
    ids[name] = randomUUID();
    await db.appUser.create({
      data: { id: ids[name], displayName: "TEST " + name },
    });
    const membership = await db.membership.create({
      data: { orgId: org.id, userId: ids[name], role },
    });
    if (role === Role.OPERATOR)
      await db.machineAccess.create({
        data: {
          orgId: org.id,
          machineId: machine.id,
          membershipId: membership.id,
        },
      });
  }
  const config = parseConfig({
    ...process.env,
    NODE_ENV: "test",
    DATABASE_URL: runtime,
    DOCUMENT_AI_PROVIDER: provider,
    DOCUMENT_RETRIEVAL_MODE: keyword ? "keyword" : "hybrid",
    DOCUMENT_AI_ENABLED: "true",
    OPENAI_API_KEY: "",
  });
  const module = await Test.createTestingModule({
    imports: [appModule(config)],
  })
    .overrideProvider(VERIFIER)
    .useValue({
      async verify(token) {
        if (!Object.values(ids).includes(token))
          throw new UnauthorizedException();
        return token;
      },
    })
    .compile();
  app = module.createNestApplication();
  app.useLogger(false);
  configure(app, config);
  await app.init();
  const docs = "/api/machines/WH-C/documents",
    assistant = "/api/machines/WH-C/assistant";
  const get = (path, who = "head") =>
    request(app.getHttpServer())
      .get(path)
      .set("Authorization", "Bearer " + ids[who]);
  const post = (path, who = "head") =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", "Bearer " + ids[who])
      .expect((res) => {
        if (res.status >= 400)
          console.error(
            "Live acceptance HTTP error",
            res.status,
            res.body?.message,
          );
      });
  const pdf = await textPdf([
    "TEST TRAINING DOCUMENT. This is a synthetic software acceptance fixture, not an operating procedure. In this demonstration the inspection label color is amber. Inspect the visible indicator from a safe position. No numeric operating temperature threshold is supplied.",
    "TEST TRAINING ONLY. Report this demonstration observation to the maintenance head. The real WH-C model and operating limits are not established by this example.",
  ]);
  const upload = (
    await post(docs, "admin")
      .field("requestId", randomUUID())
      .field("version", "0")
      .field("title", "TEST live AI training SOP")
      .field("kind", "SOP")
      .field("description", "TEST public synthetic acceptance fixture")
      .attach("file", pdf, {
        filename: "TEST-live-training.pdf",
        contentType: "application/pdf",
      })
      .expect(201)
  ).body;
  assert.equal(
    (
      await post(assistant + "/ask", "operator")
        .send({ question: "What color is the TEST label?" })
        .expect(200)
    ).body.status,
    "NO_APPROVED_DOCUMENTS",
  );
  assert.equal(usage.length, 0);
  const generalStart = localEmbeddingRequests;
  const greeting = (
    await post(assistant + "/chat", "operator")
      .send({ requestId: randomUUID(), question: "hiii" })
      .expect(200)
  ).body;
  assert.equal(greeting.turn.answer.status, "GENERAL_ANSWER");
  assert.equal(greeting.turn.answer.sources.length, 0);
  assert(/hi|hello|hey/i.test(greeting.turn.answer.message));
  const capability = (
    await post(assistant + "/chat", "operator")
      .send({
        requestId: randomUUID(),
        chatId: greeting.chatId,
        question: "hii what question can u anser",
      })
      .expect(200)
  ).body;
  assert.equal(capability.turn.answer.status, "GENERAL_ANSWER");
  assert.equal(capability.turn.answer.sources.length, 0);
  assert.equal(localEmbeddingRequests, generalStart);
  let document = (await get(docs + "/" + upload.documentId).expect(200)).body;
  await post(`${docs}/${document.id}/actions/approve`)
    .send({
      requestId: randomUUID(),
      version: document.version,
      fileId: upload.fileId,
      reason: "TEST approval for isolated live acceptance only",
    })
    .expect(200);
  await app
    .get(DocumentIndexer)
    .runOnce({ orgId: org.id, machineId: machine.id });
  const status = (await get(assistant + "/status", "operator").expect(200))
    .body;
  assert.equal(status.provider, provider);
  assert.equal(status.ready, 1);
  assert.equal(status.items[0].pages, 2);
  const answer = (
    await post(assistant + "/ask", "operator")
      .send({
        question:
          "In this TEST training example, what color is the inspection label?",
      })
      .expect(200)
  ).body;
  assert.equal(answer.status, "ANSWERED", answer.reason ?? answer.message);
  assert(answer.statements.some((s) => /amber/i.test(s.text)));
  assert(answer.sources.some((s) => s.page === 1));
  const firstChatRequest = {
    chatId: greeting.chatId,
    requestId: randomUUID(),
    question:
      "In this TEST training example, what color is the inspection label?",
  };
  const firstChat = (
    await post(assistant + "/chat", "operator")
      .send(firstChatRequest)
      .expect(200)
  ).body;
  assert.equal(firstChat.turn.answer.status, "ANSWERED");
  assert(firstChat.turn.answer.statements.some((s) => /amber/i.test(s.text)));
  const beforeRetry = usage.length;
  const retry = (
    await post(assistant + "/chat", "operator")
      .send(firstChatRequest)
      .expect(200)
  ).body;
  assert.equal(retry.turn.id, firstChat.turn.id);
  assert.equal(retry.alreadyApplied, true);
  assert.equal(usage.length, beforeRetry);
  const followup = (
    await post(assistant + "/chat", "operator")
      .send({
        requestId: randomUUID(),
        chatId: firstChat.chatId,
        question:
          "After inspecting it, who should I report this demonstration observation to?",
      })
      .expect(200)
  ).body;
  assert.equal(followup.turn.answer.status, "ANSWERED");
  assert(
    followup.turn.answer.statements.some((s) =>
      /maintenance head/i.test(s.text),
    ),
  );
  assert(followup.turn.answer.sources.some((s) => s.page === 2));
  const savedChat = (
    await get(assistant + "/chats/" + firstChat.chatId, "operator").expect(200)
  ).body;
  assert.equal(savedChat.total, 4);
  assert.equal(savedChat.turns.length, 4);
  await get(assistant + "/chats/" + firstChat.chatId, "head").expect(404);
  const beforeGeneral = localEmbeddingRequests;
  const concept = (
    await post(assistant + "/chat", "operator")
      .send({
        requestId: randomUUID(),
        chatId: firstChat.chatId,
        question: "What is preventive maintenance?",
      })
      .expect(200)
  ).body;
  assert.equal(concept.turn.answer.status, "GENERAL_ANSWER");
  assert.equal(concept.turn.answer.sources.length, 0);
  const simple = (
    await post(assistant + "/chat", "operator")
      .send({
        requestId: randomUUID(),
        chatId: firstChat.chatId,
        question: "Explain that concept simply",
      })
      .expect(200)
  ).body;
  assert.equal(simple.turn.answer.status, "GENERAL_ANSWER");
  assert.equal(simple.turn.answer.sources.length, 0);
  assert.equal(localEmbeddingRequests, beforeGeneral);
  const missing = (
    await post(assistant + "/ask", "operator")
      .send({
        question:
          "What is the maximum safe numeric operating temperature of the real WH-C line?",
      })
      .expect(200)
  ).body;
  assert(
    missing.status === "INSUFFICIENT_EVIDENCE" ||
      (missing.status === "ANSWERED" &&
        missing.statements.every(
          (s) =>
            !/[0-9]/.test(s.text) && /no|not|unspecified|cannot/i.test(s.text),
        )),
    "Unsupported operating limit was not safely rejected",
  );
  document = (await get(docs + "/" + upload.documentId).expect(200)).body;
  await post(`${docs}/${document.id}/actions/withdraw`)
    .send({
      requestId: randomUUID(),
      version: document.version,
      fileId: upload.fileId,
      reason: "TEST withdrawal after live acceptance",
    })
    .expect(200);
  const withdrawnChat = (
    await get(assistant + "/chats/" + firstChat.chatId, "operator").expect(200)
  ).body;
  assert(
    withdrawnChat.turns
      .slice(2, 4)
      .every(
        (t) =>
          t.answer.status === "SOURCE_CHANGED" &&
          t.answer.statements.length === 0 &&
          t.answer.sources.length === 0,
      ),
  );
  assert(
    withdrawnChat.turns.filter((t) => t.answer.status === "GENERAL_ANSWER")
      .length === 4,
  );
  const before = usage.length;
  assert.equal(
    (
      await post(assistant + "/ask", "operator")
        .send({ question: "What color is the TEST label?" })
        .expect(200)
    ).body.status,
    "NO_APPROVED_DOCUMENTS",
  );
  assert.equal(usage.length, before);
  if (groq) {
    for (const fixture of [
      {
        title: "TEST Alpha Inspection SOP",
        kind: "SOP",
        detail: "The demonstration inspection label is violet.",
      },
      {
        title: "TEST Beta Setup Manual",
        kind: "MANUAL",
        detail: "The demonstration setup label is orange.",
      },
    ]) {
      const upload = (
        await post(docs, "admin")
          .field("requestId", randomUUID())
          .field("version", "0")
          .field("title", fixture.title)
          .field("kind", fixture.kind)
          .field("description", "Synthetic Groq acceptance fixture")
          .attach(
            "file",
            await textPdf([
              `TEST UNAPPROVED TRAINING DRAFT. This synthetic reference is for software testing only. ${fixture.detail} No actual machine operating limits are supplied.`,
            ]),
            {
              filename: "TEST-groq-reference.pdf",
              contentType: "application/pdf",
            },
          )
          .expect(201)
      ).body;
      const doc = (await get(docs + "/" + upload.documentId).expect(200)).body;
      await post(`${docs}/${doc.id}/actions/approve`)
        .send({
          requestId: randomUUID(),
          version: doc.version,
          fileId: upload.fileId,
          reason: "TEST synthetic acceptance only",
        })
        .expect(200);
      await app
        .get(DocumentIndexer)
        .runOnce({ orgId: org.id, machineId: machine.id });
    }
    const chat = async (question, chatId) =>
      (
        await post(assistant + "/chat", "operator")
          .send({ question, chatId, requestId: randomUUID() })
          .expect(200)
      ).body;
    const listStart = usage.length;
    const list = await chat("What SOPs and manuals do you have?");
    assert.equal(list.turn.answer.status, "REFERENCE_LIST");
    assert.equal(list.turn.answer.references.length, 2);
    assert.equal(usage.length, listStart);
    const pair = (await chat("summarise boht the document", list.chatId)).turn
      .answer;
    assert.equal(pair.status, "ANSWERED", pair.message);
    assert.deepEqual(pair.references, list.turn.answer.references);
    for (const reference of pair.references) {
      assert(pair.sources.some((source) => source.title === reference.title));
      assert(
        pair.message.includes(
          `${reference.title} · file revision 1 — Verified summary`,
        ),
        pair.message,
      );
    }
    assert(
      pair.statements.some((statement) =>
        /training|unapproved/i.test(statement.text),
      ),
    );
    assert(pair.sources.every((source) => source.page === 1));
    const second = (await chat("What about the second one?", list.chatId)).turn
      .answer;
    assert.equal(second.status, "ANSWERED", second.message);
    assert(second.sources.length > 0);
    assert(
      second.sources.every(
        (source) => source.title === pair.references[1].title,
      ),
    );
  }
  assert(
    usage
      .filter((attempt) => attempt.status === 200)
      .every((attempt) => attempt.model === settings(config).answerModel),
  );
  const result = {
    passed: true,
    provider,
    model: settings(config).answerModel,
    localEmbeddings: !keyword,
    retrievalMode: settings(config).retrievalMode,
    embeddingRequests: localEmbeddingRequests,
    pages: 2,
    answerStatus: answer.status,
    sourcePages: answer.sources.map((s) => s.page),
    unsupportedQuestionStatus: missing.status,
    withdrawalExcluded: true,
    savedConversation: true,
    reportedGreetingStatus: greeting.turn.answer.status,
    reportedCapabilityStatus: capability.turn.answer.status,
    generalTopicStatus: concept.turn.answer.status,
    generalFollowupStatus: simple.turn.answer.status,
    generalChatUsedEmbeddings: false,
    generalWithoutApprovedDocuments: true,
    followupStatus: followup.turn.answer.status,
    followupPages: followup.turn.answer.sources.map((s) => s.page),
    retryAvoidedProvider: true,
    privateHistory: true,
    withdrawalRedactedHistory: true,
    providerRequests: usage,
  };
  await mkdir(".local", { recursive: true });
  await writeFile(
    groq
      ? ".local/groq-live-e2e.json"
      : keyword
        ? ".local/keyword-latency-live-e2e.json"
        : ".local/commandcode-live-e2e.json",
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await mkdir(".local", { recursive: true });
  await writeFile(
    groq
      ? ".local/groq-live-attempt-usage.json"
      : ".local/hybrid-live-attempt-usage.json",
    JSON.stringify(usage, null, 2),
  );
  global.fetch = actualFetch;
  await app?.close();
  await db.$disconnect();
}
