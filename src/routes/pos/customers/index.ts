// POS "customers" endpoints — mounted at /pos/customers (routes/pos/index.ts).
// Customers CRUD + detail/statement, payments / write-offs / voids, reminders, debts overview.
import { router } from "../../../openapi";
import crud from "./crud";
import debts from "./debts";
import payments from "./payments";

const app = router();

// Static paths (/debts, /payments/{id}/void) before the "/{id}" routes.
app.route("/", debts);
app.route("/", payments);
app.route("/", crud);

export default app;
