// Loose fresh goods every Algerian greengrocer (خضار) and butcher (جزار) sells
// (plus the dry pasta / grain / legume staples of every épicerie)
// by weight — no barcode, no brand, so no shop or Open Food Facts lists them.
// Curated by hand in the three app languages (Algerian Arabic usage), filed
// directly under their library category. Photos come from the Wikipedia
// article's lead image (Wikimedia Commons, free licences) via the REST summary.
import type { ScrapedProduct } from "../scrapers/types";
import { makeProduct, sleep } from "../scrapers/utils";

interface FreshItem {
  fr: string;
  en: string;
  ar: string;
  unit: string;
  /** English Wikipedia article whose lead image is the photo. */
  wiki: string;
  /** Already in the library when its category has a product named with one of these. */
  existsIf?: string[];
}

const FRUITS_VEGETABLES: FreshItem[] = [
  { fr: "Tomate", en: "Tomato", ar: "طماطم", unit: "1 kg", wiki: "Tomato" },
  { fr: "Pomme de terre", en: "Potato", ar: "بطاطا", unit: "1 kg", wiki: "Potato" },
  { fr: "Oignon", en: "Onion", ar: "بصل", unit: "1 kg", wiki: "Onion" },
  { fr: "Ail", en: "Garlic", ar: "ثوم", unit: "1 kg", wiki: "Garlic" },
  { fr: "Carotte", en: "Carrot", ar: "جزر", unit: "1 kg", wiki: "Carrot" },
  { fr: "Courgette", en: "Zucchini", ar: "قرعة (كوسة)", unit: "1 kg", wiki: "Zucchini" },
  { fr: "Poivron", en: "Bell pepper", ar: "فلفل حلو", unit: "1 kg", wiki: "Bell pepper" },
  { fr: "Piment", en: "Chili pepper", ar: "فلفل حار", unit: "1 kg", wiki: "Chili pepper" },
  { fr: "Aubergine", en: "Eggplant", ar: "باذنجان", unit: "1 kg", wiki: "Eggplant" },
  { fr: "Concombre", en: "Cucumber", ar: "خيار", unit: "1 kg", wiki: "Cucumber" },
  { fr: "Laitue", en: "Lettuce", ar: "خس", unit: "1 pièce", wiki: "Lettuce" },
  { fr: "Navet", en: "Turnip", ar: "لفت", unit: "1 kg", wiki: "Turnip" },
  { fr: "Betterave", en: "Beetroot", ar: "شمندر (بنجر)", unit: "1 kg", wiki: "Beetroot" },
  { fr: "Chou-fleur", en: "Cauliflower", ar: "قرنبيط (شيفلور)", unit: "1 kg", wiki: "Cauliflower" },
  { fr: "Chou", en: "Cabbage", ar: "كرنب (ملفوف)", unit: "1 kg", wiki: "Cabbage" },
  { fr: "Haricots verts", en: "Green beans", ar: "لوبيا خضراء", unit: "1 kg", wiki: "Green bean" },
  { fr: "Petits pois", en: "Green peas", ar: "جلبانة", unit: "1 kg", wiki: "Pea" },
  { fr: "Fèves", en: "Broad beans", ar: "فول أخضر", unit: "1 kg", wiki: "Vicia faba" },
  { fr: "Artichaut", en: "Artichoke", ar: "قرنون", unit: "1 kg", wiki: "Artichoke" },
  { fr: "Cardon", en: "Cardoon", ar: "خرشف", unit: "1 kg", wiki: "Cardoon" },
  { fr: "Fenouil", en: "Fennel", ar: "بسباس", unit: "1 kg", wiki: "Fennel" },
  { fr: "Céleri", en: "Celery", ar: "كرافس", unit: "1 botte", wiki: "Celery" },
  { fr: "Persil", en: "Parsley", ar: "معدنوس", unit: "1 botte", wiki: "Parsley" },
  { fr: "Coriandre", en: "Coriander", ar: "قصبر", unit: "1 botte", wiki: "Coriander" },
  { fr: "Menthe", en: "Mint", ar: "نعناع", unit: "1 botte", wiki: "Mentha" },
  { fr: "Épinards", en: "Spinach", ar: "سبانخ", unit: "1 kg", wiki: "Spinach" },
  { fr: "Blettes", en: "Chard", ar: "سلق", unit: "1 kg", wiki: "Chard" },
  { fr: "Citrouille", en: "Pumpkin", ar: "قرع أحمر (كابويا)", unit: "1 kg", wiki: "Pumpkin" },
  { fr: "Patate douce", en: "Sweet potato", ar: "بطاطا حلوة", unit: "1 kg", wiki: "Sweet potato" },
  { fr: "Gombo", en: "Okra", ar: "بامية", unit: "1 kg", wiki: "Okra" },
  { fr: "Radis", en: "Radish", ar: "فجل", unit: "1 botte", wiki: "Radish" },
  { fr: "Poireau", en: "Leek", ar: "كراث (بورو)", unit: "1 kg", wiki: "Leek" },
  { fr: "Champignons de Paris", en: "Button mushrooms", ar: "فطر (شومبينيون)", unit: "1 kg", wiki: "Agaricus bisporus" },
  { fr: "Maïs", en: "Sweet corn", ar: "ذرة (مستورة)", unit: "1 kg", wiki: "Sweet corn" },
  { fr: "Pomme", en: "Apple", ar: "تفاح", unit: "1 kg", wiki: "Apple" },
  { fr: "Poire", en: "Pear", ar: "إجاص (لنجاص)", unit: "1 kg", wiki: "Pear" },
  { fr: "Orange", en: "Orange", ar: "برتقال (تشينة)", unit: "1 kg", wiki: "Orange (fruit)" },
  { fr: "Mandarine", en: "Mandarin", ar: "يوسفي (مندرين)", unit: "1 kg", wiki: "Mandarin orange" },
  { fr: "Clémentine", en: "Clementine", ar: "كليمونتين", unit: "1 kg", wiki: "Clementine" },
  { fr: "Citron", en: "Lemon", ar: "ليمون (قارص)", unit: "1 kg", wiki: "Lemon" },
  { fr: "Banane", en: "Banana", ar: "موز", unit: "1 kg", wiki: "Banana" },
  { fr: "Raisin", en: "Grapes", ar: "عنب", unit: "1 kg", wiki: "Grape" },
  { fr: "Pastèque", en: "Watermelon", ar: "دلاع", unit: "1 kg", wiki: "Watermelon" },
  { fr: "Melon", en: "Melon", ar: "بطيخ أصفر", unit: "1 kg", wiki: "Melon" },
  { fr: "Fraise", en: "Strawberry", ar: "فراولة (فريز)", unit: "1 kg", wiki: "Strawberry" },
  { fr: "Pêche", en: "Peach", ar: "خوخ", unit: "1 kg", wiki: "Peach" },
  { fr: "Abricot", en: "Apricot", ar: "مشمش", unit: "1 kg", wiki: "Apricot" },
  { fr: "Prune", en: "Plum", ar: "برقوق", unit: "1 kg", wiki: "Plum" },
  { fr: "Cerise", en: "Cherry", ar: "حب الملوك", unit: "1 kg", wiki: "Cherry" },
  { fr: "Figue", en: "Fig", ar: "كرموس (تين)", unit: "1 kg", wiki: "Common fig" },
  { fr: "Figue de Barbarie", en: "Prickly pear", ar: "كرموس النصارى (هندية)", unit: "1 kg", wiki: "Opuntia ficus-indica" },
  { fr: "Grenade", en: "Pomegranate", ar: "رمان", unit: "1 kg", wiki: "Pomegranate" },
  { fr: "Dattes Deglet Nour", en: "Deglet Nour dates", ar: "تمر دقلة نور", unit: "1 kg", wiki: "Deglet Nour" },
  { fr: "Coing", en: "Quince", ar: "سفرجل", unit: "1 kg", wiki: "Quince" },
  { fr: "Kaki", en: "Persimmon", ar: "كاكي", unit: "1 kg", wiki: "Persimmon" },
  { fr: "Nèfle", en: "Loquat", ar: "مزاح (زعرور)", unit: "1 kg", wiki: "Loquat" },
  { fr: "Kiwi", en: "Kiwi", ar: "كيوي", unit: "1 kg", wiki: "Kiwifruit" },
  { fr: "Avocat", en: "Avocado", ar: "أفوكا", unit: "1 kg", wiki: "Avocado" },
  { fr: "Ananas", en: "Pineapple", ar: "أناناس", unit: "1 pièce", wiki: "Pineapple" },
];

