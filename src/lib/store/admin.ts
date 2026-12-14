// Admin store — admin users, audit log and moderation flags.
// These live in the PRIVATE data repo only (`admin/*.json`); they are never
// served to the public. Admin pages/routes still run on Prisma in this
// phase — this module backs the writes the PUBLIC paths need (the submit
// route creates a moderation flag for FLAGGED/REJECTED responses) and is
// the store the admin migration (phase 2) will build on.
// Passwords are bcrypt hashes only, never plaintext.

import "server-only";

import { randomUUID } from "node:crypto";
import { readJsonFile, writeJsonFile } from "../ghdb";
import type { AdminUserRecord, AuditLogRecord, ModerationFlagRecord } from "./types";

const ADMIN_USERS_PATH = "admin/users.json";
const AUDIT_LOG_PATH = "admin/audit-log.json";
const MODERATION_FLAGS_PATH = "admin/moderation-flags.json";

export async function getAdminUsers(): Promise<AdminUserRecord[]> {
  return (await readJsonFile<AdminUserRecord[]>(ADMIN_USERS_PATH)) ?? [];
}

export async function getAdminUserByEmail(email: string): Promise<AdminUserRecord | null> {
  const users = await getAdminUsers();
  return users.find((u) => u.email.toLowerCase() === email.toLowerCase()) ?? null;
}

export async function getModerationFlags(): Promise<ModerationFlagRecord[]> {
  return (await readJsonFile<ModerationFlagRecord[]>(MODERATION_FLAGS_PATH)) ?? [];
}

/** Creates a moderation flag for a response (public submit path). */
export async function createModerationFlag(input: {
  responseId: string;
  reason: string;
  severity: "LOW" | "MEDIUM" | "HIGH";
}): Promise<ModerationFlagRecord> {
  const flags = await getModerationFlags();
  const flag: ModerationFlagRecord = {
    id: randomUUID(),
    responseId: input.responseId,
    reason: input.reason,
    severity: input.severity,
    status: "OPEN",
    createdAt: new Date().toISOString(),
  };
  flags.push(flag);
  await writeJsonFile(MODERATION_FLAGS_PATH, flags, `moderation: flag response ${input.responseId}`);
  return flag;
}

export async function getAuditLog(): Promise<AuditLogRecord[]> {
  return (await readJsonFile<AuditLogRecord[]>(AUDIT_LOG_PATH)) ?? [];
}

/** Appends one audit entry (admin actions, phase 2). */
export async function appendAuditLog(entry: Omit<AuditLogRecord, "id" | "createdAt">): Promise<AuditLogRecord> {
  const log = await getAuditLog();
  const record: AuditLogRecord = { ...entry, id: randomUUID(), createdAt: new Date().toISOString() };
  log.push(record);
  // Keep the file bounded — the audit log is append-only history, not a
  // live query surface; old entries are pruned to the newest 5,000.
  const trimmed = log.slice(-5000);
  await writeJsonFile(AUDIT_LOG_PATH, trimmed, `audit: ${entry.action}`);
  return record;
}
