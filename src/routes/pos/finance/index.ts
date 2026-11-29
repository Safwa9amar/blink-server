// POS "finance" endpoints (domain D5) — mounted at /pos/finance (routes/pos/index.ts).
// Expenses + categories, other income (capital entries) + categories, people totals.
import { router } from "../../../openapi";
import { expenseCategories, incomeCategories } from "./categories";
import expenses from "./expenses";
import income from "./income";
import people from "./people";

const app = router();

app.route("/", expenseCategories);
app.route("/", incomeCategories);
app.route("/", expenses);
app.route("/", income);
app.route("/", people);

export default app;
