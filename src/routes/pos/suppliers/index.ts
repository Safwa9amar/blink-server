// POS "suppliers" + purchases endpoints (domain D3). Mounted at /pos/suppliers (routes/pos/index.ts).
// Conventions + helpers: ../README.md. Static paths are registered before `/{id}`.
//   suppliers CRUD ............ crud.ts      payments / credits ... ledger.ts
//   purchase orders ........... orders.ts    direct purchases ..... direct.ts
//   product search + history .. products.ts
//   new-PO scan/search/usual .. purchase.ts
import { router } from "../../../openapi";
import crud from "./crud";
import direct from "./direct";
import ledger from "./ledger";
import orders from "./orders";
import products from "./products";
import purchase from "./purchase";

const app = router();

app.route("/", products);
app.route("/", purchase);
app.route("/", orders);
app.route("/", direct);
app.route("/", ledger);
app.route("/", crud);

export default app;
