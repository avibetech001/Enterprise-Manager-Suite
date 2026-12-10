import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import crypto from "node:crypto";
import { and, desc, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import {
  db,
  chatMessagesTable,
  chatTeamsTable,
  chatTeamMembersTable,
  clientMaterialsTable,
  directChatMessagesTable,
  departmentsTable,
  employmentInfoTable,
  attendanceCodesTable,
  attendanceRecordsTable,
  attendanceSettingsTable,
  chatConversationsTable,
  chatConversationParticipantsTable,
  companiesTable,
  companyHolidaysTable,
  companyPostsTable,
  employeeProfilesTable,
  fundRequestsTable,
  invoicesTable,
  leaveRequestsTable,
  projectDeliverablesTable,
  projectMembersTable,
  projectsTable,
  requisitionsTable,
  workReportsTable,
  usersTable,
  employeeQueriesTable,
} from "@workspace/db";
import {
  ChangeMyPasswordBody,
  CheckInBody,
  CheckInResponse,
  CheckOutBody,
  CheckOutResponse,
  GetAttendanceSettingsResponse,
  UpdateAttendanceSettingsBody,
  UpdateAttendanceSettingsResponse,
  UpdateMyProjectProgressBody,
  UpdateMyProjectProgressResponse,
  CreateFundRequestBody,
  CreateFundRequestResponse,
  CreateLeaveRequestBody,
  CreateLeaveRequestResponse,
  CreatePostBody,
  CreatePostResponse,
  CreateMyProjectBody,
  CreateMyProjectResponse,
  CreateProjectBody,
  CreateProjectResponse,
  CreateRequisitionBody,
  CreateRequisitionResponse,
  GetAttendanceCodeResponse,
  GetMyLeaveBalanceResponse,
  ListQueriesResponse,
  ListMyQueriesResponse,
  SubmitMyProjectBody,
  SubmitMyProjectResponse,
  DeleteMyProjectSubmissionResponse,
  CreateQueryBody,
  CreateQueryResponse,
  GetEmployeeOverviewResponse,
  GetMySummaryResponse,
  GetPendingCountsResponse,
  ListAttendanceRecordsResponse,
  ListFundRequestsResponse,
  ListInvoicesResponse,
  CreateInvoiceBody,
  CreateInvoiceResponse,
  UpdateInvoiceBody,
  UpdateInvoiceResponse,
  UpdateInvoiceStatusBody,
  UpdateInvoiceStatusResponse,
  RecordInvoicePaymentBody,
  RecordInvoicePaymentResponse,
  SendInvoiceReceiptResponse,
  ListLeaveRequestsResponse,
  ListMyAttendanceResponse,
  ListMyFundRequestsResponse,
  ListMyLeaveRequestsResponse,
  ListMyProjectsResponse,
  ListMyRequisitionsResponse,
  ListMyWorkReportsResponse,
  ListWorkReportsResponse,
  CreateWorkReportBody,
  CreateWorkReportResponse,
  ListPostsResponse,
  ListProjectsResponse,
  ListRequisitionsResponse,
  ReviewFundRequestBody,
  ReviewFundRequestResponse,
  ReviewProjectBody,
  ReviewProjectResponse,
  ReviewLeaveRequestBody,
  ReviewLeaveRequestResponse,
  ReviewRequisitionBody,
  ReviewRequisitionResponse,
  UpdatePostBody,
  UpdatePostResponse,
  UpdateProjectBody,
  UpdateProjectResponse,
} from "@workspace/api-zod";
import {
  hashPassword,
  hasPermission,
  requireAuth,
  requireManagementPermission,
  requireRole,
  verifyPassword,
} from "../lib/auth";
import { notify } from "../lib/notify";
import { ObjectStorageService } from "../lib/objectStorage";
import { canonicalPrivatePair, findOrCreatePrivateConversation } from "../lib/chatAccess";
import { sendQueryIssuedEmail } from "../lib/email";

const router: IRouter = Router();
const postObjectStorage = new ObjectStorageService();

function requireEmployee(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.currentUser) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  if (req.currentUser.role !== "employee") {
    res.status(403).json({ error: "Employee account required" });
    return;
  }
  next();
}

async function reportTeamAssignment(
  userId: number,
  companyId: number,
  requestedTeamId?: number,
): Promise<{
  departmentId: number | null;
  teamId: number | null;
  teamName: string | null;
} | null> {
  if (requestedTeamId !== undefined) {
    const [team] = await db
      .select({ id: chatTeamsTable.id, name: chatTeamsTable.name })
      .from(chatTeamsTable)
      .innerJoin(
        chatTeamMembersTable,
        eq(chatTeamMembersTable.teamId, chatTeamsTable.id),
      )
      .innerJoin(usersTable, eq(usersTable.id, chatTeamMembersTable.userId))
      .where(
        and(
          eq(chatTeamsTable.id, requestedTeamId),
          eq(chatTeamsTable.companyId, companyId),
          eq(chatTeamsTable.teamLeadUserId, userId),
          eq(chatTeamMembersTable.userId, userId),
          eq(usersTable.role, "employee"),
          eq(usersTable.status, "active"),
          eq(usersTable.archived, false),
        ),
      );
    return team
      ? { departmentId: null, teamId: team.id, teamName: team.name }
      : null;
  }

  const [department] = await db
    .select({ id: departmentsTable.id })
    .from(departmentsTable)
    .innerJoin(
      employmentInfoTable,
      eq(employmentInfoTable.departmentId, departmentsTable.id),
    )
    .where(
      and(
        eq(departmentsTable.companyId, companyId),
        eq(departmentsTable.teamLeadUserId, userId),
        eq(employmentInfoTable.userId, userId),
      ),
    );
  return department
    ? { departmentId: department.id, teamId: null, teamName: null }
    : null;
}

// All attendance day/time decisions use one explicit company timezone so
// forDate, weekday selection, and late/early checks can never disagree
// (the server itself runs in UTC).
const COMPANY_TZ = "Africa/Lagos";

function tzParts(): { date: string; weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: COMPANY_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: weekdayNames.indexOf(get("weekday")),
    minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")),
  };
}

function today(): string {
  return tzParts().date;
}

// Strict calendar validation: reject overflow dates like 2024-02-31,
// which `new Date(...)` would silently roll into March.
function isValidDateStr(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Count working days only — Saturdays, Sundays, and company public holidays
// do not use up leave.
function workingDaysBetween(
  start: string,
  end: string,
  holidays: ReadonlySet<string> = new Set(),
): number {
  const startMs = new Date(`${start}T00:00:00Z`).getTime();
  const endMs = new Date(`${end}T00:00:00Z`).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
    return NaN;
  }
  let count = 0;
  for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
    const d = new Date(ms);
    const dow = d.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (holidays.has(d.toISOString().slice(0, 10))) continue;
    count++;
  }
  return count;
}

// Company public holiday dates (YYYY-MM-DD) for leave-day calculations.
async function companyHolidaySet(companyId: number): Promise<Set<string>> {
  const rows = await db
    .select({ date: companyHolidaysTable.date })
    .from(companyHolidaysTable)
    .where(eq(companyHolidaysTable.companyId, companyId));
  return new Set(rows.map((r) => r.date));
}

// True when today's COMPANY_TZ date is a company public holiday.
async function isHolidayToday(companyId: number): Promise<boolean> {
  return (await companyHolidaySet(companyId)).has(today());
}

async function leaveBalance(
  companyId: number,
  userId: number,
): Promise<{ allocation: number; used: number; remaining: number }> {
  const [company] = await db
    .select()
    .from(companiesTable)
    .where(eq(companiesTable.id, companyId));
  const allocation = company?.annualLeaveDays ?? 20;
  const year = new Date().getFullYear();
  const rows = await db
    .select()
    .from(leaveRequestsTable)
    .where(
      and(
        eq(leaveRequestsTable.userId, userId),
        eq(leaveRequestsTable.status, "approved"),
        gte(leaveRequestsTable.startDate, `${year}-01-01`),
      ),
    );
  const used = rows
    .filter((r) => r.type !== "unpaid")
    .reduce((acc, r) => acc + r.days, 0);
  return { allocation, used, remaining: Math.max(0, allocation - used) };
}

async function loadProjects(companyId: number, onlyUserId?: number) {
  let projects = await db
    .select()
    .from(projectsTable)
    .where(eq(projectsTable.companyId, companyId))
    .orderBy(desc(projectsTable.createdAt));
  const ids = projects.map((p) => p.id);
  const members = ids.length
    ? await db
        .select({
          projectId: projectMembersTable.projectId,
          userId: projectMembersTable.userId,
          fullName: usersTable.fullName,
        })
        .from(projectMembersTable)
        .innerJoin(usersTable, eq(projectMembersTable.userId, usersTable.id))
        .where(
          and(
            inArray(projectMembersTable.projectId, ids),
            eq(usersTable.companyId, companyId),
          ),
        )
    : [];
  const deliverables = ids.length
    ? await db
        .select()
        .from(projectDeliverablesTable)
        .where(inArray(projectDeliverablesTable.projectId, ids))
    : [];
  if (onlyUserId !== undefined) {
    const mine = new Set(
      members.filter((m) => m.userId === onlyUserId).map((m) => m.projectId),
    );
    projects = projects.filter(
      (p) => mine.has(p.id) || p.leadUserId === onlyUserId,
    );
  }
  const leadIds = [
    ...new Set(projects.map((p) => p.leadUserId).filter((v): v is number => v !== null)),
  ];
  const leads = leadIds.length
    ? await db
        .select({ id: usersTable.id, fullName: usersTable.fullName })
        .from(usersTable)
        .where(
          and(inArray(usersTable.id, leadIds), eq(usersTable.companyId, companyId)),
        )
    : [];
  const leadNameById = new Map(leads.map((l) => [l.id, l.fullName]));
  return projects.map((p) => ({
    ...p,
    leadName: p.leadUserId != null ? (leadNameById.get(p.leadUserId) ?? null) : null,
    members: members
      .filter((m) => m.projectId === p.id)
      .map(({ userId, fullName }) => ({ userId, fullName })),
    deliverables: deliverables.filter((d) => d.projectId === p.id),
  }));
}

