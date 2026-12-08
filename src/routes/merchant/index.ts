import { auth, requireRole } from "../../middleware/auth";
import { requireVerifiedPartner, MERCHANT_ONBOARDING } from "../../lib/verified-account";
import { router } from "../../openapi";
import storesList from "./stores-list";
import storesCreate from "./stores-create";
import storesDetail from "./stores-detail";
import storesUpdate from "./stores-update";
import storesResubmit from "./stores-resubmit";
import productsList from "./products-list";
import productsCreate from "./products-create";
import productsUpdate from "./products-update";
import productsDelete from "./products-delete";
import priceHistory from "./price-history";
import adminPriceChanges from "./admin-price-changes";
import library from "./library";
import libraryMatch from "./library-match";
import adminLibrary from "./admin-library";
import packsList from "./packs-list";
import packsCreate from "./packs-create";
import packsUpdate from "./packs-update";
import packsDelete from "./packs-delete";
import ordersList from "./orders-list";
import ordersAction from "./orders-action";
import earnings from "./earnings";
import dues from "./dues";
import duesPay from "./dues-pay";
import dashboard from "./dashboard";
import dashboardGlobal from "./dashboard-global";
import uploads from "./uploads";
import adminReview from "./admin-review";
import adminCatalogReview from "./admin-catalog-review";
import adminPacks from "./admin-packs";
import adminDues from "./admin-dues";
import packsSuggestions from "./packs-suggestions";
import requiredActions from "./required-actions";
import ordersDetail from "./orders-detail";
import ordersRiders from "./orders-riders";
import ordersAssign from "./orders-assign";
import ordersOffer from "./orders-offer";
import ordersReply from "./orders-reply";
import drivers from "./drivers";
import customers from "./customers";
import categories from "./categories";
import strategy from "./strategy";
import posHandoff from "./pos-handoff";
import perks from "./perks";

const app = router();

app.use("/*", auth);
// Staff endpoints (/merchant/admin/*) carry their own staff guard —
// requireStaffRole (store review: ops / hr; catalog review + pack editor:
// commerce; dues: finance); everything else is the merchant app.
// A POS token (accepted by `auth` on /merchant/orders* only) was already checked
// as merchant + active store, so a merchant whose ACTIVE app role is customer
// still passes; the role/verification guards read users.role and would refuse them.
app.use("/*", async (c, next) => {
  if (c.get("pos")) return next();
  if (c.req.path.includes("/merchant/admin/")) return next();
  return requireRole("merchant")(c, next);
});
const verifiedPartner = requireVerifiedPartner({ prefix: "/merchant", allow: MERCHANT_ONBOARDING, skip: "/admin/" });
app.use("/*", (c, next) => (c.get("pos") ? next() : verifiedPartner(c, next)));

// Each endpoint lives in its own file and is mounted at the router root.
app.route("/", storesList);
app.route("/", storesCreate);
app.route("/", storesDetail);
app.route("/", storesUpdate);
app.route("/", storesResubmit);
app.route("/", productsList);
app.route("/", productsCreate);
app.route("/", productsUpdate);
app.route("/", productsDelete);
app.route("/", priceHistory);
app.route("/", library);
app.route("/", libraryMatch);
app.route("/", packsList);
app.route("/", packsCreate);
app.route("/", packsUpdate);
app.route("/", packsDelete);
app.route("/", packsSuggestions);
app.route("/", ordersList);
app.route("/", ordersRiders);
app.route("/", ordersAssign);
app.route("/", ordersOffer);
app.route("/", ordersReply);
app.route("/", ordersDetail);
app.route("/", ordersAction);
app.route("/", drivers);
app.route("/", customers);
app.route("/", categories);
app.route("/", strategy);
app.route("/", earnings);
app.route("/", dues);
app.route("/", duesPay);
app.route("/", dashboardGlobal);
app.route("/", dashboard);
app.route("/", uploads);
app.route("/", posHandoff);
app.route("/", perks);
app.route("/", requiredActions);
app.route("/", adminReview);
app.route("/", adminCatalogReview);
app.route("/", adminLibrary);
app.route("/", adminPriceChanges);
app.route("/", adminPacks);
app.route("/", adminDues);

export default app;