const MEAT_FISH: FreshItem[] = [
  { fr: "Viande de bœuf", en: "Beef", ar: "لحم البقر", unit: "1 kg", wiki: "Beef" },
  { fr: "Viande de veau", en: "Veal", ar: "لحم العجل", unit: "1 kg", wiki: "Veal" },
  { fr: "Viande d'agneau", en: "Lamb", ar: "لحم الخروف (العلوش)", unit: "1 kg", wiki: "Lamb and mutton" },
  { fr: "Viande hachée", en: "Minced meat", ar: "لحم مفروم (كفتة)", unit: "1 kg", wiki: "Ground meat" },
  { fr: "Côtelettes d'agneau", en: "Lamb chops", ar: "كوتليت الخروف", unit: "1 kg", wiki: "Chop (meat)" },
  { fr: "Gigot d'agneau", en: "Leg of lamb", ar: "فخذ الخروف", unit: "1 kg", wiki: "Leg of lamb" },
  { fr: "Épaule d'agneau", en: "Lamb shoulder", ar: "كتف الخروف", unit: "1 kg", wiki: "Shoulder (meat)" },
  { fr: "Foie de veau", en: "Veal liver", ar: "كبدة العجل", unit: "1 kg", wiki: "Liver (food)" },
  { fr: "Foie d'agneau", en: "Lamb liver", ar: "كبدة الخروف", unit: "1 kg", wiki: "Liver (food)" },
  { fr: "Tripes (douara)", en: "Tripe", ar: "دوارة", unit: "1 kg", wiki: "Tripe" },
  { fr: "Tête de mouton (bouzellouf)", en: "Sheep's head", ar: "بوزلوف (راس الخروف)", unit: "1 pièce", wiki: "Smalahove" },
  { fr: "Pieds de mouton", en: "Sheep's trotters", ar: "كرعين الخروف", unit: "1 kg", wiki: "Paya (food)" },
  { fr: "Merguez", en: "Merguez", ar: "مرقاز", unit: "1 kg", wiki: "Merguez" },
  { fr: "Poulet entier", en: "Whole chicken", ar: "دجاج كامل", unit: "1 kg", wiki: "Chicken as food" },
  { fr: "Escalope de poulet", en: "Chicken breast", ar: "إسكالوب الدجاج (صدر)", unit: "1 kg", wiki: "Chicken breast" },
  { fr: "Cuisses de poulet", en: "Chicken legs", ar: "أفخاذ الدجاج (كويسات)", unit: "1 kg", wiki: "Drumstick (poultry)" },
  { fr: "Ailes de poulet", en: "Chicken wings", ar: "أجنحة الدجاج", unit: "1 kg", wiki: "Chicken wing" },
  { fr: "Gésiers de poulet", en: "Chicken gizzards", ar: "قوانص الدجاج", unit: "1 kg", wiki: "Gizzard" },
  { fr: "Foie de volaille", en: "Chicken liver", ar: "كبدة الدجاج", unit: "1 kg", wiki: "Chicken liver" },
  { fr: "Escalope de dinde", en: "Turkey breast", ar: "إسكالوب الدندون", unit: "1 kg", wiki: "Turkey as food" },
  { fr: "Viande de chameau", en: "Camel meat", ar: "لحم الجمل", unit: "1 kg", wiki: "Camel meat" },
  { fr: "Lapin", en: "Rabbit", ar: "أرنب", unit: "1 kg", wiki: "Rabbit meat" },
  { fr: "Sardines fraîches", en: "Fresh sardines", ar: "سردين", unit: "1 kg", wiki: "Sardine" },
  { fr: "Merlan", en: "Whiting", ar: "ميرلان", unit: "1 kg", wiki: "Whiting (fish)" },
  { fr: "Crevettes", en: "Shrimp", ar: "قمبري (جمبري)", unit: "1 kg", wiki: "Shrimp" },
  { fr: "Dorade", en: "Sea bream", ar: "دوراد", unit: "1 kg", wiki: "Gilt-head bream" },
  { fr: "Rouget", en: "Red mullet", ar: "روجي (السلطان إبراهيم)", unit: "1 kg", wiki: "Red mullet" },
  { fr: "Calamar", en: "Squid", ar: "كالامار (حبار)", unit: "1 kg", wiki: "Squid as food" },
];