function requireProjectManagementAccess() {
  return async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const me = req.currentUser;
    if (!me) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    const canManageAll =
      (me.role === "super_admin" || me.role === "hr") &&
      hasPermission(me, "manage_projects");
    if (canManageAll) {
      next();
      return;
    }
    if (me.role !== "employee" || !me.canCreateProjects) {
      res.status(403).json({ error: "Not permitted" });
      return;
    }
    const rawId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const projectId = Number(rawId);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      res.status(400).json({ error: "Invalid project." });
      return;
    }
    const [project] = await db
      .select({ id: projectsTable.id, leadUserId: projectsTable.leadUserId })
      .from(projectsTable)
      .where(
        and(
          eq(projectsTable.id, projectId),
          eq(projectsTable.companyId, me.companyId),
        ),
      );
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    if (project.leadUserId !== me.id) {
      res.status(403).json({
        error: "You can only manage projects where you are the project lead.",
      });
      return;
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// Self-service: summary + change password
// ---------------------------------------------------------------------------

router.get(
  "/me/summary",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
  const [attendanceRows, balance, projects, funds, reqs, announcementRows] =
      await Promise.all([
        db
          .select()
          .from(attendanceRecordsTable)
          .where(
            and(
              eq(attendanceRecordsTable.userId, me.id),
              eq(attendanceRecordsTable.forDate, today()),
            ),
          ),
        leaveBalance(me.companyId, me.id),
        loadProjects(me.companyId, me.id),
        db
          .select()
          .from(fundRequestsTable)
          .where(
            and(
              eq(fundRequestsTable.userId, me.id),
              eq(fundRequestsTable.status, "pending"),
            ),
          ),
        db
          .select()
          .from(requisitionsTable)
          .where(
            and(
              eq(requisitionsTable.userId, me.id),
              eq(requisitionsTable.status, "pending"),
            ),
          ),
        db
          .select({
            post: companyPostsTable,
            createdByName: usersTable.fullName,
          })
          .from(companyPostsTable)
          .leftJoin(usersTable, eq(usersTable.id, companyPostsTable.createdBy))
          .where(
            and(
              eq(companyPostsTable.companyId, me.companyId),
              eq(companyPostsTable.kind, "announcement"),
            ),
          )
          .orderBy(desc(companyPostsTable.createdAt))
          .limit(5),
      ]);
    res.json(
      GetMySummaryResponse.parse({
        attendanceToday: attendanceRows[0] ?? null,
        leaveBalance: balance,
        // Count every project the employee is on that isn't finished
        // (planning, active, on_hold) so the dashboard reflects real workload.
        activeProjects: projects.filter((p) => p.status !== "completed").length,
        pendingFundRequests: funds.length,
        pendingRequisitions: reqs.length,
        announcements: announcementRows.map(({ post, createdByName }) => ({
          ...post,
          createdByName,
        })),
      }),
    );
  },
);

router.post(
  "/me/change-password",
  requireAuth,
  async (req, res): Promise<void> => {
    const parsed = ChangeMyPasswordBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "New password must be at least 8 characters." });
      return;
    }
    const { currentPassword, newPassword, confirmPassword } = parsed.data;
    if (newPassword !== confirmPassword) {
      res.status(400).json({ error: "Passwords do not match." });
      return;
    }
    const me = req.currentUser!;
    if (!me.passwordHash || !(await verifyPassword(currentPassword, me.passwordHash))) {
      res.status(400).json({ error: "Current password is incorrect." });
      return;
    }
    await db
      .update(usersTable)
      .set({ passwordHash: await hashPassword(newPassword) })
      .where(eq(usersTable.id, me.id));
    res.status(204).end();
  },
);

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

router.get(
  "/attendance/code",
  requireAuth,
  requireManagementPermission("manage_attendance_settings"),
  async (req, res): Promise<void> => {
    const companyId = req.currentUser!.companyId;
    // Fixed, permanent company code (printable QR); first row wins.
    let [row] = await db
      .select()
      .from(attendanceCodesTable)
      .where(eq(attendanceCodesTable.companyId, companyId))
      .orderBy(attendanceCodesTable.id)
      .limit(1);
    if (!row) {
      const code = crypto.randomBytes(4).toString("hex").toUpperCase();
      [row] = await db
        .insert(attendanceCodesTable)
        .values({ companyId, code, forDate: today() })
        .returning();
    }
    res.json(GetAttendanceCodeResponse.parse({ code: row.code }));
  },
);

// --- Attendance settings & geofencing helpers ------------------------------

type DayMode = "office" | "remote" | "off";
type DaySchedule = { mode: DayMode; start: string; end: string };
type WeeklySchedule = Record<
  "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun",
  DaySchedule
>;

const DEFAULT_SCHEDULE: WeeklySchedule = {
  mon: { mode: "office", start: "08:00", end: "16:00" },
  tue: { mode: "office", start: "09:00", end: "17:00" },
  wed: { mode: "office", start: "09:00", end: "17:00" },
  thu: { mode: "remote", start: "09:00", end: "17:00" },
  fri: { mode: "office", start: "09:00", end: "17:00" },
  sat: { mode: "off", start: "09:00", end: "17:00" },
  sun: { mode: "off", start: "09:00", end: "17:00" },
};

function parseSchedule(raw: string | null | undefined): WeeklySchedule {
  if (!raw) return DEFAULT_SCHEDULE;
  try {
    const parsed = JSON.parse(raw) as Partial<WeeklySchedule>;
    return { ...DEFAULT_SCHEDULE, ...parsed };
  } catch {
    return DEFAULT_SCHEDULE;
  }
}

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function todaySchedule(schedule: WeeklySchedule): DaySchedule {
  return schedule[DAY_KEYS[tzParts().weekday]];
}

function companyWeekdayForDate(date: string): number {
  // Use midday UTC so the calendar date is stable, then ask Intl for the
  // weekday in the same timezone used by all other attendance decisions.
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: COMPANY_TZ,
    weekday: "short",
  })
    .format(new Date(`${date}T12:00:00Z`))
    .toLowerCase()
    .slice(0, 3);
  return DAY_KEYS.indexOf(weekday as (typeof DAY_KEYS)[number]);
}

function timeStringToMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours === 24 && minutes === 0) return 24 * 60;
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

const DEFAULT_ATTENDANCE_SETTINGS = {
  officeLat: null as string | null,
  officeLng: null as string | null,
  radiusMeters: 200,
  weeklySchedule: null as string | null,
};

async function getAttendanceSettings(companyId: number) {
  const [row] = await db
    .select()
    .from(attendanceSettingsTable)
    .where(eq(attendanceSettingsTable.companyId, companyId))
    .limit(1);
  return row ?? { companyId, ...DEFAULT_ATTENDANCE_SETTINGS };
}

function settingsToJson(s: {
  officeLat: string | null;
  officeLng: string | null;
  radiusMeters: number;
  weeklySchedule: string | null;
}) {
  return {
    officeLat: s.officeLat === null ? null : Number(s.officeLat),
    officeLng: s.officeLng === null ? null : Number(s.officeLng),
    radiusMeters: s.radiusMeters,
    schedule: parseSchedule(s.weeklySchedule),
  };
}

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// Returns minutes since midnight for "HH:MM"; NaN-safe.
function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function nowMinutes(): number {
  return tzParts().minutes;
}

// Validates the scanned code and (when an office location is configured)
// enforces the geofence. Returns the distance in meters, or an error string.
async function validateScan(
  companyId: number,
  code: string,
  lat: number | null | undefined,
  lng: number | null | undefined,
): Promise<{ error: string } | { distanceM: number | null }> {
  const [codeRow] = await db
    .select()
    .from(attendanceCodesTable)
    .where(eq(attendanceCodesTable.companyId, companyId))
    .orderBy(attendanceCodesTable.id)
    .limit(1);
  if (!codeRow || codeRow.code !== code.trim().toUpperCase()) {
    return { error: "Invalid attendance code." };
  }
  // Public holidays are treated like "off" days — no check-in required.
  if (await isHolidayToday(companyId)) {
    return { error: "Today is a public holiday." };
  }
  const settings = await getAttendanceSettings(companyId);
  const day = todaySchedule(parseSchedule(settings.weeklySchedule));
  if (day.mode === "off") {
    return { error: "Today is not a working day." };
  }
  if (
    day.mode === "remote" ||
    settings.officeLat === null ||
    settings.officeLng === null
  ) {
    return { distanceM: null };
  }
  if (lat === null || lat === undefined || lng === null || lng === undefined) {
    return {
      error:
        "Location is required. Allow location access in your browser and try again.",
    };
  }
  const distanceM = haversineMeters(
    Number(settings.officeLat),
    Number(settings.officeLng),
    lat,
    lng,
  );
  if (distanceM > settings.radiusMeters) {
    return {
      error: `You are too far from the office (${distanceM} m away, allowed within ${settings.radiusMeters} m).`,
    };
  }
  return { distanceM };
}

router.get(
  "/attendance/settings",
  requireAuth,
  requireManagementPermission("manage_attendance_settings"),
  async (req, res): Promise<void> => {
    const settings = await getAttendanceSettings(req.currentUser!.companyId);
    res.json(GetAttendanceSettingsResponse.parse(settingsToJson(settings)));
  },
);

router.put(
  "/attendance/settings",
  requireAuth,
  requireManagementPermission("manage_attendance_settings"),
  async (req, res): Promise<void> => {
    const parsed = UpdateAttendanceSettingsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid attendance settings." });
      return;
    }
    const companyId = req.currentUser!.companyId;
    const d = parsed.data;
    if (d.schedule) {
      for (const day of Object.values(d.schedule)) {
        if (day.mode !== "off" && minutesOf(day.start) >= minutesOf(day.end)) {
          res
            .status(400)
            .json({ error: "Work start must be before work end." });
          return;
        }
      }
    }
    const values = {
      ...(d.officeLat !== undefined
        ? { officeLat: d.officeLat === null ? null : String(d.officeLat) }
        : {}),
      ...(d.officeLng !== undefined
        ? { officeLng: d.officeLng === null ? null : String(d.officeLng) }
        : {}),
      ...(d.radiusMeters !== undefined ? { radiusMeters: d.radiusMeters } : {}),
      ...(d.schedule !== undefined
        ? { weeklySchedule: JSON.stringify(d.schedule) }
        : {}),
    };
    const [row] = await db
      .insert(attendanceSettingsTable)
      .values({ companyId, ...values })
      .onConflictDoUpdate({
        target: attendanceSettingsTable.companyId,
        set: values,
      })
      .returning();
    res.json(UpdateAttendanceSettingsResponse.parse(settingsToJson(row)));
  },
);

router.put(
  "/invoices/:id",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const parsed = UpdateInvoiceBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({
        error:
          "Client name, project name, and at least one valid line item are required.",
      });
      return;
    }
    const me = req.currentUser!;
    const data = parsed.data;
    const items = data.items.map((it) => ({
      description: it.description.trim(),
      quantity: it.quantity,
      rate: it.rate,
    }));
    for (const item of items) {
      if (
        !item.description ||
        !Number.isFinite(item.quantity) ||
        item.quantity <= 0 ||
        item.quantity > 1_000_000 ||
        !Number.isFinite(item.rate) ||
        item.rate < 0 ||
        item.rate > 1_000_000_000_000
      ) {
        res.status(400).json({
          error:
            "Each line item needs a description, a quantity above 0, and a rate of 0 or more.",
        });
        return;
      }
    }
    const total = items.reduce(
      (sum, item) =>
        sum +
        item.quantity * item.rate * (1 + INVOICE_VAT_PERCENT / 100),
      0,
    );
    if (!Number.isFinite(total) || total < 0 || total > 10_000_000_000_000) {
      res.status(400).json({ error: "The invoice total is too large or invalid." });
      return;
    }

    const result = await db.transaction(async (tx) => {
      const [invoice] = await tx
        .select()
        .from(invoicesTable)
        .where(
          and(
            eq(invoicesTable.id, id),
            eq(invoicesTable.companyId, me.companyId),
          ),
        )
        .for("update");
      if (!invoice) return { error: 404 as const };
      if (invoice.status === "paid" || invoice.status === "cancelled") {
        return {
          error: `A ${invoice.status} invoice can no longer be edited.`,
        };
      }
      const paidKobo = invoice.payments.reduce(
        (sum, payment) => sum + Math.round(payment.amount * 100),
        0,
      );
      const totalKobo = Math.round(total * 100);
      if (totalKobo < paidKobo) {
        return {
          error: `The revised total cannot be less than the amount already paid (${(paidKobo / 100).toFixed(2)}).`,
        };
      }
      const nowPaid = paidKobo > 0 && paidKobo >= totalKobo;
      const [updated] = await tx
        .update(invoicesTable)
        .set({
          clientName: data.clientName.trim(),
          projectName: data.projectName.trim(),
          clientAddress: data.clientAddress?.trim() || null,
          clientEmail: data.clientEmail?.trim() || null,
          clientPhone: data.clientPhone?.trim() || null,
          items,
          amount: total.toFixed(2),
          status: nowPaid ? "paid" : paidKobo > 0 ? "part_paid" : "unpaid",
          paidAt: nowPaid ? new Date() : null,
        })
        .where(eq(invoicesTable.id, invoice.id))
        .returning();
      return { row: updated };
    });
    if ("error" in result) {
      if (result.error === 404) {
        res.status(404).json({ error: "Invoice not found." });
      } else {
        res.status(400).json({ error: result.error });
      }
      return;
    }
    res.json(
      UpdateInvoiceResponse.parse(normalizeInvoiceForResponse(result.row)),
    );
  },
);

