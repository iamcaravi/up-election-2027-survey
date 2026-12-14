import "server-only";

import { isCandidateEligibleForSurveyParty, isSpecialPartyPreferenceKey } from "./survey-eligibility";
import { getCandidateById, isElectionConstituencyActive } from "./store/structural";

export interface SubmittedSurveyAnswer {
  questionKey: string;
  optionKey?: string;
  valueText?: string;
}

interface SubmissionOption {
  id: string;
  key: string;
  isActive: boolean;
  candidateRef: string | null;
  partyId: string | null;
  party: { id: string; isActive: boolean } | null;
}

interface SubmissionQuestion {
  id: string;
  key: string;
  type: string;
  required: boolean;
  options: SubmissionOption[];
}

export interface SubmissionSurvey {
  id: string;
  electionId: string;
  constituencyId: string | null;
  status: string;
  isActive: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  questions: SubmissionQuestion[];
}

/**
 * The only two lookups submission validation needs from the store, kept in
 * the old Prisma-client shape so validateSurveySubmission itself is
 * untouched. Backed by structure files (election-constituencies.json,
 * candidates.json) — no database.
 */
export interface SurveyValidationDb {
  electionConstituency: {
    findUnique(args: {
      where: { electionId_constituencyId: { electionId: string; constituencyId: string } };
      select?: { isActive: boolean };
    }): Promise<{ isActive: boolean } | null>;
  };
  candidate: {
    findUnique(args: {
      where: { id: string };
      select?: { electionId: boolean; constituencyId: boolean; partyId: boolean; status: boolean; isActive: boolean };
    }): Promise<{
      electionId: string;
      constituencyId: string;
      partyId: string | null;
      status: string;
      isActive: boolean;
    } | null>;
  };
}

export const storeValidationDb: SurveyValidationDb = {
  electionConstituency: {
    async findUnique({ where }) {
      const active = await isElectionConstituencyActive(
        where.electionId_constituencyId.electionId,
        where.electionId_constituencyId.constituencyId
      );
      return active ? { isActive: true } : null;
    },
  },
  candidate: {
    async findUnique({ where }) {
      const c = await getCandidateById(where.id);
      if (!c) return null;
      return {
        electionId: c.electionId,
        constituencyId: c.constituencyId,
        partyId: c.partyId,
        status: c.status,
        isActive: c.isActive,
      };
    },
  },
};

export interface ResolvedSurveyAnswer {
  questionId: string;
  optionId?: string;
  valueText?: string;
}

export class SurveySubmissionValidationError extends Error {
  constructor(message: string, public readonly statusCode = 400) {
    super(message);
    this.name = "SurveySubmissionValidationError";
  }
}

const SYNTHETIC_OTHER_CANDIDATE_KEY = "other";

