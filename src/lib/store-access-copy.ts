// Notifications for private-store access, in en / fr / ar. Sent as type
// "alert" with `payload.kind`, which the apps switch on:
//   store_access_request  → merchant: a customer asks to join the store
//   store_access_granted  → customer: you can now see the store's catalog
import { createNotification } from "./notifications";

type Copy = { title: string; description: string };
export type StoreAccessCopy = { en: Copy; fr: Copy; ar: Copy };

export type StoreAccessEvent =
  | { kind: "store_access_request"; store: string; store_id: string; customer: string }
  | { kind: "store_access_granted"; store: string; store_id: string };

export const merchantCustomersHref = (storeId: string) =>
  `/(merchant)/my-store/store-settings/customers?store_id=${storeId}`;
export const customerStoreHref = (storeId: string) => `/(customer)/marketplace/store/${storeId}`;

export function storeAccessCopy(e: StoreAccessEvent): StoreAccessCopy {
  switch (e.kind) {
    case "store_access_request":
      return {
        en: { title: "New access request", description: `${e.customer} wants to see ${e.store}. Review the request in your customers list.` },
        fr: { title: "Nouvelle demande d'accès", description: `${e.customer} souhaite accéder à ${e.store}. Consultez la demande dans votre liste de clients.` },
        ar: { title: "طلب وصول جديد", description: `يرغب ${e.customer} في الاطلاع على ${e.store}. راجع الطلب في قائمة عملائك.` },
      };
    case "store_access_granted":
      return {
        en: { title: "Access granted", description: `You can now see and order from ${e.store}.` },
        fr: { title: "Accès accordé", description: `Vous pouvez maintenant consulter et commander chez ${e.store}.` },
        ar: { title: "تم منحك الوصول", description: `يمكنك الآن تصفح ${e.store} والطلب منه.` },
      };
  }
}

export function storeAccessHref(e: StoreAccessEvent): string {
  return e.kind === "store_access_request" ? merchantCustomersHref(e.store_id) : customerStoreHref(e.store_id);
}

/** Tell the store owner a customer asked to join (best effort, never throws). */
export function notifyStoreAccessRequest(p: {
  ownerId: string;
  storeId: string;
  storeName: string;
  customerName: string;
}) {
  const event: StoreAccessEvent = { kind: "store_access_request", store: p.storeName, store_id: p.storeId, customer: p.customerName };
  const { en, fr, ar } = storeAccessCopy(event);
  return createNotification({
    userId: p.ownerId,
    role: "merchant",
    type: "alert",
    title: en.title,
    description: en.description,
    contentEng: en,
    contentFr: fr,
    contentAr: ar,
    href: storeAccessHref(event),
    payload: { kind: event.kind, store_id: p.storeId },
  }).catch(() => null);
}

/** Tell a customer they can now see the store (best effort, never throws). */
export function notifyStoreAccessGranted(p: { userId: string; storeId: string; storeName: string }) {
  const event: StoreAccessEvent = { kind: "store_access_granted", store: p.storeName, store_id: p.storeId };
  const { en, fr, ar } = storeAccessCopy(event);
  return createNotification({
    userId: p.userId,
    role: "customer",
    type: "alert",
    title: en.title,
    description: en.description,
    contentEng: en,
    contentFr: fr,
    contentAr: ar,
    href: storeAccessHref(event),
    payload: { kind: event.kind, store_id: p.storeId },
  }).catch(() => null);
}
