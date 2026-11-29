import type { ChatContext } from "./policy";
import type { Approved } from "./store";
export const normalizeDocumentWording = (q: string) =>
  q
    .replace(/\bmaual(s?)\b/gi, "manual$1")
    .replace(/\brefercne(s?)\b/gi, "reference$1")
    .replace(/\b(?:summery|sumary)\b/gi, "summary");

const coverageRequest = (q: string) =>
  /^what (?:does|do) (?:the (?:[\p{L}\p{N}-]+ ){0,8}(?:sops?|manuals?|references?|documents?)|this (?:sop|manual|reference|document)) (?:cover|include|contain|say)[?.!\s]*$/iu.test(
    q,
  );

export const summaryRequest = (q: string) =>
  /summar|all\s+(?:the\s+)?(?:instructions?|steps|checks)|entire|full\s+(?:sop|manual|reference|document)|what is mentioned|overview|explain (?:that|it)|simplify (?:that|it)|make (?:that|it) (?:shorter|simpler)/i.test(
    q,
  ) ||
  coverageRequest(q) ||
  /\b(?:show|list|review|explain|what is)\s+(?:the |this |full |complete )?checklist\b/i.test(
    q,
  ) ||
  /\b(?:mention|list|show|provide|give)\b.{0,60}\binstruct(?:ion|on)/i.test(q);
export const explicitDocumentSummary = (q: string) =>
  summaryRequest(normalizeDocumentWording(q)) &&
  /\b(?:sops?|manuals?|mauals?|references?|refercnes?|documents?|checklist)\b/i.test(
    q,
  ) &&
  !/^(?:write|create|draft|compose)\b|\b(?:definition|in general|general concept)\b/i.test(
    q,
  );
export const catalogRequest = (q: string) =>
  !explicitDocumentSummary(q) &&
  (/^(?:what|which) (?:approved |current |uploaded )?(?:sops?|manuals?|mauals?|references?|documents?)(?: (?:or|and) (?:sops?|manuals?|mauals?|references?|documents?))? (?:(?:do (?:you|u|we) |can I )?(?:have|access)|are (?:currently )?(?:available|uploaded|approved))(?: (?:right now|currently|here|in (?:your context|the library)))*[?.!\s]*$/i.test(
    q,
  ) ||
    /^(?:list|show)(?: me)?(?: all| the| available| uploaded| approved| current| our)*\s+(?:sops?|manuals?|references?|documents?)\s*[?.!]*$/i.test(
      normalizeDocumentWording(q),
    ));

const bothReferences = (q: string) =>
  /\b(?:both|botht|boht)\s+(?:the\s+)?(?:sops?|manuals?|references?|documents?)\b/i.test(
    q,
  );

export function selectSummaryReferences(
  question: string,
  sources: Approved[],
  history: ChatContext[],
): Approved[] {
  if (
    bothReferences(question) ||
    /^what do the (?:approved |uploaded |current )?(?:sops|manuals|references|documents) (?:cover|include|contain|say)[?.!\s]*$/i.test(
      question,
    )
  ) {
    const previous = history.at(-1);
    if (previous?.mode === "DOCUMENTS")
      return displayedReferences(sources, history, 2) ?? [];
    return sources.length === 2 ? sources : [];
  }
  const clauses = question.split(/\s+(?:and|as well as)\s+/i);
  if (clauses.length === 2) {
    const pair = clauses.map((clause) => selectReference(clause, sources, []));
    if (pair[0] && pair[1] && pair[0] !== pair[1]) return [pair[0], pair[1]];
  }
  const single = selectReference(question, sources, history);
  return single ? [single] : [];
}

export function selectReference(
  q: string,
  sources: Approved[],
  history: ChatContext[],
) {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const question = norm(q);
  const named = sources.filter(
    (s) =>
      question.includes(norm(s.title)) || question.includes(norm(s.filename)),
  );
  if (named.length === 1) return named[0];
  if (named.length > 1) return null;
  if (/\b(?:its|that (?:sop|manual|reference|document))\b/i.test(q))
    return displayedReferences(sources, history, 1)?.[0] ?? null;
  const words = new Set(question.split(" "));
  const distinctive = sources.filter((s) =>
    norm(s.title)
      .split(" ")
      .some(
        (w) =>
          w.length > 2 &&
          ![
            "test",
            "sop",
            "manual",
            "reference",
            "document",
            "training",
            "instructions",
            "checklist",
            "guide",
            "procedure",
            "maintenance",
            "inspection",
            "approved",
            "the",
            "and",
          ].includes(w) &&
          words.has(w),
      ),
  );
  if (distinctive.length === 1) return distinctive[0];
  if (distinctive.length > 1) return null;

  if (
    /\b(?:all|both|every|other|another)\s+(?:the\s+)?(?:sops?|manuals?|references?|documents?)\b/i.test(
      q,
    )
  )
    return null;
  if (sources.length === 1) return sources[0];
  const [related] = displayedReferences(sources, history, 1) ?? [];
  if (related) return related;
  return null;
}

