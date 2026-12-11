import { auth } from "../../middleware/auth";
import { router } from "../../openapi";
import admin from "./admin";
import adminFlexy from "./admin-flexy";
import adminLedger from "./admin-ledger";
import adminSettings from "./admin-settings";
import adminTransactions from "./admin-transactions";
import adminWallets from "./admin-wallets";
import entries from "./entries";
import offers from "./offers";
import settings from "./settings";
import wallet from "./wallet";

const app = router();

// Staff routes carry their own requireStaffRole guard; the app-facing reads
// only need a signed-in user (offers / wallet: rider, customer).
app.use("/*", auth);
app.route("/", admin);
app.route("/", adminSettings);
app.route("/", adminWallets);
app.route("/", adminTransactions);
app.route("/", adminLedger);
app.route("/", adminFlexy);
// App-facing reads (settings: any signed-in role; offers + wallet: rider / customer).
app.route("/", settings);
app.route("/", offers);
app.route("/", wallet);
app.route("/", entries);

export default app;
