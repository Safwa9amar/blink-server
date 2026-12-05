// /pos/invoice-scans — scan a supplier invoice into a purchase. Spec:
// safwanPos docs/superpowers/specs/2026-12-05-pos-invoice-scan-design.md. Engine: src/lib/invoice-scan.
// The /phone/{token} endpoints are public (the token is the credential): see PUBLIC in ../index.ts.
import { router } from "../../../openapi";
import links from "./links";
import scans from "./scans";

const app = router();
// links before scans so "/links" is not read as a scan id.
app.route("/", links);
app.route("/", scans);

export default app;
