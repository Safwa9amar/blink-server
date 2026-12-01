// Blink Library categories for supermarket goods, and the classifier that files
// a scraped product (its name + the source shop's own categories) under one of
// them. `nameEn` is the language-stable key products reference
// (library_products.category); `icon` is an SF-Symbol name that BOTH the
// dashboard (src/components/ui/cat-icons.ts) and the mobile app
// (components/ui/icon-symbol.tsx) can draw.

import { foldSearchText } from "../lib/search-text";

export interface LibraryCategoryDef {
  nameEn: string;
  nameFr: string;
  nameAr: string;
  slug: string;
  icon: string;
  sortOrder: number;
}

// "Fresh" (the original seed category) was split into "Fruits & Vegetables"
// and "Meat & Fish" (eggs → Dairy, olives → Food) and is now inactive.
// "Pasta" (العجائن) and "Grains & Legumes" (الحبوب والبقوليات) were carved out
// of "Food" — see refineFood().
export const LIBRARY_CATEGORIES: LibraryCategoryDef[] = [
  { nameEn: "Food", nameFr: "Épicerie", nameAr: "مواد غذائية", slug: "food", icon: "frying.pan.fill", sortOrder: 1 },
  { nameEn: "Pasta", nameFr: "Pâtes & couscous", nameAr: "العجائن", slug: "pasta", icon: "fork.knife", sortOrder: 2 },
  { nameEn: "Grains & Legumes", nameFr: "Céréales & légumes secs", nameAr: "الحبوب والبقوليات", slug: "grains-legumes", icon: "laurel.leading", sortOrder: 3 },
  { nameEn: "Drinks", nameFr: "Boissons", nameAr: "مشروبات", slug: "drinks", icon: "cup.and.saucer.fill", sortOrder: 4 },
  { nameEn: "Dairy", nameFr: "Produits laitiers", nameAr: "الألبان ومشتقاتها", slug: "dairy", icon: "leaf.circle.fill", sortOrder: 5 },
  { nameEn: "Snacks", nameFr: "Biscuits & confiserie", nameAr: "حلويات ومقرمشات", slug: "snacks", icon: "gift.fill", sortOrder: 6 },
  { nameEn: "Fruits & Vegetables", nameFr: "Fruits & légumes", nameAr: "خضر وفواكه", slug: "fruits-vegetables", icon: "carrot.fill", sortOrder: 7 },
  { nameEn: "Meat & Fish", nameFr: "Viandes, volailles & poissons", nameAr: "لحوم ودواجن وأسماك", slug: "meat-fish", icon: "fish.fill", sortOrder: 8 },
  { nameEn: "Household", nameFr: "Entretien maison", nameAr: "منظفات ومستلزمات المنزل", slug: "household", icon: "bubbles.and.sparkles.fill", sortOrder: 9 },
  { nameEn: "Baby", nameFr: "Bébé", nameAr: "مستلزمات الرضع", slug: "baby", icon: "teddybear.fill", sortOrder: 10 },
  { nameEn: "Personal Care", nameFr: "Hygiène & beauté", nameAr: "العناية الشخصية", slug: "personal-care", icon: "wand.and.sparkles", sortOrder: 11 },
];

/** Lowercase, accents stripped, `en:`-style taxonomy prefixes and punctuation → spaces. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b[a-z]{2}:/g, " ")
    .replace(/[^a-z0-9؀-ۿ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Not supermarket goods — never imported. */
const EXCLUDE =
  /\b(meubles?|decorations?|electromenager|outillage|outils? de mesures?|electricite|orthopedie|chaussures?|vetements?|telephones?|informatique|bijoux|jouets?)\b/;