router.post(
  "/attendance/check-in",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CheckInBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Enter the attendance code." });
      return;
    }
    const me = req.currentUser!;
    const forDate = today();
    const scan = await validateScan(
      me.companyId,
      parsed.data.code,
      parsed.data.lat,
      parsed.data.lng,
    );
    if ("error" in scan) {
      res.status(400).json({ error: scan.error });
      return;
    }
    const [existing] = await db
      .select()
      .from(attendanceRecordsTable)
      .where(
        and(
          eq(attendanceRecordsTable.userId, me.id),
          eq(attendanceRecordsTable.forDate, forDate),
        ),
      );
    if (existing) {
      res.status(400).json({ error: "You have already checked in today." });
      return;
    }
    const settings = await getAttendanceSettings(me.companyId);
    const day = todaySchedule(parseSchedule(settings.weeklySchedule));
    // Employees are marked late only after a 15-minute grace period
    // past the scheduled start time.
    const LATE_GRACE_MINUTES = 15;
    const checkInStatus =
      day.mode !== "off" &&
      nowMinutes() > minutesOf(day.start) + LATE_GRACE_MINUTES
        ? "late"
        : "on_time";
    const [record] = await db
      .insert(attendanceRecordsTable)
      .values({
        companyId: me.companyId,
        userId: me.id,
        forDate,
        checkInStatus,
        checkInDistanceM: scan.distanceM,
      })
      .returning();
    res.json(CheckInResponse.parse(record));
  },
);

router.post(
  "/attendance/check-out",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CheckOutBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request." });
      return;
    }
    const me = req.currentUser!;
    const [existing] = await db
      .select()
      .from(attendanceRecordsTable)
      .where(
        and(
          eq(attendanceRecordsTable.userId, me.id),
          eq(attendanceRecordsTable.forDate, today()),
        ),
      );
    if (!existing) {
      res.status(400).json({ error: "You have not checked in today." });
      return;
    }
    if (existing.checkOutAt) {
      res.status(400).json({ error: "You have already checked out today." });
      return;
    }
    // No QR code required to check out. Record distance from the office
    // if the browser shared a location, purely for reporting.
    let distanceM: number | null = null;
    {
      const settings = await getAttendanceSettings(me.companyId);
      const { lat, lng } = parsed.data;
      if (
        settings.officeLat !== null &&
        settings.officeLng !== null &&
        lat !== null &&
        lat !== undefined &&
        lng !== null &&
        lng !== undefined
      ) {
        distanceM = haversineMeters(
          Number(settings.officeLat),
          Number(settings.officeLng),
          lat,
          lng,
        );
      }
    }
    const settings = await getAttendanceSettings(me.companyId);
    const day = todaySchedule(parseSchedule(settings.weeklySchedule));
    const checkOutStatus =
      day.mode !== "off" && nowMinutes() < minutesOf(day.end)
        ? "early"
        : "on_time";
    const [record] = await db
      .update(attendanceRecordsTable)
      .set({
        checkOutAt: new Date(),
        checkOutStatus,
        checkOutDistanceM: distanceM,
      })
      .where(eq(attendanceRecordsTable.id, existing.id))
      .returning();
    res.json(CheckOutResponse.parse(record));
  },
);

router.get(
  "/attendance/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
    const from = typeof req.query.from === "string" ? req.query.from : null;
    const to = typeof req.query.to === "string" ? req.query.to : null;
    const conditions = [eq(attendanceRecordsTable.userId, me.id)];
    if (from) conditions.push(gte(attendanceRecordsTable.forDate, from));
    if (to) conditions.push(lte(attendanceRecordsTable.forDate, to));
    const rows = await db
      .select()
      .from(attendanceRecordsTable)
      .where(and(...conditions))
      .orderBy(desc(attendanceRecordsTable.forDate))
      .limit(200);
    res.json(ListMyAttendanceResponse.parse(rows));
  },
);