const EGGS: FreshItem[] = [
  { fr: "Œufs (plateau de 30)", en: "Eggs (tray of 30)", ar: "بيض (بلاطو 30)", unit: "30 pièces", wiki: "Egg as food" },
];

// Dry staples sold loose (en vrac) or by the kilo in every Algerian épicerie.
// Added only when the library doesn't already carry them (`existsIf`).
const PASTA_STAPLES: FreshItem[] = [
  { fr: "Spaghetti", en: "Spaghetti", ar: "سباغيتي", unit: "500 g", wiki: "Spaghetti", existsIf: ["spaghetti", "سباغيتي"] },
  { fr: "Coudes (macaroni)", en: "Elbow macaroni", ar: "معكرونة كوعية", unit: "500 g", wiki: "Macaroni", existsIf: ["coude", "macaroni", "كوعيه"] },
  { fr: "Vermicelle", en: "Vermicelli", ar: "شعيرية", unit: "500 g", wiki: "Vermicelli", existsIf: ["vermicelle", "شعيريه", "شعريه"] },
  { fr: "Langues d'oiseau", en: "Orzo", ar: "لسان العصفور", unit: "500 g", wiki: "Orzo", existsIf: ["langue", "لسان العصفور"] },
  { fr: "Couscous fin", en: "Fine couscous", ar: "كسكس رقيق", unit: "1 kg", wiki: "Couscous", existsIf: ["couscous fin", "كسكس رقيق"] },
  { fr: "Couscous moyen", en: "Medium couscous", ar: "كسكس متوسط", unit: "1 kg", wiki: "Couscous", existsIf: ["couscous moyen", "كسكس متوسط"] },
  { fr: "Couscous gros", en: "Coarse couscous", ar: "كسكس غليظ", unit: "1 kg", wiki: "Couscous", existsIf: ["couscous gros", "كسكس غليظ"] },
  { fr: "Couscous d'orge (mermez)", en: "Barley couscous", ar: "كسكس الشعير", unit: "1 kg", wiki: "Couscous", existsIf: ["couscous d orge", "كسكس الشعير"] },
  { fr: "Tlitli", en: "Tlitli pasta", ar: "طليطلي", unit: "500 g", wiki: "Orzo", existsIf: ["tlitli", "طليطلي"] },
  { fr: "Trida", en: "Trida pasta", ar: "تريدة", unit: "500 g", wiki: "Trida", existsIf: ["trida", "تريده"] },
  { fr: "Rechta", en: "Rechta noodles", ar: "رشتة", unit: "500 g", wiki: "Rechta", existsIf: ["rechta", "رشته"] },
  { fr: "Berkoukes (mhamsa)", en: "Berkoukes", ar: "بركوكس (محمصة)", unit: "500 g", wiki: "Berkoukes", existsIf: ["berkoukes", "mhamsa", "بركوكس", "محمصه"] },
  { fr: "Rougag pour chakhchoukha", en: "Chakhchoukha flatbread", ar: "رقاق الشخشوخة", unit: "500 g", wiki: "Chakhchoukha", existsIf: ["chakhchoukha", "rougag", "شخشوخه"] },
  { fr: "Lasagnes", en: "Lasagne", ar: "لازانيا", unit: "500 g", wiki: "Lasagne", existsIf: ["lasagne", "لازانيا"] },
];