/** Ordered rules: the first category whose pattern hits wins. */
const RULES: [category: string, pattern: RegExp][] = [
  ["Baby", /\b(bebe|bebes|couches?|nourrissons?|infant|infants|baby|babies|baby foods?|lait 1er age|2eme age)\b/],
  [
    "Personal Care",
    /\b(cosmetiques?|cosmetics?|gel douche|shower|parfums?|deo|deodorants?|hygiene feminine|serviettes? hygieniques?|shampo+ings?|shampoo|apres shampoing|dentifrices?|toothpaste|brosse a dents|rasoirs?|mousse a raser|cremes? (visage|mains|corps)|soins?|parapharmaceutique|huiles? (essentielles?|naturelles?)|hydrolats?|macerats?|lavage main|savon liquide mains|maquillage|coloration|beauty)\b/,
  ],
  [
    "Household",
    /\b(detergents?|lessives?|javel|degraissants?|desodorisants?|insecticides?|entretien maison|accessoires de menage|lave vitres?|nettoyants?|liquide vaisselle|vaisselle|papiers?|essuie tout|mouchoirs?|emballages?|sacs poubelle|eponges?|serpilleres?|adoucissants?|household)\b/,
  ],
  // Dried legumes before "legumes" (Fruits & Vegetables).
  ["Grains & Legumes", /\b(legumes secs|dried legumes|pulses|legumineuses)\b/],
  // Dry goods before "fruits"/"legumes" so they don't land in Fresh; baking
  // aids before Drinks ("bicarbonate of soda").
  [
    "Food",
    /\b(fruits secs|dried fruits|nuts|dattes|amandes|noix|cacahuetes|food additives|bicarbonates?|levures?|baking)\b/,
  ],
  // Chocolate bars before Dairy ("milk chocolates").
  ["Snacks", /\b(milk chocolates?|chocolate bars?|candy chocolate bars?|tablettes? de chocolat|chocolates? with)\b/],
  [
    "Meat & Fish",
    /\b(boucherie|charcuterie|viandes?|meats?|poulets?|volailles?|poultry|chicken|dinde|turkey|escalopes?|merguez|cachir|kachir|agneau|mouton|lamb|boeuf|beef|veau|veal|hachee?s?|foie|abats|poissons?|fish|seafood|crevettes?|shrimps?|calamars?|sardines? fraiches?)\b/,
  ],
  [
    "Fruits & Vegetables",
    /\b(fruits? et legumes|fruits|legumes|fresh fruits?|fresh vegetables?|vegetables?|herbes aromatiques|salades?|fresh)\b/,
  ],
  [
    "Dairy",
    /\b(lait|laits|milks?|fromages?|cheeses?|yaourts?|yogh?o?urts?|cremes? fraiches?|cremes? liquides?|beurres?|butters?|dairies|dairy|desserts lactes|camembert|leben|lben|raib|danette|oeufs|eggs)\b/,
  ],
  [
    "Drinks",
    /\b(boissons?|beverages?|eaux?|waters?|jus|juices?|nectars?|sirops?|syrups?|sodas?|colas?|limonades?|cafes?|coffees?|thes|teas?|tea based|infusions?|energy drinks?)\b/,
  ],
  [
    "Snacks",
    /\b(biscuits?|cookies?|chocolats?|chocolates?|confiseries?|confectioneries?|bonbons?|candies|chips|crisps|gaufrettes?|wafers?|gateaux|cakes?|snacks?|chewing gums?|pates a tartiner|spreads?|madeleines?|barres?)\b/,
  ],
  [
    "Food",
    /\b(pates|pasta|semoules?|couscous|farines?|flours?|riz|rice|lentilles?|haricots?|pois chiches?|huiles?|oils?|vinaigres?|margarines?|conserves?|conserveries?|canned|epices?|spices?|condiments?|sauces?|mayonnaises?|ketchup|harissa|sucres?|sugars?|sel|salt|tomates? concentrees?|confitures?|jams?|miels?|honey|cereales?|cereals?|levures?|vermicelles?|noodles|soupes?|bouillons?|plant based foods|groceries|epicerie|meals|cuisine|patisseries?|sans gluten|regimes?|olives)\b/,
  ],
];

const matching = (text: string) =>
  text ? [...new Set(RULES.filter(([, p]) => p.test(text)).map(([c]) => c))] : [];

/**
 * The library category for a product, or null when it isn't supermarket goods
 * (or nothing matches). The shop's own categories are curated, so they lead;
 * when they span several (e.g. "Cafés et Sucres"), the name breaks the tie.
 * With no usable shop category, the name alone decides.
 */
export function classifyProduct(name: string, sourceCategories: string[]): string | null {
  const nameText = normalizeText(name);
  const catText = normalizeText(sourceCategories.join(" | "));
  if (EXCLUDE.test(catText) || EXCLUDE.test(nameText)) return null;
  const fromCats = matching(catText);
  const fromName = matching(nameText);
  const category =
    fromCats.length > 1 ? (fromCats.find((c) => fromName.includes(c)) ?? fromCats[0]) : (fromCats[0] ?? fromName[0] ?? null);
  return category === "Food" ? (refineFood(name, sourceCategories) ?? "Food") : category;
}