router.get(
  "/attendance/records",
  requireAuth,
  requireManagementPermission("manage_attendance_settings"),
  async (req, res): Promise<void> => {
    const companyId = req.currentUser!.companyId;
    const date = typeof req.query.date === "string" ? req.query.date : null;
    const from = typeof req.query.from === "string" ? req.query.from : null;
    const to = typeof req.query.to === "string" ? req.query.to : null;
    if (date && !isValidDateStr(date)) {
      res.status(400).json({ error: "Attendance date must be a valid calendar date." });
      return;
    }
    if ((from && !to) || (!from && to)) {
      res.status(400).json({ error: "Both from and to dates are required." });
      return;
    }
    if (from && to) {
      const datePattern = /^\d{4}-\d{2}-\d{2}$/;
      const fromMs = Date.parse(`${from}T00:00:00Z`);
      const toMs = Date.parse(`${to}T00:00:00Z`);
      const rangeDays = (toMs - fromMs) / 86_400_000 + 1;
      if (
        !datePattern.test(from) ||
        !datePattern.test(to) ||
        !Number.isFinite(rangeDays) ||
        rangeDays < 1 ||
        rangeDays > 31
      ) {
        res.status(400).json({
          error: "Attendance date ranges must be valid and no longer than 31 days.",
        });
        return;
      }
    }
    const conditions = [eq(attendanceRecordsTable.companyId, companyId)];
    if (date) {
      conditions.push(eq(attendanceRecordsTable.forDate, date));
    } else {
      if (from) conditions.push(gte(attendanceRecordsTable.forDate, from));
      if (to) conditions.push(lte(attendanceRecordsTable.forDate, to));
    }
    const query = db
      .select({
        record: attendanceRecordsTable,
        employeeName: usersTable.fullName,
        employeeCode: usersTable.employeeCode,
      })
      .from(attendanceRecordsTable)
      .innerJoin(usersTable, eq(attendanceRecordsTable.userId, usersTable.id))
      .where(and(...conditions))
      .orderBy(desc(attendanceRecordsTable.checkInAt));
    const rows = from && to ? await query : await query.limit(500);

    // Mark no-shows absent only after a scheduled workday has ended. Future
    // dates, days off, holidays, and approved leave are not absences.
    let absent: Array<{
      userId: number;
      employeeName: string;
      employeeCode: string | null;
    }> = [];
    if (date) {
      const schedule = parseSchedule(
        (await getAttendanceSettings(companyId)).weeklySchedule,
      );
      const day = schedule[DAY_KEYS[companyWeekdayForDate(date)]];
      const now = tzParts();
      const shiftEnd = timeStringToMinutes(day.end);
      const workdayComplete =
        day.mode !== "off" &&
        (date < now.date ||
          (date === now.date &&
            shiftEnd !== null &&
            now.minutes >= shiftEnd));
      const isHoliday = (await companyHolidaySet(companyId)).has(date);
      if (workdayComplete && !isHoliday) {
        const presentIds = new Set(rows.map((r) => r.record.userId));
        const employees = await db
          .select({
            id: usersTable.id,
            fullName: usersTable.fullName,
            employeeCode: usersTable.employeeCode,
            employmentStatus: employmentInfoTable.employmentStatus,
          })
          .from(usersTable)
          .leftJoin(
            employmentInfoTable,
            eq(employmentInfoTable.userId, usersTable.id),
          )
          .where(
            and(
              eq(usersTable.companyId, companyId),
              eq(usersTable.role, "employee"),
              eq(usersTable.status, "active"),
              eq(usersTable.archived, false),
            ),
          );
        const approvedLeaveRows = await db
          .select({ userId: leaveRequestsTable.userId })
          .from(leaveRequestsTable)
          .where(
            and(
              eq(leaveRequestsTable.companyId, companyId),
              eq(leaveRequestsTable.status, "approved"),
              lte(leaveRequestsTable.startDate, date),
              gte(leaveRequestsTable.endDate, date),
            ),
          );
        const excusedIds = new Set(
          approvedLeaveRows.map((leave) => leave.userId),
        );
        absent = employees
          .filter(
            (e) =>
              !presentIds.has(e.id) &&
              !excusedIds.has(e.id) &&
              e.employmentStatus !== "terminated",
          )
          .map((e) => ({
            userId: e.id,
            employeeName: e.fullName,
            employeeCode: e.employeeCode,
          }));
      }
    }

    res.json(
      ListAttendanceRecordsResponse.parse({
        records: rows.map((r) => ({
          ...r.record,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
        })),
        absent,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Pending counts (management nav badges)
// ---------------------------------------------------------------------------

router.get(
  "/pending-counts",
  requireAuth,
  requireRole("super_admin", "hr"),
  async (req, res): Promise<void> => {
    const companyId = req.currentUser!.companyId;
    const [leave, funds, reqs] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(leaveRequestsTable)
        .where(
          and(
            eq(leaveRequestsTable.companyId, companyId),
            eq(leaveRequestsTable.status, "pending"),
          ),
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(fundRequestsTable)
        .where(
          and(
            eq(fundRequestsTable.companyId, companyId),
            eq(fundRequestsTable.status, "pending"),
          ),
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(requisitionsTable)
        .where(
          and(
            eq(requisitionsTable.companyId, companyId),
            eq(requisitionsTable.status, "pending"),
          ),
        ),
    ]);
    res.json(
      GetPendingCountsResponse.parse({
        leave: leave[0]?.count ?? 0,
        fundRequests: funds[0]?.count ?? 0,
        requisitions: reqs[0]?.count ?? 0,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------

router.get(
  "/leave/balance",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
    res.json(
      GetMyLeaveBalanceResponse.parse(await leaveBalance(me.companyId, me.id)),
    );
  },
);

router.get(
  "/leave/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(leaveRequestsTable)
      .where(eq(leaveRequestsTable.userId, req.currentUser!.id))
      .orderBy(desc(leaveRequestsTable.createdAt));
    res.json(ListMyLeaveRequestsResponse.parse(rows));
  },
);

router.get(
  "/leave",
  requireAuth,
  requireManagementPermission("manage_leave"),
  async (req, res): Promise<void> => {
    const rows = await db
      .select({
        request: leaveRequestsTable,
        employeeName: usersTable.fullName,
        employeeCode: usersTable.employeeCode,
      })
      .from(leaveRequestsTable)
      .innerJoin(usersTable, eq(leaveRequestsTable.userId, usersTable.id))
      .where(eq(leaveRequestsTable.companyId, req.currentUser!.companyId))
      .orderBy(desc(leaveRequestsTable.createdAt));
    res.json(
      ListLeaveRequestsResponse.parse(
        rows.map((r) => ({
          ...r.request,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
        })),
      ),
    );
  },
);

router.post(
  "/leave",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CreateLeaveRequestBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Fill in all leave request fields." });
      return;
    }
    const { type, startDate, endDate, reason } = parsed.data;
    const me = req.currentUser!;
    const days = workingDaysBetween(
      startDate,
      endDate,
      await companyHolidaySet(me.companyId),
    );
    if (Number.isNaN(days)) {
      res.status(400).json({ error: "End date must be on or after the start date." });
      return;
    }
    if (days < 1) {
      res.status(400).json({
        error:
          "The selected dates fall entirely on weekends or public holidays — leave only counts working days.",
      });
      return;
    }
    if (type !== "unpaid") {
      const balance = await leaveBalance(me.companyId, me.id);
      if (days > balance.remaining) {
        res.status(400).json({
          error: `Requested ${days} day(s) but only ${balance.remaining} remaining.`,
        });
        return;
      }
    }
    const [request] = await db
      .insert(leaveRequestsTable)
      .values({
        companyId: me.companyId,
        userId: me.id,
        type,
        startDate,
        endDate,
        days,
        reason,
      })
      .returning();
    await notify(
      me.companyId,
      "leave_request",
      `${me.fullName} submitted a ${type} leave request (${days} day${days === 1 ? "" : "s"}).`,
      null,
      `leave?id=${request.id}`,
    );
    res.status(201).json(CreateLeaveRequestResponse.parse(request));
  },
);

router.post(
  "/leave/:id/review",
  requireAuth,
  requireManagementPermission("manage_leave"),
  async (req, res): Promise<void> => {
    const parsed = ReviewLeaveRequestBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (
      !parsed.success ||
      Number.isNaN(id) ||
      !["approved", "rejected"].includes(parsed.data.status)
    ) {
      res.status(400).json({ error: "Invalid review." });
      return;
    }
    const me = req.currentUser!;
    const [updated] = await db
      .update(leaveRequestsTable)
      .set({
        status: parsed.data.status,
        reviewNote: parsed.data.reviewNote ?? null,
        reviewedBy: me.id,
      })
      .where(
        and(
          eq(leaveRequestsTable.id, id),
          eq(leaveRequestsTable.companyId, me.companyId),
        ),
      )
      .returning();
    if (!updated) {
      res.status(404).json({ error: "Leave request not found." });
      return;
    }
    const [employee] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, updated.userId));
    await notify(
      me.companyId,
      `leave_${parsed.data.status}`,
      `Your ${updated.type} leave request (${updated.startDate} to ${updated.endDate}) was ${parsed.data.status}.`,
      updated.userId,
      `leave?id=${updated.id}`,
    );
    res.json(
      ReviewLeaveRequestResponse.parse({
        ...updated,
        employeeName: employee?.fullName ?? "",
        employeeCode: employee?.employeeCode ?? null,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

router.get(
  "/projects/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
    res.json(
      ListMyProjectsResponse.parse(await loadProjects(me.companyId, me.id)),
    );
  },
);

router.post(
  "/projects/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
    if (!me.canCreateProjects) {
      res
        .status(403)
        .json({ error: "You are not allowed to start projects." });
      return;
    }
    const parsed = CreateMyProjectBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Project name is required." });
      return;
    }
    const { memberIds: rawMemberIds, deliverables, ...fields } = parsed.data;
    const validatedMemberIds = await validateMemberIds(
      me.companyId,
      rawMemberIds,
    );
    // The creator always leads and is a member of their own project.
    const memberIds = Array.from(
      new Set([me.id, ...(validatedMemberIds ?? [])]),
    );
    const [project] = await db
      .insert(projectsTable)
      .values({
        companyId: me.companyId,
        name: fields.name,
        description: fields.description ?? null,
        status: fields.status ?? "planning",
        startDate: fields.startDate || null,
        deadline: fields.deadline || null,
        progress: fields.progress ?? 0,
        urgent: fields.urgent ?? false,
        leadUserId: me.id,
      })
      .returning();
    await syncProjectRelations(project.id, memberIds, deliverables);
    for (const userId of memberIds) {
      if (userId === me.id) continue;
      await notify(
        me.companyId,
        "project_assigned",
        `You have been assigned to the project "${project.name}".`,
        userId,
        `projects?id=${project.id}`,
      );
    }
    const [full] = await loadProjects(me.companyId, me.id).then((all) =>
      all.filter((p) => p.id === project.id),
    );
    res.status(201).json(CreateMyProjectResponse.parse(full));
  },
);

router.post(
  "/projects/:id/submit",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = SubmitMyProjectBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid project submission." });
      return;
    }
    const link = parsed.data.link?.trim() || null;
    if (!parsed.data.objectPath && !link) {
      res
        .status(400)
        .json({ error: "Please upload a file or provide a link." });
      return;
    }
    if (parsed.data.objectPath && !parsed.data.objectPath.startsWith("/objects/")) {
      res.status(400).json({ error: "Invalid uploaded file path." });
      return;
    }
    if (link && !/^https?:\/\//i.test(link)) {
      res
        .status(400)
        .json({ error: "Link must start with http:// or https://." });
      return;
    }
    const me = req.currentUser!;
    const [project] = await db
      .select()
      .from(projectsTable)
      .where(
        and(eq(projectsTable.id, id), eq(projectsTable.companyId, me.companyId)),
      );
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const [membership] = await db
      .select()
      .from(projectMembersTable)
      .where(
        and(
          eq(projectMembersTable.projectId, id),
          eq(projectMembersTable.userId, me.id),
        ),
      );
    if (
      !membership &&
      !(me.canCreateProjects && project.leadUserId === me.id)
    ) {
      res.status(404).json({ error: "You are not assigned to this project." });
      return;
    }
    const replacedFilePath =
      project.submissionFilePath &&
      project.submissionFilePath !== (parsed.data.objectPath || null)
        ? project.submissionFilePath
        : null;
    await db
      .update(projectsTable)
      .set({
        submissionFilePath: parsed.data.objectPath || null,
        submissionFileName: parsed.data.fileName || null,
        submissionLink: link,
        submissionNote: parsed.data.note?.trim() || null,
        submittedAt: new Date(),
        submittedBy: me.id,
      })
      .where(eq(projectsTable.id, id));
    if (replacedFilePath) {
      new ObjectStorageService()
        .deleteObjectEntity(replacedFilePath)
        .catch((err) =>
          req.log.warn({ err }, "Failed to delete replaced submission file"),
        );
    }
    await notify(
      me.companyId,
      "project_submitted",
      `${me.fullName} submitted work for the project "${project.name}".`,
      null,
      `projects?id=${id}`,
    );
    const [full] = await loadProjects(me.companyId, me.id).then((all) =>
      all.filter((p) => p.id === id),
    );
    res.json(SubmitMyProjectResponse.parse(full));
  },
);

router.delete(
  "/projects/:id/submission",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const me = req.currentUser!;
    const [project] = await db
      .select()
      .from(projectsTable)
      .where(
        and(eq(projectsTable.id, id), eq(projectsTable.companyId, me.companyId)),
      );
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const [membership] = await db
      .select()
      .from(projectMembersTable)
      .where(
        and(
          eq(projectMembersTable.projectId, id),
          eq(projectMembersTable.userId, me.id),
        ),
      );
    if (
      !membership &&
      !(me.canCreateProjects && project.leadUserId === me.id)
    ) {
      res.status(404).json({ error: "You are not assigned to this project." });
      return;
    }
    const oldFilePath = project.submissionFilePath;
    await db
      .update(projectsTable)
      .set({
        submissionFilePath: null,
        submissionFileName: null,
        submissionLink: null,
        submissionNote: null,
        submittedAt: null,
        submittedBy: null,
      })
      .where(eq(projectsTable.id, id));
    if (oldFilePath) {
      new ObjectStorageService()
        .deleteObjectEntity(oldFilePath)
        .catch((err) =>
          req.log.warn({ err }, "Failed to delete submission file from storage"),
        );
    }
    const [full] = await loadProjects(me.companyId, me.id).then((all) =>
      all.filter((p) => p.id === id),
    );
    res.json(DeleteMyProjectSubmissionResponse.parse(full));
  },
);

router.patch(
  "/projects/:id/progress",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = UpdateMyProjectProgressBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid progress update." });
      return;
    }
    const me = req.currentUser!;
    const [project] = await db
      .select()
      .from(projectsTable)
      .where(
        and(eq(projectsTable.id, id), eq(projectsTable.companyId, me.companyId)),
      );
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const [membership] = await db
      .select()
      .from(projectMembersTable)
      .where(
        and(
          eq(projectMembersTable.projectId, id),
          eq(projectMembersTable.userId, me.id),
        ),
      );
    if (
      !membership &&
      !(me.canCreateProjects && project.leadUserId === me.id)
    ) {
      res.status(404).json({ error: "You are not assigned to this project." });
      return;
    }
    const d = parsed.data;
    if (d.status !== undefined || d.progress !== undefined) {
      await db
        .update(projectsTable)
        .set({
          ...(d.status !== undefined ? { status: d.status } : {}),
          ...(d.progress !== undefined ? { progress: d.progress } : {}),
        })
        .where(eq(projectsTable.id, id));
    }
    for (const del of d.deliverables ?? []) {
      await db
        .update(projectDeliverablesTable)
        .set({ status: del.status })
        .where(
          and(
            eq(projectDeliverablesTable.id, del.id),
            eq(projectDeliverablesTable.projectId, id),
          ),
        );
    }
    const [full] = await loadProjects(me.companyId, me.id).then((all) =>
      all.filter((p) => p.id === id),
    );
    res.json(UpdateMyProjectProgressResponse.parse(full));
  },
);

router.get(
  "/projects",
  requireAuth,
  requireManagementPermission("manage_projects"),
  async (req, res): Promise<void> => {
    res.json(
      ListProjectsResponse.parse(
        await loadProjects(req.currentUser!.companyId),
      ),
    );
  },
);

router.patch(
  "/projects/:id/review",
  requireAuth,
  requireRole("super_admin"),
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    const parsed = ReviewProjectBody.safeParse(req.body);
    if (!parsed.success || !Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid project review." });
      return;
    }
    const comment = parsed.data.comment?.trim() ?? "";
    const status = parsed.data.status;
    if (!status && !comment) {
      res.status(400).json({
        error: "Provide feedback or choose approve or decline.",
      });
      return;
    }

    const companyId = req.currentUser!.companyId;
    const [project] = await db
      .select()
      .from(projectsTable)
      .where(
        and(
          eq(projectsTable.id, id),
          eq(projectsTable.companyId, companyId),
        ),
      );
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    if (project.status !== "completed" && project.progress < 100) {
      res.status(400).json({
        error: "A project can only be reviewed when completed or at 100% progress.",
      });
      return;
    }

    const [updated] = await db
      .update(projectsTable)
      .set({
        ...(status ? { reviewStatus: status } : {}),
        ...(parsed.data.comment !== undefined
          ? { reviewComment: comment || null }
          : {}),
        ...(status === "declined"
          ? { status: "active", progress: 85 }
          : {}),
        reviewedAt: new Date(),
      })
      .where(
        and(
          eq(projectsTable.id, id),
          eq(projectsTable.companyId, companyId),
          or(
            eq(projectsTable.status, "completed"),
            gte(projectsTable.progress, 100),
          ),
        ),
      )
      .returning();
    if (!updated) {
      res.status(400).json({
        error: "A project can only be reviewed when completed or at 100% progress.",
      });
      return;
    }

    const members = await db
      .select({ userId: projectMembersTable.userId })
      .from(projectMembersTable)
      .innerJoin(usersTable, eq(projectMembersTable.userId, usersTable.id))
      .where(
        and(
          eq(projectMembersTable.projectId, id),
          eq(usersTable.companyId, companyId),
          eq(usersTable.status, "active"),
          eq(usersTable.archived, false),
        ),
      );
    const notificationMessage = status
      ? comment
        ? `Project "${project.name}" was ${status}. Super Admin feedback: ${comment}`
        : `Project "${project.name}" was ${status} by a Super Admin.`
      : `New feedback on project "${project.name}": ${comment}`;
    for (const member of members) {
      try {
        await notify(
          companyId,
          "project_review",
          notificationMessage,
          member.userId,
          `projects?id=${id}`,
        );
      } catch (error) {
        req.log.warn(
          { err: error, projectId: id, userId: member.userId },
          "Failed to notify project member about review",
        );
      }
    }

    const [full] = await loadProjects(companyId).then((all) =>
      all.filter((item) => item.id === id),
    );
    res.json(ReviewProjectResponse.parse(full));
  },
);