const GRAINS_STAPLES: FreshItem[] = [
  { fr: "Riz", en: "Rice", ar: "أرز", unit: "1 kg", wiki: "Rice", existsIf: ["riz", "ارز"] },
  { fr: "Lentilles vertes", en: "Green lentils", ar: "عدس أخضر", unit: "1 kg", wiki: "Lentil", existsIf: ["lentilles vertes", "lentille vert", "عدس اخضر"] },
  { fr: "Lentilles rouges", en: "Red lentils", ar: "عدس أحمر", unit: "1 kg", wiki: "Masoor dal", existsIf: ["lentille rouge", "lentilles rouge", "corail", "عدس احمر", "عدس مرجاني"] },
  { fr: "Pois chiches", en: "Chickpeas", ar: "حمص", unit: "1 kg", wiki: "Chickpea", existsIf: ["pois chiche", "حمص"] },
  { fr: "Haricots blancs (loubia)", en: "White beans", ar: "لوبيا بيضاء (فاصوليا)", unit: "1 kg", wiki: "Navy bean", existsIf: ["haricot blanc", "haricots blancs", "فاصوليا بيضاء", "لوبيا بيضاء"] },
  { fr: "Haricots rouges", en: "Red kidney beans", ar: "فاصوليا حمراء", unit: "1 kg", wiki: "Kidney bean", existsIf: ["haricots rouges", "haricot rouge", "فاصوليا حمراء"] },
  { fr: "Pois cassés", en: "Split peas", ar: "جلبانة مكسرة", unit: "1 kg", wiki: "Split pea", existsIf: ["pois casse", "بازلاء مجروشه", "جلبانه مكسره"] },
  { fr: "Fèves sèches", en: "Dried broad beans", ar: "فول يابس", unit: "1 kg", wiki: "Ful medames", existsIf: ["feves seches", "feve seche", "فول يابس", "فول جاف"] },
  { fr: "Blé dur", en: "Durum wheat", ar: "قمح صلب", unit: "1 kg", wiki: "Durum", existsIf: ["ble dur", "قمح صلب"] },
  { fr: "Orge", en: "Barley", ar: "شعير", unit: "1 kg", wiki: "Barley", existsIf: ["orge", "شعير"] },
  { fr: "Dchicha d'orge (orge concassé)", en: "Cracked barley (dchicha)", ar: "دشيشة الشعير", unit: "1 kg", wiki: "Barley", existsIf: ["dchicha", "dchich", "دشيشه", "شيشه"] },
  { fr: "Frik (blé vert concassé)", en: "Freekeh", ar: "فريك", unit: "1 kg", wiki: "Freekeh", existsIf: ["frik", "freekeh", "فريك القمح"] },
  { fr: "Boulgour", en: "Bulgur", ar: "برغل", unit: "1 kg", wiki: "Bulgur", existsIf: ["boulgour", "bulgur", "برغل", "بلغور"] },
  { fr: "Flocons d'avoine", en: "Rolled oats", ar: "رقائق الشوفان", unit: "500 g", wiki: "Rolled oats", existsIf: ["avoine", "شوفان"] },
];

