import { formatInlineSteps } from "@maintenance/api-client/chat-format";
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  HttpException,
} from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import { CONFIG, type Config } from "../config";
import { Database } from "../database";
import type { Principal } from "../repository";
import { WorkOrdersService } from "../work-orders/service";
import { RAG_AI, type RagAi } from "./provider";
import {
  POLICY,
  RagError,
  settings,
  sha256,
  validateCitations,
  validateVectors,
  requiresDocuments,
  type Passage,
  type ChatContext,
} from "./policy";
import {
  catalogRequest,
  contextualRequest,
  contextualTargets,
  normalizeDocumentWording,
  explicitDocumentSummary,
  summaryRequest,
  selectSummaryReferences,
  immediateConversation,
  documentFollowup,
} from "./planning";
import { currentApproved, type Approved } from "./store";
import { keywordQuery } from "./keyword";
function wasApproved(
  source: Pick<Approved, "fileId" | "approvalId">,
  current: Approved[],
) {
  return current.some(
    (entry) =>
      entry.fileId === source.fileId && entry.approvalId === source.approvalId,
  );
}

function referenceExcerpts(passages: Passage[]) {
  const pages = new Set<number>();
  const excerpts: Awaited<ReturnType<RagAi["answer"]>>["statements"] = [];
  for (const passage of passages) {
    if (pages.has(passage.page)) continue;
    const text = Array.from(passage.text).slice(0, 300).join("");
    const sentence = /^.{40,}[.!?](?=\s|$)/s.exec(text)?.[0];
    const quote =
      sentence ??
      (passage.text.length > text.length
        ? text.slice(
            0,
            text.lastIndexOf(" ") > 0 ? text.lastIndexOf(" ") : text.length,
          )
        : text);
    if (excerpts.some((excerpt) => excerpt.text === quote)) continue;
    pages.add(passage.page);
    excerpts.push({
      text: quote,
      citations: [{ sourceId: passage.id, quote }],
    });
    if (excerpts.length === 3) break;
  }
  return excerpts;
}