// Returns the lead user id if it is a real user of this company, else null.
async function resolveLeadUserId(
  companyId: number,
  leadUserId: number | null | undefined,
): Promise<number | null> {
  if (leadUserId == null) return null;
  const [row] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(eq(usersTable.id, leadUserId), eq(usersTable.companyId, companyId)),
    );
  return row ? row.id : null;
}

// Returns the subset of memberIds that are real users of this company.
async function validateMemberIds(
  companyId: number,
  memberIds: number[] | undefined,
): Promise<number[] | undefined> {
  if (memberIds === undefined) return undefined;
  if (!memberIds.length) return [];
  const rows = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(
        eq(usersTable.companyId, companyId),
        inArray(usersTable.id, memberIds),
      ),
    );
  const valid = new Set(rows.map((r) => r.id));
  return memberIds.filter((id) => valid.has(id));
}

async function syncProjectRelations(
  projectId: number,
  memberIds: number[] | undefined,
  deliverables:
    | Array<{ title: string; dueDate?: string; status?: string }>
    | undefined,
): Promise<void> {
  if (memberIds !== undefined) {
    await db
      .delete(projectMembersTable)
      .where(eq(projectMembersTable.projectId, projectId));
    if (memberIds.length) {
      await db
        .insert(projectMembersTable)
        .values(memberIds.map((userId) => ({ projectId, userId })));
    }
  }
  if (deliverables !== undefined) {
    await db
      .delete(projectDeliverablesTable)
      .where(eq(projectDeliverablesTable.projectId, projectId));
    if (deliverables.length) {
      await db.insert(projectDeliverablesTable).values(
        deliverables.map((d) => ({
          projectId,
          title: d.title,
          dueDate: d.dueDate || null,
          status: d.status ?? "pending",
        })),
      );
    }
  }
}

router.post(
  "/projects",
  requireAuth,
  requireManagementPermission("manage_projects"),
  async (req, res): Promise<void> => {
    const parsed = CreateProjectBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Project name is required." });
      return;
    }
    const me = req.currentUser!;
    const { memberIds: rawMemberIds, deliverables, ...fields } = parsed.data;
    const memberIds = await validateMemberIds(me.companyId, rawMemberIds);
    const leadUserId = await resolveLeadUserId(me.companyId, fields.leadUserId);
    const memberIdsWithLead =
      memberIds === undefined
        ? leadUserId === null
          ? undefined
          : [leadUserId]
        : leadUserId === null
          ? memberIds
          : Array.from(new Set([...memberIds, leadUserId]));
    const [project] = await db
      .insert(projectsTable)
      .values({
        companyId: me.companyId,
        name: fields.name,
        description: fields.description ?? null,
        status: fields.status ?? "planning",
        startDate: fields.startDate || null,
        deadline: fields.deadline || null,
        progress: fields.progress ?? 0,
        urgent: fields.urgent ?? false,
        leadUserId,
      })
      .returning();
    await syncProjectRelations(project.id, memberIdsWithLead, deliverables);
    for (const userId of memberIdsWithLead ?? []) {
      await notify(
        me.companyId,
        "project_assigned",
        `You have been assigned to the project "${project.name}".`,
        userId,
        `projects?id=${project.id}`,
      );
    }
    const [full] = await loadProjects(me.companyId).then((all) =>
      all.filter((p) => p.id === project.id),
    );
    res.status(201).json(CreateProjectResponse.parse(full));
  },
);

router.patch(
  "/projects/:id",
  requireAuth,
  requireProjectManagementAccess(),
  async (req, res): Promise<void> => {
    const parsed = UpdateProjectBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid project update." });
      return;
    }
    const me = req.currentUser!;
    const { memberIds: rawMemberIds, deliverables, ...fields } = parsed.data;
    const memberIds = await validateMemberIds(me.companyId, rawMemberIds);
    const leadUserId = await resolveLeadUserId(me.companyId, fields.leadUserId);
    const [existingProject] = await db
      .select({ id: projectsTable.id, leadUserId: projectsTable.leadUserId })
      .from(projectsTable)
      .where(
        and(
          eq(projectsTable.id, id),
          eq(projectsTable.companyId, me.companyId),
        ),
      );
    if (!existingProject) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const isProjectManager =
      (me.role === "super_admin" || me.role === "hr") &&
      hasPermission(me, "manage_projects");
    if (!isProjectManager && existingProject.leadUserId !== me.id) {
      res.status(403).json({
        error: "You can only manage projects where you are the project lead.",
      });
      return;
    }
    const previousMembers = await db
      .select()
      .from(projectMembersTable)
      .where(eq(projectMembersTable.projectId, id));
    const previousMemberIds = previousMembers.map((member) => member.userId);
    const membersToSync =
      memberIds === undefined
        ? leadUserId !== null && !previousMemberIds.includes(leadUserId)
          ? [...previousMemberIds, leadUserId]
          : undefined
        : leadUserId === null
          ? memberIds
          : Array.from(new Set([...memberIds, leadUserId]));
    const [project] = await db
      .update(projectsTable)
      .set({
        name: fields.name,
        description: fields.description ?? null,
        status: fields.status ?? "planning",
        startDate: fields.startDate || null,
        deadline: fields.deadline || null,
        progress: fields.progress ?? 0,
        urgent: fields.urgent ?? false,
        leadUserId,
      })
      .where(
        and(eq(projectsTable.id, id), eq(projectsTable.companyId, me.companyId)),
      )
      .returning();
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    await syncProjectRelations(project.id, membersToSync, deliverables);
    const previousIds = new Set(previousMembers.map((m) => m.userId));
    for (const userId of membersToSync ?? []) {
      if (!previousIds.has(userId)) {
        await notify(
          me.companyId,
          "project_assigned",
          `You have been assigned to the project "${project.name}".`,
          userId,
          `projects?id=${project.id}`,
        );
      }
    }
    const [full] = await loadProjects(me.companyId).then((all) =>
      all.filter((p) => p.id === project.id),
    );
    res.json(UpdateProjectResponse.parse(full));
  },
);

router.delete(
  "/projects/:id",
  requireAuth,
  requireProjectManagementAccess(),
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    await db
      .delete(projectsTable)
      .where(
        and(
          eq(projectsTable.id, id),
          eq(projectsTable.companyId, req.currentUser!.companyId),
        ),
      );
    res.status(204).end();
  },
);

// ---------------------------------------------------------------------------
// Fund requests
// ---------------------------------------------------------------------------

router.get(
  "/fund-requests/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(fundRequestsTable)
      .where(eq(fundRequestsTable.userId, req.currentUser!.id))
      .orderBy(desc(fundRequestsTable.createdAt));
    res.json(ListMyFundRequestsResponse.parse(rows));
  },
);

router.get(
  "/fund-requests",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const rows = await db
      .select({
        request: fundRequestsTable,
        employeeName: usersTable.fullName,
        employeeCode: usersTable.employeeCode,
      })
      .from(fundRequestsTable)
      .innerJoin(usersTable, eq(fundRequestsTable.userId, usersTable.id))
      .where(eq(fundRequestsTable.companyId, req.currentUser!.companyId))
      .orderBy(desc(fundRequestsTable.createdAt));
    res.json(
      ListFundRequestsResponse.parse(
        rows.map((r) => ({
          ...r.request,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
        })),
      ),
    );
  },
);

router.post(
  "/fund-requests",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CreateFundRequestBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Amount and purpose are required." });
      return;
    }
    const me = req.currentUser!;
    const [request] = await db
      .insert(fundRequestsTable)
      .values({
        companyId: me.companyId,
        userId: me.id,
        amount: parsed.data.amount,
        purpose: parsed.data.purpose,
        details: parsed.data.details ?? null,
      })
      .returning();
    await notify(
      me.companyId,
      "fund_request",
      `${me.fullName} submitted a fund request (${parsed.data.amount}).`,
      null,
      `fund-requests?id=${request.id}`,
    );
    res.status(201).json(CreateFundRequestResponse.parse(request));
  },
);

