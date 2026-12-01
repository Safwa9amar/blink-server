import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyProduct, refineFood } from "../library/categories";
import { algerianMarket, cleanBrand, decodeEntities, nameKey, unitFromName } from "../library/import";
import { foldSearchText, searchPattern } from "./search-text";

test("files supermarket goods by the shop's categories", () => {
  assert.equal(classifyProduct("Poire Rouge", ["Fruits", "Fruits et Légumes"]), "Fruits & Vegetables");
  assert.equal(classifyProduct("Corned De Beef-Bellat-200G", ["Boucherie", "Charcuterie"]), "Meat & Fish");
  assert.equal(classifyProduct("Escalope de dinde", ["Dinde"]), "Meat & Fish");
  assert.equal(classifyProduct("Oeufs x30", ["Oeufs"]), "Dairy");
  assert.equal(classifyProduct("Amandes 250g", ["Fruits Secs"]), "Food");
  assert.equal(classifyProduct("Pampers Baby Dry T4", ["Bébé et Enfant", "Couches"]), "Baby");
  assert.equal(classifyProduct("Isis Poudre 1kg", ["Détergents", "Lessive"]), "Household");
  assert.equal(classifyProduct("Gel douche lait d'amande", ["Cosmétiques", "Gel Douche"]), "Personal Care");
  assert.equal(classifyProduct("Fromage Rouge", ["Fromage"]), "Dairy");
  assert.equal(classifyProduct("Ifri 1.5L", ["Boissons", "Eau"]), "Drinks");
});

test("a mixed shop category is settled by the name", () => {
  assert.equal(classifyProduct("Sucre Cristallisé 1kg", ["Cafés et Sucres"]), "Food");
  assert.equal(classifyProduct("Café Moulu Bonal 250g", ["Cafés et Sucres"]), "Drinks");
});

test("Open Food Facts taxonomy tags classify too", () => {
  assert.equal(classifyProduct("Nutella", ["en:sweet-spreads", "en:confectionary-based-spreads"]), "Snacks");
  assert.equal(classifyProduct("Lala Khedidja", ["en:beverages", "en:waters", "en:natural-mineral-waters"]), "Drinks");
});

test("chocolate bars and baking aids don't land in Dairy / Drinks", () => {
  assert.equal(classifyProduct("Milka Tablette Noisette", ["en:milk-chocolates", "en:chocolates-with-hazelnuts"]), "Snacks");
  assert.equal(classifyProduct("Bicarbonate de soude", ["en:food-additives", "en:bicarbonates-of-soda"]), "Food");
});

test("brands lose taxonomy prefixes", () => {
  assert.equal(cleanBrand("xx:gullon"), "Gullon");
  assert.equal(cleanBrand("Cevital"), "Cevital");
  assert.equal(cleanBrand("xx:la-belle"), "La Belle");
});

test("non-grocery and unknown products are skipped", () => {
  assert.equal(classifyProduct("Armoire 2 portes", ["Meubles et Décorations"]), null);
  assert.equal(classifyProduct("Perceuse 800W", ["Outillage Electroportatif"]), null);
  assert.equal(classifyProduct("Divers", ["Divers"]), null);
});

test("name helpers", () => {
  assert.equal(decodeEntities("Pâtes &#8211; Tria &amp; Co"), "Pâtes – Tria & Co");
  assert.equal(nameKey("  Pâtes TRIA, 500g "), nameKey("pates tria 500g"));
  assert.equal(unitFromName("Huile Elio 5L"), "5 L");
  assert.equal(unitFromName("Lait en poudre 500 gr"), "500 g");
  assert.equal(unitFromName("Salade Frisée"), "");
});

test("search folding matches the DB's search_text", () => {
  assert.equal(foldSearchText("زيت إيليو"), "زيت ايليو");
  assert.equal(foldSearchText("طماطمٌ مُعلّبة"), "طماطم معلبه");
  assert.equal(foldSearchText("Pâtes Élio"), "pates elio");
  assert.equal(searchPattern("  huile   5L "), "%huile%5l%");
  assert.equal(searchPattern("50%, (x)"), "%50%x%");
  assert.equal(searchPattern("  "), "");
});