const SOURCE = "blink-fresh";

/** Lead photo of a Wikipedia article, 500px wide, or undefined. Retries 429s. */
async function wikiPhoto(lang: "en" | "fr", title: string): Promise<string | undefined> {
  const url = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "BlinkLibraryImporter/1.0 (product catalog seeding)", Accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status === 429 || res.status >= 500) {
        await sleep(2_000 * (attempt + 1));
        continue;
      }
      if (!res.ok) return undefined;
      const data: any = await res.json();
      const thumb: string | undefined = data?.thumbnail?.source;
      // Commons thumbnails are /<n>px-<file>; only standard widths are served
      // (others 400), so ask for 500px when the original is at least that wide.
      if (thumb && /\/\d+px-/.test(thumb) && (data?.originalimage?.width ?? 0) >= 500) {
        return thumb.replace(/\/\d+px-/, "/500px-");
      }
      return thumb ?? data?.originalimage?.source;
    } catch {
      await sleep(1_000);
    }
  }
  return undefined;
}

/** The curated list as scraped products, pre-filed under their library category. */
export async function freshCatalogProducts(): Promise<ScrapedProduct[]> {
  const groups: [string, FreshItem[]][] = [
    ["Fruits & Vegetables", FRUITS_VEGETABLES],
    ["Meat & Fish", MEAT_FISH],
    ["Dairy", EGGS],
    ["Pasta", PASTA_STAPLES],
    ["Grains & Legumes", GRAINS_STAPLES],
  ];
  const out: ScrapedProduct[] = [];
  for (const [category, items] of groups) {
    for (const item of items) {
      // English article first, else the French one named like the product.
      const photo = (await wikiPhoto("en", item.wiki)) ?? (await wikiPhoto("fr", item.fr.replace(/\s*\(.*\)$/, "")));
      out.push(
        makeProduct({
          source: SOURCE,
          sourceUrl: `${SOURCE}:${item.fr}`,
          name: item.fr,
          nameFr: item.fr,
          nameEn: item.en,
          nameAr: item.ar,
          category,
          quantity: item.unit,
          imageUrl: photo,
          images: photo ? [photo] : [],
          existsIf: item.existsIf,
        })
      );
      await sleep(600);
    }
  }
  return out;
}
