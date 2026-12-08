import { z } from "@hono/zod-openapi";
import { APP_TEXT_LANGS, APP_TEXT_MAX } from "../lib/app-text";
import { ErrorSchema, PaginationSchema } from "../openapi";

const lang = z.enum(APP_TEXT_LANGS);
const texts = z.record(z.string(), z.string());

// ─── App (public) ────────────────────────────────────────────────────

export const TranslationsQuery = z.object({
  version: z.coerce.number().int().min(0).default(0).openapi({ description: "The release the app already holds; 0 = none" }),
});

export const TranslationsResponse = z
  .object({
    version: z.number().int(),
    changed: z.boolean(),
    entries: z
      .object({ en: texts, ar: texts, fr: texts, ch: texts })
      .optional()
      .openapi({ description: "Only when changed: every published text, replacing the app's copy" }),
  })
  .openapi("AppTranslations");

// ─── Staff (tag admin-app-preferences) ───────────────────────────────

export const AppTextProblem = z
  .object({
    code: z.enum(["unknown_key", "removed_key", "no_built_in", "blank", "too_long", "nesting", "placeholders"]),
    missing: z.array(z.string()).optional(),
    extra: z.array(z.string()).optional(),
  })
  .openapi("AppTextProblem");

const cell = z
  .object({
    built_in: z.string().nullable(),
    draft: z
      .object({
        value: z.string(),
        base_value: z.string(),
        updated_at: z.string(),
        updated_by: z.string().nullable(),
      })
      .nullable(),
    live: z.string().nullable(),
    unpublished: z.boolean(),
    built_in_changed: z.boolean(),
  })
  .openapi("AppTextCell");

export const AppTextRow = z
  .object({
    key: z.string(),
    removed: z.boolean(),
    langs: z.object({ en: cell, ar: cell, fr: cell, ch: cell }),
  })
  .openapi("AppTextRow");

export const ListAppTextQuery = z.object({
  search: z.string().trim().max(200).optional(),
  section: z.string().trim().max(100).optional(),
  status: z.enum(["all", "changed", "unpublished", "built_in_changed", "missing"]).default("all"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const ListAppTextResponse = z
  .object({
    rows: z.array(AppTextRow),
    sections: z.array(z.string()),
    live_version: z.number().int(),
    unpublished_count: z.number().int(),
    fuzzy: z.boolean().openapi({ description: "No exact match: these are the closest texts" }),
    pagination: PaginationSchema,
  })
  .openapi("AppTextList");

export const SaveAppTextBody = z.object({
  key: z.string().min(1).max(300),
  lang,
  // Over-long text is answered as a 422 problem, like the other rules.
  value: z.string().max(APP_TEXT_MAX * 10),
  expected_updated_at: z.string().nullable(),
});

export const ResetAppTextBody = z.object({
  key: z.string().min(1).max(300),
  lang,
  expected_updated_at: z.string(),
});

export const AppTextRowResponse = z.object({ row: AppTextRow }).openapi("AppTextRowResponse");

export const AppTextStale = ErrorSchema.extend({ code: z.literal("stale"), row: AppTextRow }).openapi("AppTextStale");
export const AppTextInvalid = ErrorSchema.extend({ code: z.literal("invalid"), problem: AppTextProblem }).openapi("AppTextInvalid");

export const AppTextChangesResponse = z
  .object({
    live_version: z.number().int(),
    changes: z.array(
      z
        .object({
          key: z.string(),
          lang,
          before: z.string(),
          after: z.string(),
          reset: z.boolean(),
          built_in: z.string(),
          problem: AppTextProblem.nullable(),
        })
        .openapi("AppTextChange")
    ),
  })
  .openapi("AppTextChanges");

export const PublishAppTextBody = z.object({
  expected_version: z.number().int().min(0),
  note: z.string().trim().max(500).nullable(),
});

export const AppTextPublishInvalid = ErrorSchema.extend({
  code: z.literal("invalid"),
  problems: z.array(z.object({ key: z.string(), lang, problem: AppTextProblem })),
}).openapi("AppTextPublishInvalid");

export const AppTextRelease = z
  .object({
    version: z.number().int(),
    note: z.string().nullable(),
    restored_from: z.number().int().nullable(),
    published_at: z.string(),
    published_by: z.string().nullable(),
    entry_count: z.number().int(),
  })
  .openapi("AppTextRelease");

export const AppTextReleaseResponse = z.object({ release: AppTextRelease }).openapi("AppTextReleaseResponse");

export const ListAppTextReleasesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const ListAppTextReleasesResponse = z
  .object({
    releases: z.array(AppTextRelease),
    live_version: z.number().int(),
    pagination: PaginationSchema,
  })
  .openapi("AppTextReleases");

export const AppTextVersionParam = z.object({
  version: z.coerce.number().int().min(1).openapi({ param: { name: "version", in: "path" } }),
});

export const RestoreAppTextBody = z.object({ expected_version: z.number().int().min(0) });

// ─── Tutorial videos (per role) ──────────────────────────────────────

const TutorialRoleEnum = z.enum(["customer", "merchant", "rider", "agent"]);
const LocalizedTitle = z.object({
  en: z.string().trim().min(1).max(120),
  fr: z.string().trim().max(120).optional(),
  ar: z.string().trim().max(120).optional(),
});
const LocalizedDescription = z.object({
  en: z.string().trim().max(400).optional(),
  fr: z.string().trim().max(400).optional(),
  ar: z.string().trim().max(400).optional(),
});

export const TutorialVideoSchema = z
  .object({
    id: z.string(),
    role: TutorialRoleEnum,
    title: LocalizedTitle,
    description: LocalizedDescription,
    youtube_id: z.string(),
    duration_seconds: z.number().int().nullable(),
    sort_order: z.number().int(),
  })
  .openapi("TutorialVideo");

export const TutorialsQuery = z.object({ role: TutorialRoleEnum });
export const TutorialsResponse = z.object({ videos: z.array(TutorialVideoSchema) }).openapi("TutorialsResponse");

export const AdminTutorialSchema = TutorialVideoSchema.extend({
  is_active: z.boolean(),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi("AdminTutorialVideo");
export const AdminTutorialListResponse = z
  .object({ videos: z.array(AdminTutorialSchema) })
  .openapi("AdminTutorialListResponse");
export const AdminTutorialResponse = z.object({ video: AdminTutorialSchema }).openapi("AdminTutorialResponse");

const tutorialBase = z.object({
  role: TutorialRoleEnum,
  title: LocalizedTitle,
  description: LocalizedDescription.optional(),
  /** A YouTube link or the 11-character id. */
  youtube: z.string().trim().min(1).max(300),
  duration_seconds: z.number().int().min(1).max(36000).nullable().optional(),
  sort_order: z.number().int().min(0).max(100000).optional(),
  is_active: z.boolean().optional(),
});
export const CreateTutorialBody = tutorialBase.openapi("CreateTutorialBody");
export const UpdateTutorialBody = tutorialBase.partial().openapi("UpdateTutorialBody");
export const TutorialOkResponse = z.object({ ok: z.literal(true) }).openapi("TutorialOk");