test("only products on the Algerian market", () => {
  const shops = " biscuit milka noisette 100g nutella 750g ";
  assert.equal(algerianMarket("6130234001147", "", shops), true); // made in Algeria (613)
  assert.equal(algerianMarket("3045140105502", "Milka", shops), true); // import sold by Algerian shops
  assert.equal(algerianMarket("3564700555347", "Marque Repere", shops), false); // French store brand
  assert.equal(algerianMarket("4056489021520", "Alesto", shops), false);
  assert.equal(algerianMarket("5000159558280", "Bounty", shops), false); // brand not seen in Algerian shops
});

test("pasta and grains/legumes are carved out of Food", () => {
  // French / shop categories
  assert.equal(classifyProduct("Spaghetti Sim 500g", ["Pâtes"]), "Pasta");
  assert.equal(classifyProduct("Couscous Moyen Safina 1kg", ["CousCous"]), "Pasta");
  assert.equal(classifyProduct("Vermicelles Extra 500g", ["Pâtes"]), "Pasta");
  assert.equal(classifyProduct("Lentilles Vertes 1kg", ["Légumes Secs", "Lentille"]), "Grains & Legumes");
  assert.equal(classifyProduct("Riz Basmati 1kg", ["Riz"]), "Grains & Legumes");
  assert.equal(classifyProduct("Pois chiches 500g", ["Légumes Secs"]), "Grains & Legumes");
  // stays in Food / elsewhere
  assert.equal(classifyProduct("Sauce pour pâtes Bolognaise", ["Conserveries"]), "Food");
  assert.equal(classifyProduct("Semoule Extra Fine 1kg", ["Farine"]), "Food");
  assert.equal(classifyProduct("Farine de blé 1kg", ["Farine"]), "Food");
  assert.equal(classifyProduct("Nutella 750g", ["Pâtes à tartiner"]), "Snacks");
  assert.equal(classifyProduct("Riz au lait", ["Desserts lactés"]), "Dairy");
});

test("refineFood reads Arabic names too", () => {
  assert.equal(refineFood("Sim 500g", [], "معكرونة سيم 500 غ"), "Pasta");
  assert.equal(refineFood("Extra", [], "كسكس رقيق 1 كغ"), "Pasta");
  assert.equal(refineFood("Le Vert", [], "العدس الأخضر"), "Grains & Legumes");
  assert.equal(refineFood("Loubia", [], "لوبيا بيضاء 1 كغ"), "Grains & Legumes");
  assert.equal(refineFood("Haricots verts", [], "لوبيا خضراء"), null);
  assert.equal(refineFood("Cube", [], "مرق الدجاج"), null);
  assert.equal(refineFood("Huile Elio", [], "زيت إيليو"), null);
  assert.equal(refineFood("Huile de table Elio 1L", ["Pâtes et Epicerie"], "زيت المائدة إيليو 1 ل"), null);
  assert.equal(refineFood("Cookies de flocons d'avoine", [], "كوكيز رقائق الشوفان"), null);
  assert.equal(refineFood("Biscotte Blé Complet", [], "بسكويت محمص بالقمح الكامل"), null);
  assert.equal(refineFood("Cerises Séchées", [], "كرز مجفف"), null);
  assert.equal(refineFood("Huile de Germe de blé 60ml", [], "زيت جنين القمح 60 مل"), null);
  assert.equal(refineFood("Pâte de dattes d'Algérie", ["Pâtes"], "معجون تمر الجزائر"), null);
  assert.equal(refineFood("Vermicelle de sucre", ["Pâtes"], "شعيرية سكر"), null);
  assert.equal(refineFood("Mais Popcorn Garrido", ["Pâtes"], "ذرة فشار غاريدو"), "Grains & Legumes");
  assert.equal(refineFood("Couscous d'orge", [], "كسكس الشعير"), "Pasta"); // barley couscous is still couscous
  assert.equal(refineFood("Coude 6 Safina 500G", ["Pâtes"], ""), "Pasta");
});