router.post(
  "/fund-requests/:id/review",
  requireAuth,
  requireManagementPermission("manage_finance"),
  async (req, res): Promise<void> => {
    const parsed = ReviewFundRequestBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (
      !parsed.success ||
      Number.isNaN(id) ||
      !["approved", "rejected"].includes(parsed.data.status)
    ) {
      res.status(400).json({ error: "Invalid review." });
      return;
    }
    const me = req.currentUser!;
    const [updated] = await db
      .update(fundRequestsTable)
      .set({
        status: parsed.data.status,
        reviewNote: parsed.data.reviewNote ?? null,
        reviewedBy: me.id,
      })
      .where(
        and(
          eq(fundRequestsTable.id, id),
          eq(fundRequestsTable.companyId, me.companyId),
        ),
      )
      .returning();
    if (!updated) {
      res.status(404).json({ error: "Fund request not found." });
      return;
    }
    const [employee] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, updated.userId));
    await notify(
      me.companyId,
      `fund_request_${parsed.data.status}`,
      `Your fund request for "${updated.purpose}" was ${parsed.data.status}.`,
      updated.userId,
      `fund-requests?id=${updated.id}`,
    );
    res.json(
      ReviewFundRequestResponse.parse({
        ...updated,
        employeeName: employee?.fullName ?? "",
        employeeCode: employee?.employeeCode ?? null,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Client invoices — bills the company sends to its clients
// ---------------------------------------------------------------------------

const INVOICE_VAT_PERCENT = 7.5;

// Older invoices may still contain discountPct and vatPct inside JSON items.
// Convert them to the equivalent pre-VAT rate under today's fixed 7.5% model,
// preserving the historic grand total while keeping current invoices truthful.
function normalizeInvoiceForResponse(
  invoice: typeof invoicesTable.$inferSelect,
) {
  return {
    ...invoice,
    items: invoice.items.map((item) => {
      const legacyItem = item as typeof item & {
        discountPct?: number;
        vatPct?: number;
      };
      const discountPct = Number(legacyItem.discountPct ?? 0);
      const legacyVatPct = Number(
        legacyItem.vatPct ?? INVOICE_VAT_PERCENT,
      );
      const discountFactor =
        Number.isFinite(discountPct) && discountPct > 0
          ? 1 - Math.min(discountPct, 100) / 100
          : 1;
      const legacyVatFactor =
        Number.isFinite(legacyVatPct) && legacyVatPct >= 0
          ? 1 + legacyVatPct / 100
          : 1 + INVOICE_VAT_PERCENT / 100;
      const effectiveRate =
        (item.rate * discountFactor * legacyVatFactor) /
        (1 + INVOICE_VAT_PERCENT / 100);
      return {
        description: item.description,
        quantity: item.quantity,
        rate: effectiveRate,
      };
    }),
  };
}

router.get(
  "/invoices",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(invoicesTable)
      .where(eq(invoicesTable.companyId, req.currentUser!.companyId))
      .orderBy(desc(invoicesTable.createdAt));
    res.json(ListInvoicesResponse.parse(rows.map(normalizeInvoiceForResponse)));
  },
);

router.post(
  "/invoices",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const parsed = CreateInvoiceBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error:
          "Client name, project name, and at least one line item are required.",
      });
      return;
    }
    const me = req.currentUser!;
    const data = parsed.data;
    const issuer = data.issuer ?? "fifth_element";
    const items = data.items.map((it) => ({
      description: it.description.trim(),
      quantity: it.quantity,
      rate: it.rate,
    }));
    for (const it of items) {
      if (
        !it.description ||
        !Number.isFinite(it.quantity) ||
        it.quantity <= 0 ||
        it.quantity > 1_000_000 ||
        !Number.isFinite(it.rate) ||
        it.rate < 0 ||
        it.rate > 1_000_000_000_000
      ) {
        res.status(400).json({
          error:
            "Each line item needs a description, a quantity above 0, and a rate of 0 or more.",
        });
        return;
      }
    }
    const total = items.reduce(
      (sum, it) =>
        sum +
        it.quantity * it.rate * (1 + INVOICE_VAT_PERCENT / 100),
      0,
    );
    if (!Number.isFinite(total) || total < 0 || total > 10_000_000_000_000) {
      res.status(400).json({ error: "The invoice total is too large or invalid." });
      return;
    }
    const withNumber = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(invoicesTable)
        .values({
          companyId: me.companyId,
          issuer,
          invoiceNumber: "PENDING",
          clientName: data.clientName.trim(),
          projectName: data.projectName.trim(),
          clientAddress: data.clientAddress?.trim() || null,
          clientEmail: data.clientEmail?.trim() || null,
          clientPhone: data.clientPhone?.trim() || null,
          items,
          amount: total.toFixed(2),
          createdBy: me.id,
        })
        .returning();
      const invoiceNumber =
        issuer === "twist_entertainment"
          ? `INV${String(created.id).padStart(6, "0")}`
          : issuer === "avibetech"
            ? `AVB-${String(created.id).padStart(6, "0")}`
          : `INV-${String(created.id).padStart(4, "0")}`;
      const [finalized] = await tx
        .update(invoicesTable)
        .set({ invoiceNumber })
        .where(eq(invoicesTable.id, created.id))
        .returning();
      return finalized;
    });
    res
      .status(201)
      .json(CreateInvoiceResponse.parse(normalizeInvoiceForResponse(withNumber)));
  },
);

router.post(
  "/invoices/:id/status",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const parsed = UpdateInvoiceStatusBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid invoice update." });
      return;
    }
    const me = req.currentUser!;
    const [updated] = await db
      .update(invoicesTable)
      .set({
        status: parsed.data.status,
        statusNote: parsed.data.note?.trim() || null,
        paidAt: parsed.data.status === "paid" ? new Date() : null,
      })
      .where(
        and(
          eq(invoicesTable.id, id),
          eq(invoicesTable.companyId, me.companyId),
          parsed.success && parsed.data.status === "cancelled"
            ? inArray(invoicesTable.status, ["unpaid", "part_paid"])
            : eq(invoicesTable.status, "unpaid"),
        ),
      )
      .returning();
    if (!updated) {
      const [exists] = await db
        .select({ status: invoicesTable.status })
        .from(invoicesTable)
        .where(
          and(
            eq(invoicesTable.id, id),
            eq(invoicesTable.companyId, me.companyId),
          ),
        );
      if (exists) {
        res.status(400).json({
          error: `This invoice was already marked as ${exists.status} and can't be changed.`,
        });
      } else {
        res.status(404).json({ error: "Invoice not found." });
      }
      return;
    }
    res.json(
      UpdateInvoiceStatusResponse.parse(normalizeInvoiceForResponse(updated)),
    );
  },
);

router.post(
  "/invoices/:id/payments",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const parsed = RecordInvoicePaymentBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "A payment amount above zero is required." });
      return;
    }
    const me = req.currentUser!;
    // Work in integer kobo to avoid floating-point drift
    const amountKobo = Math.round(parsed.data.amount * 100);
    const amount = amountKobo / 100;
    if (
      !Number.isFinite(amount) ||
      amountKobo <= 0 ||
      Math.abs(parsed.data.amount * 100 - amountKobo) > 1e-6
    ) {
      res.status(400).json({
        error: "A payment amount above zero (up to 2 decimal places) is required.",
      });
      return;
    }
    const updated = await db.transaction(async (tx) => {
      const [invoice] = await tx
        .select()
        .from(invoicesTable)
        .where(
          and(
            eq(invoicesTable.id, id),
            eq(invoicesTable.companyId, me.companyId),
          ),
        )
        .for("update");
      if (!invoice) {
        return { error: 404 as const };
      }
      if (invoice.status === "cancelled") {
        return { error: "This invoice was cancelled — payments can't be recorded." };
      }
      if (invoice.status === "paid") {
        return { error: "This invoice is already fully paid." };
      }
      const totalKobo = Math.round((Number(invoice.amount) || 0) * 100);
      const paidKobo = invoice.payments.reduce(
        (s, p) => s + Math.round(p.amount * 100),
        0,
      );
      const remainingKobo = Math.max(0, totalKobo - paidKobo);
      if (amountKobo > remainingKobo) {
        return {
          error: `That payment is more than the balance remaining. The client still owes ${(remainingKobo / 100).toFixed(2)}.`,
        };
      }
      const payments = [
        ...invoice.payments,
        {
          amount,
          date: new Date().toISOString(),
          note: parsed.data.note?.trim() || null,
        },
      ];
      const nowPaid = paidKobo + amountKobo >= totalKobo;
      const [row] = await tx
        .update(invoicesTable)
        .set({
          payments,
          status: nowPaid ? "paid" : "part_paid",
          paidAt: nowPaid ? new Date() : null,
        })
        .where(eq(invoicesTable.id, invoice.id))
        .returning();
      return { row };
    });
    if ("error" in updated) {
      if (updated.error === 404) {
        res.status(404).json({ error: "Invoice not found." });
      } else {
        res.status(400).json({ error: updated.error });
      }
      return;
    }
    res.json(
      RecordInvoicePaymentResponse.parse(
        normalizeInvoiceForResponse(updated.row),
      ),
    );
  },
);

router.delete(
  "/invoices/:id",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    const me = req.currentUser!;
    const [deleted] = await db
      .delete(invoicesTable)
      .where(
        and(
          eq(invoicesTable.id, id),
          eq(invoicesTable.companyId, me.companyId),
        ),
      )
      .returning({ id: invoicesTable.id });
    if (!deleted) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    res.status(204).end();
  },
);

// (send-receipt uses the shared email helper)
router.post(
  "/invoices/:id/send-receipt",
  requireAuth,
  requireManagementPermission("manage_finance", "manage_invoices"),
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid invoice." });
      return;
    }
    const me = req.currentUser!;
    const [invoice] = await db
      .select()
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.id, id),
          eq(invoicesTable.companyId, me.companyId),
        ),
      );
    if (!invoice) {
      res.status(404).json({ error: "Invoice not found." });
      return;
    }
    if (invoice.status !== "paid" && invoice.status !== "part_paid") {
      res.status(400).json({
        error: "Receipts can only be shared once a payment has been recorded.",
      });
      return;
    }
    // Sharing happens on the user's device (WhatsApp, SMS, etc.);
    // this endpoint just records that the receipt went out.
    const [updated] = await db
      .update(invoicesTable)
      .set({ receiptSentAt: new Date() })
      .where(eq(invoicesTable.id, invoice.id))
      .returning();
    res.json(
      SendInvoiceReceiptResponse.parse(normalizeInvoiceForResponse(updated)),
    );
  },
);

// ---------------------------------------------------------------------------
// Work Reports
// ---------------------------------------------------------------------------

router.get(
  "/work-reports/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const me = req.currentUser!;
    const teamMemberships = await db
      .select({ teamId: chatTeamsTable.id })
      .from(chatTeamMembersTable)
      .innerJoin(
        chatTeamsTable,
        eq(chatTeamsTable.id, chatTeamMembersTable.teamId),
      )
      .where(
        and(
          eq(chatTeamMembersTable.userId, me.id),
          eq(chatTeamsTable.companyId, me.companyId),
        ),
      );
    const teamIds = teamMemberships.map((membership) => membership.teamId);

    if (teamIds.length === 0) {
      res.json(ListMyWorkReportsResponse.parse([]));
      return;
    }

    const rows = await db
      .select()
      .from(workReportsTable)
      .where(
        and(
          eq(workReportsTable.companyId, me.companyId),
          inArray(workReportsTable.teamId, teamIds),
        ),
      )
      .orderBy(desc(workReportsTable.createdAt));
    res.json(ListMyWorkReportsResponse.parse(rows));
  },
);

router.post(
  "/work-reports/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CreateWorkReportBody.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: "Period, report date, and content are required." });
      return;
    }
    const reportDate = parsed.data.reportDate;
    if (!isValidDateStr(reportDate)) {
      res.status(400).json({ error: "Invalid report date." });
      return;
    }
    // Weekly and monthly reports cover a range, so they need an end date.
    let endDate: string | null = null;
    if (parsed.data.period !== "daily") {
      const raw = parsed.data.endDate;
      if (!raw || !isValidDateStr(raw)) {
        res
          .status(400)
          .json({ error: "End date is required for weekly and monthly reports." });
        return;
      }
      if (raw < reportDate) {
        res.status(400).json({ error: "End date must be on or after the start date." });
        return;
      }
      endDate = raw;
    }
    const me = req.currentUser!;
    const assignment = await reportTeamAssignment(
      me.id,
      me.companyId,
      parsed.data.teamId,
    );
    if (!assignment) {
      res.status(403).json({
        error: "Only an assigned team lead can submit a team report.",
      });
      return;
    }
    const [report] = await db
      .insert(workReportsTable)
      .values({
        companyId: me.companyId,
        userId: me.id,
        departmentId: assignment.departmentId,
        teamId: assignment.teamId,
        teamName: assignment.teamName,
        period: parsed.data.period,
        reportDate: parsed.data.reportDate,
        endDate,
        content: parsed.data.content.trim(),
      })
      .returning();
    await notify(
      me.companyId,
      "work_report",
      `${me.fullName} submitted a ${parsed.data.period} work report.`,
      undefined,
      "work-reports",
    );
    res.status(201).json(CreateWorkReportResponse.parse(report));
  },
);

