import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { saltedHash, getClientIp } from "@/lib/hash";
import { isRateLimited } from "@/lib/rate-limit";
import {
  SurveySubmissionValidationError,
  storeValidationDb,
  validateSurveySubmission,
} from "@/lib/survey-response-validation";
import { getSurveyById } from "@/lib/store/structural";
import {
  countRecentResponses,
  createResponse,
  findRecentDuplicate,
} from "@/lib/store/responses";
import { createModerationFlag } from "@/lib/store/admin";
import { REAL_DATA_SOURCE } from "@/lib/synthetic-data";

const answerSchema = z.object({
  questionKey: z.string().min(1),
  optionKey: z.string().min(1).optional(),
  valueText: z.string().max(500).optional(),
});

const bodySchema = z.object({
  answers: z.array(answerSchema).min(1).max(20),
  fingerprint: z.string().min(8).max(200),
});

async function postSurveyResponse(req: NextRequest, { params }: { params: Promise<{ surveyId: string }> }) {
  const { surveyId } = await params;

  const survey = await getSurveyById(surveyId);
  if (!survey) {
    return NextResponse.json({ error: "Survey not found." }, { status: 404 });
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid submission." }, { status: 400 });
  }
  const { answers, fingerprint } = parsed.data;

  const ip = getClientIp(req.headers);
  const ipHash = saltedHash(ip);
  const fingerprintHash = saltedHash(fingerprint);

  // --- Anti-abuse: rate limiting -------------------------------------------------
  if (isRateLimited(`ip:${ipHash}`, 20, 60 * 1000)) {
    return NextResponse.json({ error: "Too many requests. Please slow down." }, { status: 429 });
  }
  if (isRateLimited(`fp:${fingerprintHash}`, 5, 60 * 1000)) {
    return NextResponse.json({ error: "Too many requests. Please slow down." }, { status: 429 });
  }

  // The MLA question is part of the survey template by construction, so no
  // sync step is needed here (the old ensureMlaSatisfactionQuestion
  // write-on-read is gone).
  let resolvedAnswers;
  try {
    resolvedAnswers = await validateSurveySubmission(
      storeValidationDb,
      {
        ...survey,
        startsAt: survey.startsAt ? new Date(survey.startsAt) : null,
        endsAt: survey.endsAt ? new Date(survey.endsAt) : null,
      },
      answers
    );
  } catch (error) {
    if (error instanceof SurveySubmissionValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    throw error;
  }

  // --- Duplicate detection: one response per fingerprint per survey per 24h ------
  const recentDuplicate = await findRecentDuplicate(surveyId, fingerprintHash, 24 * 60 * 60 * 1000);

  // --- Burst detection: same IP / device submitting high volume quickly ----------
  // Indian mobile carriers (Jio, Airtel) route large populations through shared
  // CGNAT public IPs. To avoid false-positive flagging of distinct mobile users on
  // the same cell tower while preserving automated burst protection, we evaluate:
  // 1. Same IP + same device fingerprint submitting repeatedly (>5 in 10m) -> FLAGGED
  // 2. Heavy automated network flood (>60 responses from single IP in 10m) -> FLAGGED
  const tenMinutesMs = 10 * 60 * 1000;
  const recentFromIp = await countRecentResponses({ ipHash, sinceMs: tenMinutesMs });
  const recentFromIpAndDevice = await countRecentResponses({ ipHash, fingerprint: fingerprintHash, sinceMs: tenMinutesMs });

  let status: "VALID" | "FLAGGED" | "REJECTED" = "VALID";
  let flagReason: string | null = null;
  if (recentDuplicate) {
    status = "REJECTED";
    flagReason = "Duplicate submission from the same device within 24 hours.";
  } else if (recentFromIpAndDevice > 5) {
    status = "FLAGGED";
    flagReason = "Unusually high submission volume from this device in a short window.";
  } else if (recentFromIp > 60) {
    status = "FLAGGED";
    flagReason = "Unusually high submission volume from this network in a short window.";
  }

  // Denormalize the resolved answers back to questionKey -> option keys.
  // (TEXT answers have no option key; the standard template has no TEXT
  // questions, but if one ever appears its text is preserved verbatim
  // under a `text:` marker that aggregators skip as an unknown option.)
  const optionById = new Map<string, { questionKey: string; optionKey: string }>();
  for (const question of survey.questions) {
    for (const option of question.options) {
      optionById.set(option.id, { questionKey: question.key, optionKey: option.key });
    }
  }
  const questionById = new Map(survey.questions.map((q) => [q.id, q.key]));
  const denormalized: Record<string, string[]> = {};
  for (const resolved of resolvedAnswers) {
    const questionKey = questionById.get(resolved.questionId);
    if (!questionKey) continue;
    const list = (denormalized[questionKey] ??= []);
    if (resolved.optionId) {
      const option = optionById.get(resolved.optionId);
      if (option) list.push(option.optionKey);
    } else if (resolved.valueText) {
      list.push(`text:${resolved.valueText}`);
    }
  }

  const created = await createResponse({
    surveyId,
    constituencyId: survey.constituencyId!,
    status,
    dataSource: REAL_DATA_SOURCE,
    ipHash,
    fingerprint: fingerprintHash,
    flagReason: flagReason ?? null,
    answers: denormalized,
  });

  if (status !== "VALID") {
    // The response is already stored; a flag-write failure must not fail
    // the submission, so log it instead of throwing.
    try {
      await createModerationFlag({
        responseId: created.id,
        reason: flagReason ?? "Flagged by automated checks.",
        severity: status === "REJECTED" ? "HIGH" : "MEDIUM",
      });
    } catch (error) {
      console.error("Failed to write moderation flag for response", created.id, error);
    }
  }

  return NextResponse.json({
    ok: status === "VALID",
    status,
    message:
      status === "VALID"
        ? "Response recorded."
        : status === "REJECTED"
          ? "This response could not be counted (duplicate detected)."
          : "Response recorded but flagged for review.",
  });
}


export async function POST(
  req: NextRequest,
  context: { params: Promise<{ surveyId: string }> }
) {
  try {
    return await postSurveyResponse(req, context);
  } catch (error) {
    console.error("Survey response submission failed:", error);
    return NextResponse.json(
      { error: "सर्वे जमा नहीं हो सका। कृपया थोड़ी देर बाद फिर कोशिश करें।" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