// ─── Pasta / Grains & Legumes, carved out of the general grocery aisle ──

/** Stays in Food even when it names pasta or a grain: sauces, stock, spices, flour, semolina, soup mixes. */
const STAPLE_EXCLUDE =
  /\b(sauces?|pesto|bouillons?|epices?|assaisonnements?|ras el hanout|vinaigres?|farines?|flours?|semoules?|galettes?|soupes?|chorba|cereales? petit dejeuner|corn flakes|biscuits?|biscottes?|cookies?|gateaux|cakes?|barres?|crackers?|creme de riz|ice creams?|glaces?|choco\w*|huiles?|oils?|dattes|vermicelles? (de )?sucre)\b/;
const PASTA =
  /\b(pates(?! a tartiner)|pasta|spaghett[io]s?|macaronis?|penne|coquillettes?|torsades?|tagliatelles?|fusilli|farfalle|lasagnes?|vermicelles?|cheveux d ange|langues? d oiseaux?|plombs|coudes?|couscous|berkoukes|mhamsa|rechta|tlitli|trida|noodles|nouilles|ramen)\b/;
const GRAINS =
  /\b(riz|rice|basmati|lentilles?|lentils?|haricots? (secs|blancs|rouges|lingots|coco)|white beans|kidney beans|pois chiches?|chickpeas?|pois casses|split peas|feves seches|legumes secs|pulses|ble dur|ble tendre|ble concasse|grains? de ble|wheat grains?|orge|barley|frik|freekeh|boulgour|bulgur|flocons d avoine|avoine|oats|quinoa|sorgho|popcorn|pop corn)\b/;

// Arabic, folded (search-text.ts): a word may carry و/ب/ل/ك/ف and/or ال.
const AR_WORD = (words: string) => new RegExp(`(^|\\s)[وبلكف]?(ال)?(${words})(\\s|$)`);
const AR_EXCLUDE = AR_WORD("صلصه|مرق|توابل|بهارات|خل|دقيق|فرينه|سميد|سميده|شربه|حساء|شوربه|بسكويت|كوكيز|كعك|حلوى|كريمه|مثلجات|شوكولاته|زيت|معجون|تمر|سكر");
const AR_PASTA = AR_WORD("معكرونه|مكرونه|عجائن|عجاين|سباغيتي|سباجيتي|شعريه|كسكس|كسكسي|بركوكس|مقطفه|رشته|تليتلي|لازانيا|نودلز");
const AR_GRAINS = AR_WORD("ارز|عدس|حمص|فاصوليا|فاصولياء|لوبيا(?! خضراء)|فول يابس|فول جاف|جلبانه يابسه|بازلاء مجففه|قمح|شعير|فريك|برغل|بلغور|شوفان|كينوا|فشار");

/**
 * Is a general-grocery (Food) product really pasta or a grain/legume? By its
 * French/English text (name + shop categories) and its Arabic name. Null when
 * it stays in Food (including sauces, stock, flour and semolina).
 */
export function refineFood(name: string, sourceCategories: string[] = [], nameAr = ""): "Pasta" | "Grains & Legumes" | null {
  // A mixed aisle ("Pâtes et Epicerie") says nothing about the product: only
  // specific shop categories count.
  const cats = normalizeText(sourceCategories.filter((c) => !/epicerie/.test(normalizeText(c))).join(" | "));
  const latin = normalizeText(name);
  const arabic = foldSearchText(`${name} ${nameAr}`).replace(/[^\u0600-\u06ff\s]/g, " ").replace(/\s+/g, " ");
  if (STAPLE_EXCLUDE.test(latin) || AR_EXCLUDE.test(arabic)) return null;
  // The product's own name decides first; the shop's aisle only when the name is silent.
  if (GRAINS.test(latin) || AR_GRAINS.test(arabic)) return PASTA.test(latin) || AR_PASTA.test(arabic) ? "Pasta" : "Grains & Legumes";
  if (PASTA.test(latin) || AR_PASTA.test(arabic)) return "Pasta";
  if (STAPLE_EXCLUDE.test(cats)) return null;
  if (PASTA.test(cats)) return "Pasta";
  if (GRAINS.test(cats)) return "Grains & Legumes";
  return null;
}

const CATEGORY_NAMES = new Set(LIBRARY_CATEGORIES.map((c) => c.nameEn));

/** A source that already files its products under a library category (curated lists). */
export const isLibraryCategory = (name: string | undefined) => !!name && CATEGORY_NAMES.has(name);