export async function validateSurveySubmission(
  db: SurveyValidationDb,
  survey: SubmissionSurvey,
  answers: SubmittedSurveyAnswer[],
  now = new Date()
): Promise<ResolvedSurveyAnswer[]> {
  if (!survey.isActive || survey.status !== "ACTIVE") {
    throw new SurveySubmissionValidationError("Survey is not accepting responses.", 403);
  }
  if (survey.startsAt && now < survey.startsAt) {
    throw new SurveySubmissionValidationError("Survey has not started yet.", 403);
  }
  if (survey.endsAt && now > survey.endsAt) {
    throw new SurveySubmissionValidationError("Survey has closed.", 403);
  }
  if (!survey.constituencyId) {
    throw new SurveySubmissionValidationError("Survey has no constituency context.");
  }

  const membership = await db.electionConstituency.findUnique({
    where: {
      electionId_constituencyId: {
        electionId: survey.electionId,
        constituencyId: survey.constituencyId,
      },
    },
    select: { isActive: true },
  });
  if (!membership?.isActive) {
    throw new SurveySubmissionValidationError("Survey constituency is not active for this election.");
  }

  const questionsByKey = new Map(survey.questions.map((question) => [question.key, question]));
  // MULTIPLE_CHOICE questions (currently just top_issue — "select all that
  // apply") are allowed to appear more than once in the submitted answers
  // array, one entry per selected option; every other question type still
  // requires exactly one answer.
  const answersByQuestionKey = new Map<string, SubmittedSurveyAnswer[]>();
  for (const answer of answers) {
    const question = questionsByKey.get(answer.questionKey);
    if (!question) {
      throw new SurveySubmissionValidationError(`Unknown question: ${answer.questionKey}`);
    }
    const existing = answersByQuestionKey.get(answer.questionKey);
    if (existing) {
      if (question.type !== "MULTIPLE_CHOICE") {
        throw new SurveySubmissionValidationError(`Duplicate answer: ${answer.questionKey}`);
      }
      existing.push(answer);
    } else {
      answersByQuestionKey.set(answer.questionKey, [answer]);
    }
  }
  const seenKeys = new Set(answersByQuestionKey.keys());

  const resolved: ResolvedSurveyAnswer[] = [];
  const resolvedOptions = new Map<string, SubmissionOption>();
  for (const [key, groupedAnswers] of answersByQuestionKey) {
    const question = questionsByKey.get(key)!;
    if (question.type === "SINGLE_CHOICE") {
      const answer = groupedAnswers[0];
      if (!answer.optionKey || answer.valueText !== undefined) {
        throw new SurveySubmissionValidationError(`Choice question ${question.key} requires an option.`);
      }
      const option = question.options.find((candidate) => candidate.key === answer.optionKey && candidate.isActive);
      if (!option) {
        throw new SurveySubmissionValidationError(`Invalid option for ${question.key}`);
      }
      resolved.push({ questionId: question.id, optionId: option.id });
      resolvedOptions.set(question.key, option);
    } else if (question.type === "MULTIPLE_CHOICE") {
      const seenOptionKeys = new Set<string>();
      for (const answer of groupedAnswers) {
        if (!answer.optionKey || answer.valueText !== undefined) {
          throw new SurveySubmissionValidationError(`Choice question ${question.key} requires an option.`);
        }
        if (seenOptionKeys.has(answer.optionKey)) continue; // ignore an accidental repeat of the same option
        const option = question.options.find((candidate) => candidate.key === answer.optionKey && candidate.isActive);
        if (!option) {
          throw new SurveySubmissionValidationError(`Invalid option for ${question.key}`);
        }
        seenOptionKeys.add(answer.optionKey);
        resolved.push({ questionId: question.id, optionId: option.id });
      }
    } else if (question.type === "TEXT") {
      const answer = groupedAnswers[0];
      if (answer.optionKey !== undefined || !answer.valueText?.trim()) {
        throw new SurveySubmissionValidationError(`Text question ${question.key} requires text.`);
      }
      resolved.push({ questionId: question.id, valueText: answer.valueText.trim().slice(0, 500) });
    } else {
      throw new SurveySubmissionValidationError(`Unsupported question type: ${question.type}`);
    }
  }

  for (const question of survey.questions) {
    // The public survey no longer asks candidate_choice. Older production
    // survey rows may still have that question marked required, so it must
    // not block otherwise valid public submissions.
    if (question.key === "candidate_choice") continue;
    if (question.required && !seenKeys.has(question.key)) {
      throw new SurveySubmissionValidationError(`Missing required answer: ${question.key}`);
    }
  }

  const partyQuestion = questionsByKey.get("party_preference");
  const selectedPartyOption = resolvedOptions.get("party_preference");
  if (!partyQuestion || !selectedPartyOption) {
    throw new SurveySubmissionValidationError("Exactly one party preference is required.");
  }

  const isSpecialParty = isSpecialPartyPreferenceKey(selectedPartyOption.key);
  if (selectedPartyOption.partyId) {
    if (!selectedPartyOption.party || selectedPartyOption.party.id !== selectedPartyOption.partyId || !selectedPartyOption.party.isActive) {
      throw new SurveySubmissionValidationError("Selected party is not active.");
    }
  } else if (!isSpecialParty) {
    throw new SurveySubmissionValidationError("Selected party option is not linked to a party.");
  }

  // The public survey flow no longer presents a "candidate_choice" step (the
  // product now asks only party/issue/age/gender/religion — 5 steps total),
  // so a submission with no candidate_choice answer is the normal case even
  // when the selected party does have eligible candidates. If a caller does
  // still submit one (e.g. an older client, or an admin preview), it is
  // still validated for consistency — it just is never required.
  const selectedCandidateOption = resolvedOptions.get("candidate_choice");
  if (isSpecialParty) {
    if (selectedCandidateOption) {
      throw new SurveySubmissionValidationError("Candidate preference is not allowed for this party option.");
    }
    return resolved;
  }

  if (!selectedCandidateOption) {
    return resolved;
  }

  const selectedPartyId = selectedPartyOption.partyId!;
  const isSyntheticOther =
    selectedCandidateOption.key === SYNTHETIC_OTHER_CANDIDATE_KEY &&
    selectedCandidateOption.candidateRef === null &&
    selectedCandidateOption.partyId === null;
  if (isSyntheticOther) return resolved;
  if (!selectedCandidateOption.candidateRef) {
    throw new SurveySubmissionValidationError("Candidate option is not linked to a candidate.");
  }

  const candidate = await db.candidate.findUnique({
    where: { id: selectedCandidateOption.candidateRef },
    select: { electionId: true, constituencyId: true, partyId: true, status: true, isActive: true },
  });
  if (
    !candidate ||
    selectedCandidateOption.partyId !== selectedPartyId ||
    !isCandidateEligibleForSurveyParty(survey.electionId, survey.constituencyId, selectedPartyId, candidate)
  ) {
    throw new SurveySubmissionValidationError("Candidate is not eligible for the selected party and survey.");
  }

  return resolved;
}