@Injectable()
export class DocumentAiService {
  private busy = new Set<string>();
  private rates = new Map<string, { count: number; until: number }>();
  constructor(
    @Inject(Database) private readonly database: Database,
    @Inject(CONFIG) private readonly config: Config,
    @Inject(WorkOrdersService) private readonly orders: WorkOrdersService,
    @Inject(RAG_AI) private readonly ai: RagAi,
  ) {}
  private get db() {
    if (!this.database.client)
      throw new ServiceUnavailableException("Database is not configured.");
    return this.database.client;
  }
  async status(user: Principal, code: string) {
    return this.db.$transaction(
      async (tx) => {
        const c = await this.orders.context(tx, user, code),
          sources = await currentApproved(tx, c.scope);
        const indexes = await tx.documentRagIndex.findMany({
          where: {
            ...c.scope,
            profile: settings(this.config).profile,
            fileId: { in: sources.map((s) => s.fileId) },
          },
          select: {
            id: true,
            fileId: true,
            status: true,
            pageCount: true,
            chunkCount: true,
            lastError: true,
          },
        });
        return {
          configured: settings(this.config).configured,
          provider: settings(this.config).provider,
          embeddingModel: settings(this.config).embeddingModel,
          canManage:
            !c.machine.archivedAt &&
            (c.user.role === Role.ADMINISTRATOR ||
              c.user.role === Role.MAINTENANCE_HEAD),
          approved: sources.length,
          ready: indexes.filter((i) => i.status === "READY").length,
          items: sources.map((s) => {
            const i = indexes.find((i) => i.fileId === s.fileId);
            return {
              documentId: s.documentId,
              fileId: s.fileId,
              title: s.title,
              fileNumber: s.number,
              indexId: i?.id ?? null,
              status: i?.status ?? "QUEUED",
              pages: i?.pageCount ?? null,
              chunks: i?.chunkCount ?? null,
              error: i?.lastError ?? null,
            };
          }),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
  async retry(user: Principal, code: string, id: string) {
    return this.db.$transaction(async (tx) => {
      const c = await this.orders.context(tx, user, code);
      if (
        c.user.role !== Role.ADMINISTRATOR &&
        c.user.role !== Role.MAINTENANCE_HEAD
      )
        throw new ForbiddenException(
          "Only a head or administrator can retry indexing.",
        );
      const index = await tx.documentRagIndex.findFirst({
        where: { id, ...c.scope, profile: settings(this.config).profile },
      });
      if (
        !index ||
        !(await currentApproved(tx, c.scope)).some(
          (s) => s.fileId === index.fileId,
        )
      )
        throw new NotFoundException("Current approved index not found.");
      if (
        index.status === "READY" ||
        index.status === "PROCESSING" ||
        index.status === "QUEUED"
      )
        return { queued: false };
      const changed = await tx.documentRagIndex.updateMany({
        where: { id, status: index.status },
        data: {
          status: "QUEUED",
          attempts: 0,
          lastError: null,
          nextAttemptAt: new Date(),
          updatedAt: new Date(),
        },
      });
      if (changed.count)
        await tx.auditEvent.create({
          data: {
            orgId: c.scope.orgId,
            actorId: c.user.userId,
            entityId: id,
            action: "DOCUMENT_AI_INDEX_RETRY",
            detail: { actorRole: c.user.role },
          },
        });
      return { queued: Boolean(changed.count) };
    });
  }
  private enter(key: string) {
    const now = Date.now();
    for (const [k, v] of this.rates) if (v.until <= now) this.rates.delete(k);
    const r = this.rates.get(key) ?? { count: 0, until: now + 600000 };
    if (this.busy.size >= 2 || this.busy.has(key) || r.count >= 10)
      throw new HttpException(
        "Document assistant is busy or the question limit was reached. Try again shortly.",
        429,
      );
    if (this.rates.size >= 10000 && !this.rates.has(key))
      throw new HttpException(
        "Document assistant is busy. Try again shortly.",
        429,
      );
    r.count++;
    this.rates.set(key, r);
    this.busy.add(key);
  }
  private async retrieve(
    tx: Prisma.TransactionClient,
    sources: Approved[],
    question: string,
    vector: number[] | null,
  ) {
    const ids = sources.map((s) => s.fileId),
      profile = settings(this.config).profile;
    const keyword = settings(this.config).retrievalMode === "keyword";
    const query = keywordQuery(question);
    if (keyword && !query) return [];
    const rows = await tx.$queryRaw<
      (Omit<
        Passage,
        | "id"
        | "title"
        | "filename"
        | "fileNumber"
        | "documentVersion"
        | "approvalId"
      > & { vr: number; lr: number; lex: number })[]
    >(
      keyword
        ? Prisma.sql`
      WITH queries AS (
        SELECT websearch_to_tsquery('english',${query}) AS english,
          websearch_to_tsquery('simple',${query}) AS simple
      ), candidates AS (
        SELECT c.id AS "chunkId",c."indexId",c."documentId",c."fileId",c.page,c.ordinal,c.text,c.hash,
          0::float8 AS similarity,
          ts_rank_cd(c."searchEnglish",q.english,32)+ts_rank_cd(c.search,q.simple,32) AS score,
          ts_rank_cd(c."searchEnglish",plainto_tsquery('english',${question}),32) AS all_terms
        FROM maintenance."DocumentRagChunk" c JOIN maintenance."DocumentRagIndex" i ON i.id=c."indexId"
        CROSS JOIN queries q
        WHERE c."orgId"=${sources[0].orgId}::uuid AND c."machineId"=${sources[0].machineId}::uuid
          AND c."fileId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
          AND i.profile=${profile} AND i.status='READY'
          AND (c."searchEnglish" @@ q.english OR c.search @@ q.simple)
      ) SELECT * FROM candidates ORDER BY all_terms DESC,score DESC,"fileId",page,ordinal,"chunkId" LIMIT 48`
        : Prisma.sql`
      WITH candidates AS (
        SELECT c.id AS "chunkId", c."indexId",c."documentId",c."fileId",c.page,c.text,c.hash,
          1-(c.embedding OPERATOR(extensions.<=>) ${JSON.stringify(vector)}::extensions.vector) AS similarity,
          ts_rank_cd(c.search,plainto_tsquery('simple',${question})) AS lex
        FROM maintenance."DocumentRagChunk" c JOIN maintenance."DocumentRagIndex" i ON i.id=c."indexId"
        WHERE c."orgId"=${sources[0].orgId}::uuid AND c."machineId"=${sources[0].machineId}::uuid
          AND c."fileId" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) AND i.profile=${profile} AND i.status='READY'
      ), ranked AS (
        SELECT *,row_number() OVER(ORDER BY similarity DESC,"chunkId")::int AS vr,
        row_number() OVER(ORDER BY lex DESC,"chunkId")::int AS lr FROM candidates
      ) SELECT * FROM ranked WHERE (vr<=24 OR (lex>0 AND lr<=24)) AND (similarity>=0.25 OR lex>0)
        ORDER BY (1.0/(60+vr)+CASE WHEN lex>0 THEN 1.0/(60+lr) ELSE 0 END) DESC,"chunkId" LIMIT 48`,
    );
    const chosen: Passage[] = [];
    for (const row of rows) {
      if (chosen.filter((x) => x.documentId === row.documentId).length >= 3)
        continue;
      if (
        chosen.some(
          (x) =>
            x.fileId === row.fileId &&
            x.page === row.page &&
            (x.text.includes(row.text) || row.text.includes(x.text)),
        )
      )
        continue;
      const s = sources.find((s) => s.fileId === row.fileId)!;
      chosen.push({
        chunkId: row.chunkId,
        indexId: row.indexId,
        documentId: row.documentId,
        fileId: row.fileId,
        page: row.page,
        text: row.text,
        hash: row.hash,
        similarity: row.similarity,
        id: `S${chosen.length + 1}`,
        title: s.title,
        filename: s.filename,
        fileNumber: s.number,
        documentVersion: s.version,
        approvalId: s.approvalId,
      });
      if (chosen.length === 6) break;
    }
    return chosen;
  }
  private referenceList(sources: Approved[]) {
    return sources.map((s) => ({
      documentId: s.documentId,
      fileId: s.fileId,
      approvalId: s.approvalId,
      title: s.title,
      kind: s.kind,
      fileNumber: s.number,
    }));
  }
  private async catalog(user: Principal, code: string, question: string) {
    return this.db.$transaction(async (tx) => {
      const c = await this.orders.context(tx, user, code),
        all = await currentApproved(tx, c.scope),
        manualOnly = /manual|maual/i.test(question) && !/sop/i.test(question),
        sopOnly = /sop/i.test(question) && !/manu|maual/i.test(question),
        sources = all.filter(
          (s) =>
            (!manualOnly && !sopOnly) ||
            s.kind === (manualOnly ? "MANUAL" : "SOP"),
        );
      return {
        status: "REFERENCE_LIST",
        message: sources.length
          ? `Current library references approved for search (${sources.length}):\n` +
            sources
              .map((s) => `• ${s.title} — file revision ${s.number}`)
              .join("\n") +
            "\nAsk about a reference by name. Library approval does not override warnings or draft/training labels inside a document."
          : `There are no current approved ${manualOnly ? "manuals" : sopOnly ? "SOPs" : "references"} matching this request. General chat is still available.`,
        references: this.referenceList(sources),
        statements: [],
        sources: [],
        policy: "reference-catalog-v1",
        coverage: { approved: sources.length, ready: 0 },
      };
    });
  }
  private async summaryEvidence(
    tx: Prisma.TransactionClient,
    source: Approved,
  ) {
    const index = await tx.documentRagIndex.findFirst({
      where: {
        fileId: source.fileId,
        orgId: source.orgId,
        machineId: source.machineId,
        profile: settings(this.config).profile,
        status: "READY",
      },
    });
    if (!index?.chunkCount) return null;
    const count = index.chunkCount;
    const ordinals = Array.from({ length: Math.min(8, count) }, (_, i) =>
      count <= 8 ? i : Math.floor((i * (count - 1)) / 7),
    );
    const chunks = await tx.documentRagChunk.findMany({
      where: { indexId: index.id, ordinal: { in: ordinals } },
      orderBy: { ordinal: "asc" },
    });
    return {
      complete: chunks.length === index.chunkCount,
      totalPages: index.pageCount ?? 0,
      passages: chunks.map(
        (row, i): Passage => ({
          chunkId: row.id,
          indexId: index.id,
          documentId: source.documentId,
          fileId: source.fileId,
          page: row.page,
          text: row.text,
          hash: row.hash,
          similarity: 1,
          id: `S${i + 1}`,
          title: source.title,
          filename: source.filename,
          fileNumber: source.number,
          documentVersion: source.version,
          approvalId: source.approvalId,
        }),
      ),
    };
  }
  async respond(
    user: Principal,
    code: string,
    question: string,
    history: ChatContext[] = [],
  ) {
    await this.db.$transaction((tx) => this.orders.context(tx, user, code));
    if (!settings(this.config).configured)
      throw new ServiceUnavailableException(
        "The assistant is not configured on the backend.",
      );
    if (catalogRequest(question)) return this.catalog(user, code, question);
    this.enter(user.userId);
    try {
      // An explicit reference/equipment request needs no paid routing call.
      const immediate = immediateConversation(question);
      const reply = immediate
        ? { mode: "GENERAL" as const, reply: immediate }
        : requiresDocuments(question) ||
            explicitDocumentSummary(question) ||
            contextualRequest(normalizeDocumentWording(question), history) ||
            documentFollowup(question, history)
          ? { mode: "DOCUMENTS" as const, reply: "" }
          : await this.ai.converse(question, history);
      if (reply.mode === "DOCUMENTS")
        return await this.ask(user, code, question, history, true);
      return {
        status: "GENERAL_ANSWER",
        message: formatInlineSteps(reply.reply),
        statements: [],
        sources: [],
        policy: "hybrid-chat-v1",
        coverage: { approved: 0, ready: 0 },
      };
    } catch (e) {
      if (e instanceof RagError)
        throw new ServiceUnavailableException(
          `The assistant could not complete this request (${e.code}). Try again shortly.`,
        );
      throw e;
    } finally {
      this.busy.delete(user.userId);
    }
  }
  private async generate(
    question: string,
    history: ChatContext[],
    passages: Passage[],
    summary: boolean,
    complete: boolean,
  ) {
    let answer = {
      status: "INSUFFICIENT_EVIDENCE" as
        | "ANSWERED"
        | "INSUFFICIENT_EVIDENCE"
        | "CONFLICTING_SOURCES"
        | "REFERENCE_EXCERPTS",
      statements: [] as Awaited<ReturnType<RagAi["answer"]>>["statements"],
    };
    let omittedStatements = 0;
    let reason = passages.length ? "MODEL_ABSTAINED" : "NO_RELEVANT_PASSAGES";
    if (passages.length) {
      try {
        const generated = await this.ai.answer(
          question +
            (summary && !complete
              ? " [Only excerpts are available: summarize these and do not claim all instructions are covered.]"
              : ""),
          passages,
          history,
        );
        const retained =
          summary && generated.status === "ANSWERED"
            ? generated.statements.filter((statement) => {
                try {
                  validateCitations(
                    { status: "ANSWERED", statements: [statement] },
                    passages,
                  );
                  return true;
                } catch (e) {
                  if (e instanceof RagError) return false;
                  throw e;
                }
              })
            : generated.statements;
        omittedStatements = generated.statements.length - retained.length;
        const draft = validateCitations(
          { ...generated, statements: retained },
          passages,
        );
        if (
          draft.status === "INSUFFICIENT_EVIDENCE" ||
          (await this.ai.verify(question, passages, draft, history))
        ) {
          answer = draft;
          reason =
            draft.status === "INSUFFICIENT_EVIDENCE"
              ? "MODEL_ABSTAINED"
              : omittedStatements
                ? "SUPPORTED_PARTIAL"
                : "SUPPORTED";
        } else reason = "SUPPORT_CHECK_FAILED";
      } catch (e) {
        if (e instanceof RagError) reason = e.code;
        if (
          !(
            e instanceof RagError &&
            [
              "INVALID_CITATIONS",
              "UNSUPPORTED_NUMBERS",
              "AI_INVALID_RESPONSE",
              ...(summary
                ? [
                    "AI_INCOMPLETE_RESPONSE",
                    "AI_PROVIDER_UNAVAILABLE",
                    "AI_PROVIDER_FAILED",
                    "AI_RATE_LIMITED",
                    "AI_QUOTA_EXCEEDED",
                  ]
                : []),
            ].includes(e.code)
          )
        )
          throw e;
      }
    }
    if (
      summary &&
      passages.length &&
      answer.status === "INSUFFICIENT_EVIDENCE"
    ) {
      // A mechanical quotation is not an unchecked generated summary. Keep
      // the provider/verification reason and clearly label this degraded path.
      answer = {
        status: "REFERENCE_EXCERPTS",
        statements: referenceExcerpts(passages),
      };
      omittedStatements = 0;
    }
    return { answer, reason, omittedStatements };
  }
  async ask(
    user: Principal,
    code: string,
    question: string,
    history: ChatContext[] = [],
    reserved = false,
  ) {
    const initial = await this.db.$transaction(async (tx) => {
      const c = await this.orders.context(tx, user, code);
      return { c, sources: await currentApproved(tx, c.scope) };
    });
    const empty = (status: string, message: string) => ({
      status,
      message,
      statements: [],
      sources: [],
      policy: POLICY,
      coverage: { approved: initial.sources.length, ready: 0 },
    });
    if (!initial.sources.length)
      return empty(
        "NO_APPROVED_DOCUMENTS",
        "No approved manual or SOP is available. Ask the Maintenance head to approve a reference first.",
      );
    const wording = normalizeDocumentWording(question);
    const contextual = contextualRequest(wording, history);
    const section = contextual?.kind === "section" ? contextual.topic : null;
    const summary = contextual
      ? contextual.kind !== "section"
      : summaryRequest(wording);
    const targets = contextual
      ? contextualTargets(contextual, initial.sources, history)
      : summary
        ? selectSummaryReferences(wording, initial.sources, history)
        : [];
    if ((summary || contextual) && !targets.length)
      return {
        ...empty(
          "CLARIFICATION",
          (section
            ? `Which approved reference should I check for “${section}”?`
            : contextual
              ? "Which approved reference or pair should I summarize?"
              : "Which reference should I summarize?") +
            "\n" +
            initial.sources.map((s) => `• ${s.title}`).join("\n"),
        ),
        references: this.referenceList(initial.sources),
      };
    const selectedSources = targets.length ? targets : initial.sources;
    const multiple = targets.length > 1;
    const answerQuestion = section
      ? `What does the supplied reference say about this section or topic: ${section}?`
      : contextual
        ? "Summarize what the supplied reference covers. Retain applicable draft or training qualifications."
        : question;
    if (!settings(this.config).configured)
      throw new ServiceUnavailableException(
        "Document AI is not configured on the backend.",
      );
    const key = user.userId;
    if (!reserved) this.enter(key);
    try {
      const ready = await this.db.documentRagIndex.count({
        where: {
          ...initial.c.scope,
          fileId: { in: selectedSources.map((s) => s.fileId) },
          profile: settings(this.config).profile,
          status: "READY",
        },
      });
      if (!ready && !multiple)
        return empty(
          "INDEXING_REQUIRED",
          "Approved documents are not ready for questions. Check indexing status below.",
        );
      const documentHistory = history.filter((h) => h.mode !== "GENERAL");
      const retrievalQuestion =
        section ??
        (documentHistory.length
          ? settings(this.config).retrievalMode === "keyword"
            ? `${question}\n${documentHistory.at(-1)!.question.slice(0, 300)}\n${documentHistory[0].question.slice(0, 400)}`
            : `${documentHistory[0].question.slice(0, 400)}\n${documentHistory.at(-1)!.question.slice(0, 300)}\n${question}`
          : question);
      const vector =
        summary || settings(this.config).retrievalMode === "keyword"
          ? null
          : validateVectors(
              await this.ai.embed([retrievalQuestion], "query"),
              1,
            )[0];
      const { sources, groups, currentReady } = await this.db.$transaction(
        async (tx) => {
          const c = await this.orders.context(tx, user, code);
          const approved = await currentApproved(tx, c.scope);
          if (targets.some((target) => !wasApproved(target, approved)))
            throw new ConflictException(
              "The selected reference changed. Reload and ask again.",
            );
          const sources = targets.length ? targets : approved;
          if (summary) {
            const evidence = await Promise.all(
              targets.map((target) => this.summaryEvidence(tx, target)),
            );
            let nextId = 1;
            return {
              sources,
              currentReady: evidence.filter(Boolean).length,
              groups: evidence.map((entry) => ({
                complete: entry?.complete ?? false,
                totalPages: entry?.totalPages,
                passages: (entry?.passages ?? []).map((passage) => ({
                  ...passage,
                  id: `S${nextId++}`,
                })),
              })),
            };
          }
          return {
            sources,
            currentReady: await tx.documentRagIndex.count({
              where: {
                ...c.scope,
                fileId: { in: sources.map((source) => source.fileId) },
                profile: settings(this.config).profile,
                status: "READY",
              },
            }),
            groups: [
              {
                complete: false,
                totalPages: undefined,
                passages: sources.length
                  ? await this.retrieve(tx, sources, retrievalQuestion, vector)
                  : [],
              },
            ],
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
      );
      const passages = groups.flatMap((group) => group.passages);
      const generated = await Promise.allSettled(
        groups.map((group) =>
          this.generate(
            multiple
              ? "Summarize what the supplied reference covers in one concise cited section. Retain applicable draft or training qualifications."
              : answerQuestion,
            history,
            group.passages,
            summary,
            group.complete,
          ),
        ),
      );
      const results = generated.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      const { answer, reason } = results[0];
      const statements = multiple
        ? results.flatMap(({ answer }) => {
            if (!answer.statements.length) return [];
            return [
              {
                text: answer.statements
                  .map((statement) => statement.text)
                  .join("\n\n"),
                citations: answer.statements.flatMap(
                  (statement) => statement.citations,
                ),
              },
            ];
          })
        : answer.statements;
      const status = multiple
        ? results.some(
            (result) => result.answer.status === "CONFLICTING_SOURCES",
          )
          ? "CONFLICTING_SOURCES"
          : results.some((result) => result.answer.status === "ANSWERED")
            ? "ANSWERED"
            : statements.length
              ? "REFERENCE_EXCERPTS"
              : "INDEXING_REQUIRED"
        : answer.status;
      const resultReason = multiple ? "MULTI_REFERENCE_SUMMARY" : reason;
      const omitted = results.reduce(
        (total, result) => total + result.omittedStatements,
        0,
      );
      const complete = groups.every((group) => group.complete);
      // Verify every supplied passage, including ones omitted by the model. A revoked approval invalidates the whole answer.
      await this.db.$transaction(async (tx) => {
        await this.orders.context(tx, user, code);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`documents:${initial.c.scope.orgId}:${initial.c.scope.machineId}`}))`;
        await this.orders.context(tx, user, code);
        const current = await currentApproved(tx, initial.c.scope);
        if (
          [...targets, ...passages].some(
            (source) => !wasApproved(source, current),
          )
        )
          throw new ConflictException(
            "Approved sources changed while answering. Reload and ask again.",
          );
        await tx.auditEvent.create({
          data: {
            orgId: initial.c.scope.orgId,
            actorId: user.userId,
            entityId: initial.c.scope.machineId,
            action: "DOCUMENT_AI_ANSWER",
            detail: {
              questionHash: sha256(question),
              policy: POLICY,
              profile: settings(this.config).profile,
              model: settings(this.config).answerModel,
              provider: settings(this.config).provider,
              status,
              reason: resultReason,
              omittedStatements: omitted,
              ...(multiple
                ? {
                    referenceResults: results.map((result, i) => ({
                      fileId: targets[i].fileId,
                      status: result.answer.status,
                      reason: result.reason,
                    })),
                  }
                : {}),
              retrievalScope: complete ? "FULL_INDEXED_REFERENCE" : "EXCERPTS",
              sourceChunks: passages.map((p) => p.chunkId),
              actorRole: user.role,
            },
          },
        });
      });
      const used = new Set(
        statements.flatMap((s) => s.citations.map((c) => c.sourceId)),
      );
      return {
        status,
        reason: resultReason,
        message: multiple
          ? targets
              .map((target, i) => {
                const group = groups[i];
                const result = results[i].answer.status;
                const detail = !group.passages.length
                  ? "Index not ready. No summary available."
                  : result === "REFERENCE_EXCERPTS"
                    ? "Short verbatim excerpts. No verified summary available."
                    : result === "CONFLICTING_SOURCES"
                      ? "Conflicting passages. Ask the Maintenance head to review them."
                      : group.complete
                        ? "Verified summary using all indexed text."
                        : "Verified summary using a limited selection of indexed text.";
                return `${target.title} · file revision ${target.number} — ${detail}`;
              })
              .join("\n") +
            "\nLibrary approval does not override draft or training warnings."
          : status === "REFERENCE_EXCERPTS"
            ? "I could not verify a summary. These short verbatim excerpts cover only the pages shown. Check the PDF for draft or training warnings before using any excerpt."
            : answer.status === "ANSWERED"
              ? "Answer from approved references. Check the cited passages before applying it."
              : answer.status === "CONFLICTING_SOURCES"
                ? "Approved passages conflict. Ask the Maintenance head to resolve them before acting."
                : [
                      "INVALID_CITATIONS",
                      "UNSUPPORTED_NUMBERS",
                      "AI_INVALID_RESPONSE",
                      "SUPPORT_CHECK_FAILED",
                    ].includes(reason)
                  ? "I found reference text, but could not verify a reliable answer from the generated draft. Try a more focused question or view the source PDF in the library."
                  : "I could not find enough supported information in the selected reference text. Please name the reference or ask about a specific section.",
        statements,
        ...(multiple ? { references: this.referenceList(targets) } : {}),
        sources: passages
          .filter((p) => used.has(p.id))
          .map(({ similarity, chunkId, indexId, hash, ...s }) => s),
        policy: POLICY,
        coverage: {
          ...(omitted && status === "ANSWERED"
            ? { omittedStatements: omitted }
            : {}),
          approved: sources.length,
          ready: currentReady,
          ...(summary && !multiple
            ? {
                scope:
                  complete && status !== "REFERENCE_EXCERPTS"
                    ? "FULL_INDEXED_REFERENCE"
                    : "EXCERPTS",
                referenceTitle: targets[0]?.title,
                pages: [
                  ...new Set(
                    passages
                      .filter(
                        (p) =>
                          status !== "REFERENCE_EXCERPTS" || used.has(p.id),
                      )
                      .map((p) => p.page),
                  ),
                ].sort((a, b) => a - b),
                totalPages: groups[0].totalPages,
              }
            : {}),
        },
      };
    } catch (e) {
      if (e instanceof RagError)
        throw new ServiceUnavailableException(
          `Document AI could not complete this request (${e.code}). Try again or contact your administrator.`,
        );
      throw e;
    } finally {
      if (!reserved) this.busy.delete(key);
    }
  }
}