// Whole-message matches only: a greeting followed by a question still needs the model.
export function immediateConversation(question: string): string | null {
  const q = question.trim();
  if (
    /^(?:h+i+|hello+|hey+|good (?:morning|afternoon|evening))[.!?\s]*$/i.test(q)
  )
    return "Hi! How can I help? Ask a general question or tell me which SOP or manual you want to explore.";
  if (
    /^(?:thanks|thank you|thanks a lot|thank you very much)[.!?\s]*$/i.test(q)
  )
    return "You're welcome!";
  return null;
}
export function documentFollowup(question: string, history: ChatContext[]) {
  return (
    history.at(-1)?.mode === "DOCUMENTS" &&
    (/^(?:explain|simplify|make) (?:that|it)\b/i.test(question) ||
      /^(?:continue|go on|tell me more|what (?:next|else)|(?:show|list|give me) (?:the )?(?:steps|checklist))[.!?\s]*$/i.test(
        question,
      ))
  );
}

function displayedReferences(
  sources: Approved[],
  history: ChatContext[],
  count?: number,
) {
  const previous = history.at(-1);
  const ids = previous?.referenceIds ?? [];
  if (
    previous?.mode !== "DOCUMENTS" ||
    !ids.length ||
    (count !== undefined && ids.length !== count)
  )
    return null;
  const displayed = ids.map((id) =>
    sources.find(
      (source) =>
        source.documentId === id &&
        (!previous.referenceApprovals ||
          previous.referenceApprovals[id] === source.approvalId),
    ),
  );
  return displayed.every((source) => source !== undefined) ? displayed : null;
}

export function contextualRequest(question: string, history: ChatContext[]) {
  if (history.at(-1)?.mode !== "DOCUMENTS") return null;
  const ordinal =
    /^(?:(?:what|how) about|(?:tell me|read|summari[sz]e|explain)(?: about)?) (?:the )?(first|second|third|1st|2nd|3rd|last) (?:one|sop|manual|reference|document)[?.!\s]*$/i.exec(
      question,
    );
  if (ordinal) {
    const position = ["first", "second", "third"].indexOf(
      ordinal[1].toLowerCase(),
    );
    return {
      kind: "ordinal" as const,
      position:
        position >= 0
          ? position
          : /^last$/i.test(ordinal[1])
            ? -1
            : parseInt(ordinal[1], 10) - 1,
    };
  }
  const coverage =
    /^(?:what (?:do|does) (these|those|they|this|that|it) (?:cover|include|contain|say)|(?:summari[sz]e|explain|give me an overview of) (these|those|them|this|that|it))[?.!\s]*$/i.exec(
      question,
    );
  if (coverage)
    return {
      kind: "coverage" as const,
      plural: /^(?:these|those|they|them)$/i.test(coverage[1] ?? coverage[2]),
    };
  const section =
    /^(?:(?:what|how) about|(?:explain|summari[sz]e|show me|tell me about)) (?:the )?(.{1,100}?) section[?.!\s]*$|^(?:what does (?:it|that document) say about|(?:what about|explain|summari[sz]e|show me|tell me about) (?:the )?section (?:on|about)) (.{1,100}?)[?.!\s]*$/i.exec(
      question,
    );
  if (section)
    return { kind: "section" as const, topic: section[1] ?? section[2] };
  return null;
}

export function contextualTargets(
  request: NonNullable<ReturnType<typeof contextualRequest>>,
  sources: Approved[],
  history: ChatContext[],
): Approved[] {
  const displayed = displayedReferences(sources, history);
  if (!displayed) return [];
  if (request.kind === "ordinal") {
    if (!history.at(-1)?.orderedReferences) return [];
    const target = displayed.at(request.position);
    return target ? [target] : [];
  }
  if (request.kind === "coverage" && request.plural)
    return displayed.length === 2 ? displayed : [];
  return displayed.length === 1 ? displayed : [];
}
