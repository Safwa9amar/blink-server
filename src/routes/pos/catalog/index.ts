// POS "catalog" endpoints — mounted at /pos/catalog (routes/pos/index.ts).
// The catalog is the Blink store's own store_products (+ pos_barcodes): edits made
// in the merchant app show here immediately (nothing is cached).
// Conventions + helpers: ../README.md.
import { router } from "../../../openapi";
import categories from "./categories";
import imageImport from "./image-import";
import library from "./library";
import productsRead from "./products-read";
import productsWrite from "./products-write";
import stock from "./stock";

const app = router();

// Order matters: the static /products/* paths (low-stock, expiring, export,
// barcode/{code}, import, delete-many) are registered before /products/{id}.
app.route("/", productsRead);
app.route("/", productsWrite);
app.route("/", categories);
app.route("/", library);
app.route("/", imageImport);
app.route("/", stock);

export default app;