router.get(
  "/work-reports",
  requireAuth,
  requireManagementPermission("view_reports"),
  async (req, res): Promise<void> => {
    const rows = await db
      .select({
        report: workReportsTable,
        employeeName: usersTable.fullName,
        employeeCode: usersTable.employeeCode,
        departmentName: departmentsTable.name,
      })
      .from(workReportsTable)
      .innerJoin(usersTable, eq(workReportsTable.userId, usersTable.id))
      .leftJoin(
        departmentsTable,
        eq(workReportsTable.departmentId, departmentsTable.id),
      )
      .where(eq(workReportsTable.companyId, req.currentUser!.companyId))
      .orderBy(desc(workReportsTable.createdAt));
    res.json(
      ListWorkReportsResponse.parse(
        rows.map((r) => ({
          ...r.report,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
          departmentName: r.departmentName,
        })),
      ),
    );
  },
);

// ---------------------------------------------------------------------------
// Requisitions
// ---------------------------------------------------------------------------

router.get(
  "/requisitions/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(requisitionsTable)
      .where(eq(requisitionsTable.userId, req.currentUser!.id))
      .orderBy(desc(requisitionsTable.createdAt));
    res.json(ListMyRequisitionsResponse.parse(rows));
  },
);

router.get(
  "/requisitions",
  requireAuth,
  requireManagementPermission("manage_requisitions"),
  async (req, res): Promise<void> => {
    const rows = await db
      .select({
        request: requisitionsTable,
        employeeName: usersTable.fullName,
        employeeCode: usersTable.employeeCode,
      })
      .from(requisitionsTable)
      .innerJoin(usersTable, eq(requisitionsTable.userId, usersTable.id))
      .where(eq(requisitionsTable.companyId, req.currentUser!.companyId))
      .orderBy(desc(requisitionsTable.createdAt));
    res.json(
      ListRequisitionsResponse.parse(
        rows.map((r) => ({
          ...r.request,
          employeeName: r.employeeName,
          employeeCode: r.employeeCode,
        })),
      ),
    );
  },
);

router.post(
  "/requisitions",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const parsed = CreateRequisitionBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Item, quantity, and reason are required." });
      return;
    }
    const me = req.currentUser!;
    const [request] = await db
      .insert(requisitionsTable)
      .values({
        companyId: me.companyId,
        userId: me.id,
        item: parsed.data.item,
        quantity: parsed.data.quantity,
        reason: parsed.data.reason,
      })
      .returning();
    await notify(
      me.companyId,
      "requisition",
      `${me.fullName} submitted a requisition for ${parsed.data.quantity} x ${parsed.data.item}.`,
    );
    res.status(201).json(CreateRequisitionResponse.parse(request));
  },
);

router.post(
  "/requisitions/:id/review",
  requireAuth,
  requireManagementPermission("manage_requisitions"),
  async (req, res): Promise<void> => {
    const parsed = ReviewRequisitionBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid review." });
      return;
    }
    const me = req.currentUser!;
    const [updated] = await db
      .update(requisitionsTable)
      .set({
        status: parsed.data.status,
        reviewNote: parsed.data.reviewNote ?? null,
        reviewedBy: me.id,
      })
      .where(
        and(
          eq(requisitionsTable.id, id),
          eq(requisitionsTable.companyId, me.companyId),
        ),
      )
      .returning();
    if (!updated) {
      res.status(404).json({ error: "Requisition not found." });
      return;
    }
    const [employee] = await db
      .select()
      .from(usersTable)
      .where(eq(usersTable.id, updated.userId));
    await notify(
      me.companyId,
      `requisition_${parsed.data.status}`,
      `Your requisition for "${updated.item}" was ${parsed.data.status}.`,
      updated.userId,
    );
    res.json(
      ReviewRequisitionResponse.parse({
        ...updated,
        employeeName: employee?.fullName ?? "",
        employeeCode: employee?.employeeCode ?? null,
      }),
    );
  },
);

// ---------------------------------------------------------------------------
// Company posts (announcements, policies, knowledge base)
// ---------------------------------------------------------------------------

function isValidPostLink(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.length > 2048) return false;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isValidPostObjectPath(path: string): boolean {
  if (!path.startsWith("/objects/")) return false;
  const segments = path.slice("/objects/".length).split("/");
  return (
    segments.length > 0 &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        /^[A-Za-z0-9._-]+$/.test(segment),
    )
  );
}

async function isPostAttachmentAlreadyUsed(
  objectPath: string,
  exceptPostId?: number,
): Promise<boolean> {
  const postConditions = [eq(companyPostsTable.attachmentPath, objectPath)];
  if (exceptPostId !== undefined) {
    postConditions.push(ne(companyPostsTable.id, exceptPostId));
  }
  const [
    post,
    project,
    clientMaterial,
    groupMessage,
    directMessage,
    profilePhoto,
  ] = await Promise.all([
    db
      .select({ id: companyPostsTable.id })
      .from(companyPostsTable)
      .where(and(...postConditions))
      .limit(1),
    db
      .select({ id: projectsTable.id })
      .from(projectsTable)
      .where(eq(projectsTable.submissionFilePath, objectPath))
      .limit(1),
    db
      .select({ id: clientMaterialsTable.id })
      .from(clientMaterialsTable)
      .where(eq(clientMaterialsTable.filePath, objectPath))
      .limit(1),
    db
      .select({ id: chatMessagesTable.id })
      .from(chatMessagesTable)
      .where(eq(chatMessagesTable.filePath, objectPath))
      .limit(1),
    db
      .select({ id: directChatMessagesTable.id })
      .from(directChatMessagesTable)
      .where(eq(directChatMessagesTable.filePath, objectPath))
      .limit(1),
    db
      .select({ userId: employeeProfilesTable.userId })
      .from(employeeProfilesTable)
      .where(eq(employeeProfilesTable.profilePhotoUrl, objectPath))
      .limit(1),
  ]);
  return Boolean(
    post.length ||
      project.length ||
      clientMaterial.length ||
      groupMessage.length ||
      directMessage.length ||
      profilePhoto.length,
  );
}

async function validatePostAttachment(
  objectPath: string | null | undefined,
  fileName: string | null | undefined,
  contentType: string | null | undefined,
  exceptPostId?: number,
): Promise<string | null> {
  if (!objectPath) {
    return fileName || contentType ? "File metadata needs an uploaded file." : null;
  }
  if (!isValidPostObjectPath(objectPath) || !fileName?.trim() || !contentType?.trim()) {
    return "Invalid file attachment.";
  }
  if (await isPostAttachmentAlreadyUsed(objectPath, exceptPostId)) {
    return "File is already attached elsewhere.";
  }
  try {
    await postObjectStorage.getObjectEntityFile(objectPath);
  } catch {
    return "Uploaded file was not found.";
  }
  return null;
}

router.get("/posts", requireAuth, async (req, res): Promise<void> => {
  const kind = typeof req.query.kind === "string" ? req.query.kind : null;
  const conditions = [
    eq(companyPostsTable.companyId, req.currentUser!.companyId),
  ];
  if (kind) conditions.push(eq(companyPostsTable.kind, kind));
  const rows = await db
    .select({
      post: companyPostsTable,
      createdByName: usersTable.fullName,
    })
    .from(companyPostsTable)
    .leftJoin(usersTable, eq(usersTable.id, companyPostsTable.createdBy))
    .where(and(...conditions))
    .orderBy(desc(companyPostsTable.createdAt));
  res.json(
    ListPostsResponse.parse(
      rows.map(({ post, createdByName }) => ({ ...post, createdByName })),
    ),
  );
});

router.post(
  "/posts",
  requireAuth,
  async (req, res, next): Promise<void> => {
    // Knowledge base articles can be added by anyone in the company;
    // announcements and policies remain management-only.
    if (req.body?.kind === "knowledge_base") {
      next();
      return;
    }
    requireManagementPermission("manage_content")(req, res, next);
  },
  async (req, res): Promise<void> => {
    const parsed = CreatePostBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Title and content are required." });
      return;
    }
    if (parsed.data.link && !isValidPostLink(parsed.data.link)) {
      res.status(400).json({ error: "Link must be a valid http(s) URL." });
      return;
    }
    const attachmentError = await validatePostAttachment(
      parsed.data.attachmentPath,
      parsed.data.attachmentFileName,
      parsed.data.attachmentContentType,
    );
    if (attachmentError) {
      res.status(400).json({ error: attachmentError });
      return;
    }
    if (
      !parsed.data.body.trim() &&
      !parsed.data.link?.trim() &&
      !parsed.data.attachmentPath
    ) {
      res.status(400).json({ error: "Add content, a link, or a file." });
      return;
    }
    const me = req.currentUser!;
    const [post] = await db
      .insert(companyPostsTable)
      .values({
        companyId: me.companyId,
        kind: parsed.data.kind,
        category: parsed.data.category ?? null,
        title: parsed.data.title,
        body: parsed.data.body.trim(),
        link: parsed.data.link?.trim() || null,
        attachmentPath: parsed.data.attachmentPath || null,
        attachmentFileName: parsed.data.attachmentFileName?.trim() || null,
        attachmentContentType: parsed.data.attachmentContentType?.trim() || null,
        createdBy: me.id,
      })
      .returning();
    if (parsed.data.kind === "announcement") {
      const employees = await db
        .select()
        .from(usersTable)
        .where(
          and(
            eq(usersTable.companyId, me.companyId),
            eq(usersTable.role, "employee"),
            eq(usersTable.status, "active"),
          ),
        );
      for (const employee of employees) {
        await notify(
          me.companyId,
          "announcement",
          `New announcement: ${parsed.data.title}`,
          employee.id,
          `announcements?id=${post.id}`,
        );
      }
    }
    res.status(201).json(
      CreatePostResponse.parse({ ...post, createdByName: me.fullName }),
    );
  },
);

router.patch(
  "/posts/:id",
  requireAuth,
  requireManagementPermission("manage_content"),
  async (req, res): Promise<void> => {
    const parsed = UpdatePostBody.safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || Number.isNaN(id)) {
      res.status(400).json({ error: "Invalid post update." });
      return;
    }
    if (parsed.data.link && !isValidPostLink(parsed.data.link)) {
      res.status(400).json({ error: "Link must be a valid http(s) URL." });
      return;
    }
    const [current] = await db
      .select()
      .from(companyPostsTable)
      .where(
        and(
          eq(companyPostsTable.id, id),
          eq(companyPostsTable.companyId, req.currentUser!.companyId),
        ),
      )
      .limit(1);
    if (!current) {
      res.status(404).json({ error: "Post not found." });
      return;
    }
    const attachmentError = await validatePostAttachment(
      parsed.data.attachmentPath,
      parsed.data.attachmentFileName,
      parsed.data.attachmentContentType,
      id,
    );
    if (attachmentError) {
      res.status(400).json({ error: attachmentError });
      return;
    }
    if (
      !parsed.data.body.trim() &&
      !parsed.data.link?.trim() &&
      !parsed.data.attachmentPath
    ) {
      res.status(400).json({ error: "Add content, a link, or a file." });
      return;
    }
    const [post] = await db
      .update(companyPostsTable)
      .set({
        kind: parsed.data.kind,
        category: parsed.data.category ?? null,
        title: parsed.data.title,
        body: parsed.data.body.trim(),
        link: parsed.data.link?.trim() || null,
        attachmentPath: parsed.data.attachmentPath || null,
        attachmentFileName: parsed.data.attachmentFileName?.trim() || null,
        attachmentContentType:
          parsed.data.attachmentContentType?.trim() || null,
      })
      .where(
        and(
          eq(companyPostsTable.id, id),
          eq(companyPostsTable.companyId, req.currentUser!.companyId),
        ),
      )
      .returning();
    if (!post) {
      res.status(404).json({ error: "Post not found." });
      return;
    }
    const [creator] =
      post.createdBy === null
        ? []
        : await db
            .select({ fullName: usersTable.fullName })
            .from(usersTable)
            .where(eq(usersTable.id, post.createdBy))
            .limit(1);
    if (current.attachmentPath && current.attachmentPath !== post.attachmentPath) {
      postObjectStorage
        .deleteObjectEntity(current.attachmentPath)
        .catch((error) =>
          req.log.warn({ error }, "Failed to delete replaced company post file"),
        );
    }
    res.json(
      UpdatePostResponse.parse({
        ...post,
        createdByName: creator?.fullName ?? null,
      }),
    );
  },
);

