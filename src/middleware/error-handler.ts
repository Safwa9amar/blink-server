import type { ErrorHandler } from "hono";

export const errorHandler: ErrorHandler = (err, c) => {
  // Zod v4 uses `issues`, v3 uses `errors`
  if (err.name === "ZodError" && "issues" in err) {
    const issues = (err as any).issues as Array<{ path: (string | number)[]; message: string }>;
    return c.json(
      {
        error: "Validation error",
        details: issues.map((e) => ({
          path: e.path.join("."),
          message: e.message,
        })),
      },
      400
    );
  }

  // POS endpoints before POS_JWT_SECRET is set (src/lib/pos-auth.ts).
  if (err.name === "PosNotConfigured") {
    return c.json({ error: "Blink POS is not configured", code: "pos_not_configured" }, 503);
  }

  console.error("[Error]", err.message, err.stack);

  return c.json(
    { error: "Internal server error" },
    500
  );
};