router.delete(
  "/posts/:id",
  requireAuth,
  requireManagementPermission("manage_content"),
  async (req, res): Promise<void> => {
    const id = Number(req.params.id);
    const [post] = await db
      .select()
      .from(companyPostsTable)
      .where(
        and(
          eq(companyPostsTable.id, id),
          eq(companyPostsTable.companyId, req.currentUser!.companyId),
        ),
      )
      .limit(1);
    if (!post) {
      res.status(404).json({ error: "Post not found." });
      return;
    }
    await db
      .delete(companyPostsTable)
      .where(
        and(
          eq(companyPostsTable.id, id),
          eq(companyPostsTable.companyId, req.currentUser!.companyId),
        ),
      );
    if (post.attachmentPath) {
      postObjectStorage
        .deleteObjectEntity(post.attachmentPath)
        .catch((error) =>
          req.log.warn({ error }, "Failed to delete company post file"),
        );
    }
    res.status(204).end();
  },
);

// ---------------------------------------------------------------------------
// Employee queries (disciplinary: query / deduction / fine)
// ---------------------------------------------------------------------------

async function withQueryNames(rows: (typeof employeeQueriesTable.$inferSelect)[]) {
  const ids = [
    ...new Set(rows.flatMap((r) => [r.userId, r.issuedBy]).filter((v): v is number => v != null)),
  ];
  const users = ids.length
    ? await db
        .select({ id: usersTable.id, fullName: usersTable.fullName })
        .from(usersTable)
        .where(inArray(usersTable.id, ids))
    : [];
  const nameById = new Map(users.map((u) => [u.id, u.fullName]));
  return rows.map((r) => ({
    ...r,
    employeeName: nameById.get(r.userId) ?? "Unknown",
    issuedByName: r.issuedBy != null ? (nameById.get(r.issuedBy) ?? null) : null,
  }));
}

router.get(
  "/queries/me",
  requireAuth,
  requireEmployee,
  async (req, res): Promise<void> => {
    const rows = await db
      .select()
      .from(employeeQueriesTable)
      .where(
        and(
          eq(employeeQueriesTable.userId, req.currentUser!.id),
          eq(employeeQueriesTable.companyId, req.currentUser!.companyId),
        ),
      )
      .orderBy(desc(employeeQueriesTable.createdAt));
    res.json(ListMyQueriesResponse.parse(await withQueryNames(rows)));
  },
);

router.get(
  "/queries",
  requireAuth,
  requireManagementPermission("manage_employees"),
  async (req, res): Promise<void> => {
    const companyId = req.currentUser!.companyId;
    const userId = req.query.userId ? Number(req.query.userId) : null;
    if (userId !== null && !Number.isInteger(userId)) {
      res.status(400).json({ error: "Invalid userId." });
      return;
    }
    const conditions = [eq(employeeQueriesTable.companyId, companyId)];
    if (userId) conditions.push(eq(employeeQueriesTable.userId, userId));
    const rows = await db
      .select()
      .from(employeeQueriesTable)
      .where(and(...conditions))
      .orderBy(desc(employeeQueriesTable.createdAt));
    res.json(ListQueriesResponse.parse(await withQueryNames(rows)));
  },
);

router.post(
  "/queries",
  requireAuth,
  requireManagementPermission("manage_employees"),
  async (req, res): Promise<void> => {
    const parsed = CreateQueryBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }
    const companyId = req.currentUser!.companyId;
    const [target] = await db
      .select({
        id: usersTable.id,
        fullName: usersTable.fullName,
        email: usersTable.email,
      })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.id, parsed.data.userId),
          eq(usersTable.companyId, companyId),
          eq(usersTable.role, "employee"),
        ),
      );
    if (!target) {
      res.status(404).json({ error: "Employee not found." });
      return;
    }
    if (
      (parsed.data.category === "deduction" || parsed.data.category === "fine") &&
      !parsed.data.amount?.trim()
    ) {
      res.status(400).json({ error: "An amount is required for deductions and fines." });
      return;
    }
    const [row] = await db
      .insert(employeeQueriesTable)
      .values({
        companyId,
        userId: parsed.data.userId,
        issuedBy: req.currentUser!.id,
        category: parsed.data.category,
        amount: parsed.data.amount?.trim() || null,
        reason: parsed.data.reason.trim(),
      })
      .returning();
    const [withNames] = await withQueryNames([row!]);
    const label =
      parsed.data.category === "deduction"
        ? "A deduction"
        : parsed.data.category === "fine"
          ? "A fine"
          : "A query";
    await notify(
      companyId,
      "query_issued",
      `${label} has been issued against you: ${parsed.data.reason.trim()}`,
      parsed.data.userId,
      `queries?id=${row!.id}`,
    );
    const issuerName = req.currentUser!.fullName;
    let privateChatSent = false;
    try {
      const [firstUserId, secondUserId] = canonicalPrivatePair(
        req.currentUser!.id,
        target.id,
      );
      const findExisting = async () => {
        const [conversation] = await db
          .select()
          .from(chatConversationsTable)
          .where(
            and(
              eq(chatConversationsTable.companyId, companyId),
              or(
                and(
                  eq(chatConversationsTable.initiatedByUserId, firstUserId),
                  eq(chatConversationsTable.employeeUserId, secondUserId),
                ),
                and(
                  eq(chatConversationsTable.initiatedByUserId, secondUserId),
                  eq(chatConversationsTable.employeeUserId, firstUserId),
                ),
              ),
            ),
          );
        return conversation ?? null;
      };
      const createConversation = async () =>
        db.transaction(async (tx) => {
          const [created] = await tx
            .insert(chatConversationsTable)
            .values({
              companyId,
              initiatedByUserId: firstUserId,
              employeeUserId: secondUserId,
            })
            .onConflictDoNothing()
            .returning();
          if (!created) return null;
          await tx.insert(chatConversationParticipantsTable).values([
            { conversationId: created.id, userId: firstUserId },
            { conversationId: created.id, userId: secondUserId },
          ]);
          return created;
        });
      const conversation = await findOrCreatePrivateConversation(
        findExisting,
        createConversation,
      );
      if (!conversation) throw new Error("Could not open the employee's private chat");
      const chatBody = [
        `${label} issued by ${issuerName}`,
        parsed.data.amount?.trim() ? `Amount: ${parsed.data.amount.trim()}` : "",
        "",
        "Reason:",
        parsed.data.reason.trim(),
      ].filter((line) => line !== "").join("\n");
      await db.insert(directChatMessagesTable).values({
        conversationId: conversation.id,
        userId: req.currentUser!.id,
        body: chatBody,
      });
      await notify(
        companyId,
        "private_message",
        `${label} from ${issuerName}.`,
        target.id,
        `chat?conversation=${conversation.id}`,
      );
      privateChatSent = true;
    } catch (error) {
      console.error(`Could not send query ${row!.id} to the employee's private chat:`, error);
    }
    const emailSent = await sendQueryIssuedEmail({
      to: target.email,
      employeeName: target.fullName,
      issuerName,
      category: parsed.data.category,
      amount: parsed.data.amount,
      reason: parsed.data.reason.trim(),
    });
    res.status(201).json(
      CreateQueryResponse.parse({
        ...withNames,
        emailSent,
        privateChatSent,
      }),
    );
  },
);

router.delete(
  "/queries/:id",
  requireAuth,
  requireManagementPermission("manage_employees"),
  async (req, res): Promise<void> => {
    const queryId = Number(req.params.id);
    if (!Number.isInteger(queryId)) {
      res.status(400).json({ error: "Invalid id." });
      return;
    }
    await db
      .delete(employeeQueriesTable)
      .where(
        and(
          eq(employeeQueriesTable.id, queryId),
          eq(employeeQueriesTable.companyId, req.currentUser!.companyId),
        ),
      );
    res.status(204).end();
  },
);

// ---------------------------------------------------------------------------
// Employee overview (management profile page)
// ---------------------------------------------------------------------------

router.get(
  "/employees/:id/overview",
  requireAuth,
  requireManagementPermission("manage_employees"),
  async (req, res): Promise<void> => {
    const companyId = req.currentUser!.companyId;
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId)) {
      res.status(400).json({ error: "Invalid id." });
      return;
    }
    const [target] = await db
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(
        and(
          eq(usersTable.id, userId),
          eq(usersTable.companyId, companyId),
          eq(usersTable.role, "employee"),
        ),
      );
    if (!target) {
      res.status(404).json({ error: "Employee not found." });
      return;
    }

    const year = new Date().getFullYear();
    const [leave, attendanceRows, projectRows, leaveReqs, fundReqs] =
      await Promise.all([
        leaveBalance(companyId, userId),
        db
          .select({
            checkInStatus: attendanceRecordsTable.checkInStatus,
          })
          .from(attendanceRecordsTable)
          .where(
            and(
              eq(attendanceRecordsTable.companyId, companyId),
              eq(attendanceRecordsTable.userId, userId),
              gte(attendanceRecordsTable.forDate, `${year}-01-01`),
            ),
          ),
        db
          .select({
            id: projectsTable.id,
            name: projectsTable.name,
            status: projectsTable.status,
            progress: projectsTable.progress,
          })
          .from(projectMembersTable)
          .innerJoin(projectsTable, eq(projectMembersTable.projectId, projectsTable.id))
          .where(
            and(
              eq(projectMembersTable.userId, userId),
              eq(projectsTable.companyId, companyId),
            ),
          ),
        db
          .select()
          .from(leaveRequestsTable)
          .where(
            and(
              eq(leaveRequestsTable.companyId, companyId),
              eq(leaveRequestsTable.userId, userId),
            ),
          )
          .orderBy(desc(leaveRequestsTable.createdAt))
          .limit(5),
        db
          .select()
          .from(fundRequestsTable)
          .where(
            and(
              eq(fundRequestsTable.companyId, companyId),
              eq(fundRequestsTable.userId, userId),
            ),
          )
          .orderBy(desc(fundRequestsTable.createdAt))
          .limit(5),
      ]);

    const requests = [
      ...leaveReqs.map((r) => ({
        id: r.id,
        kind: "leave" as const,
        label: `${r.type} leave · ${r.days} day${r.days === 1 ? "" : "s"}`,
        status: r.status,
        createdAt: r.createdAt,
      })),
      ...fundReqs.map((r) => ({
        id: r.id,
        kind: "fund" as const,
        label: `${r.purpose} · ₦${r.amount}`,
        status: r.status,
        createdAt: r.createdAt,
      })),
    ]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 8);

    res.json(
      GetEmployeeOverviewResponse.parse({
        leave,
        attendance: {
          presentDays: attendanceRows.length,
          lateCount: attendanceRows.filter((r) => r.checkInStatus === "late").length,
        },
        projects: projectRows,
        requests,
      }),
    );
  },
);

export default router;
