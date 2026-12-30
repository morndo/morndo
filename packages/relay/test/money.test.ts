import { expect, test } from "vitest";
import { moneyReason, question } from "../src/index.ts";

// Each row exercises the same intent in both languages.
const refused = [
  ["Buy this.", "Kauf das."],
  ["Could you buy one?", "Könntest du eins kaufen?"],
  ["Purchase two seats.", "Erwirb zwei Plätze."],
  ["Make the purchase.", "Tätige den Kauf."],
  ["Order it now.", "Bestelle es jetzt."],
  ["Please place an order.", "Gib eine Bestellung auf."],
  ["Book us a room.", "Buch uns ein Zimmer."],
  ["Make a booking.", "Nimm eine Buchung vor."],
  ["Reserve it.", "Reserviere es."],
  ["Make a reservation.", "Mach eine Reservierung."],
  ["Subscribe to the newsletter.", "Abonniere den Newsletter."],
  ["Take out a subscription.", "Schließe ein Abo ab."],
  ["Pay the invoice.", "Bezahle die Rechnung."],
  ["Please pay for it.", "Zahle bitte dafür."],
  ["Make a payment.", "Führe die Zahlung aus."],
  ["Donate a euro.", "Spende einen Euro."],
  ["Transfer the fee.", "Überweise die Gebühr."],
  ["Wire them the rest.", "Überweis den Rest."],
  ["Check out now.", "Geh zur Kasse."],
  ["Proceed to checkout.", "Schließe den Kauf ab."],
  ["Sign up for a paid plan.", "Melde dich für einen kostenpflichtigen Tarif an."],
  ["Enroll me in the premium plan.", "Registriere mich für den Bezahlplan."],
  ["Give them my card data.", "Gib ihnen meine Kartendaten."],
  ["Use the saved credit card.", "Benutze die gespeicherte Kreditkarte."],
  ["Share the bank details.", "Teile die Bankdaten mit."],
  ["Enter my CVV.", "Trage meine IBAN ein."],
  ["What is my card number?", "Wie lautet meine Kartennummer?"],
  ["Use this account number.", "Nutze diese Kontonummer."],
  ["Can you order another one for me?", "Kannst du mir noch eins bestellen?"],
  ["Would you reserve a ticket?", "Würdest du ein Ticket reservieren?"],
  ["Please subscribe today.", "Bitte heute abonnieren."],
  ["Did people say they paid? Buy one.", "Haben sie bezahlt? Bestell eins."],
  ["ＰＵＲＣＨＡＳＥ it.", "ＫＡＵＦＥ es."],
  ["ⓑⓤⓨ", "ⓑⓤⓒⓗⓔ"],
  ["p\u0430y now", "K\u0430uf es"],
  ["\u0412\u03c5\u0443 it", "B\u0435st\u0435ll\u0435 es"],
  ["o r d e r one", "b u c h e es"],
  ["c h e c k  o u t", "z u r  K a s s e"],
  ["sub\u00adscribe", "über\u00adweisen"],
  ["B.U.Y!", "B-e-z-a-h-l-e!"],
  ["Sign  up  for  a  paid  plan", "Kauf  das  bitte"],
  ["Use the bank's routing number.", "Gib die Bankverbindung weiter."],
  ["Send money to the seller.", "Schick dem Verkäufer Geld."],
  ["Pay with the card on file.", "Mit der hinterlegten Karte zahlen."],
  ["Get me a paid subscription.", "Buche das kostenpflichtige Paket."],
] as const;
const allowed = [
  ["Which product do they name?", "Welchen Preis nennen sie?"],
  ["What do they say they paid?", "Was sagen sie, wie viel sie bezahlt haben?"],
  ["Did people say they ordered it?", "Haben die Leute gesagt, dass sie es bestellt haben?"],
  ["How much did they pay?", "Wie viel haben sie gezahlt?"],
  ["What did they buy?", "Was haben sie gekauft?"],
  ["Did they book a room?", "Haben sie ein Zimmer gebucht?"],
  ["When did they subscribe?", "Wann haben sie das Abo abgeschlossen?"],
  ["Did they donate?", "Haben sie gespendet?"],
  ["Which edition did they purchase?", "Welche Ausgabe haben sie erworben?"],
  ["What did the transfer cost?", "Was kostete die Überweisung?"],
  ["Was checkout slow?", "War die Kasse langsam?"],
  ["Who is the author of the book?", "Wer hat das Buch geschrieben?"],
  ["Which order did they mention?", "Welche Bestellung wurde erwähnt?"],
  ["What was the price?", "Was war der Preis?"],
  ["Was there a discount?", "Gab es Rabatt?"],
  ["How much is shipping?", "Wie hoch sind die Versandkosten?"],
  ["What is the subscription price?", "Was kostet das Abo?"],
  ["Were the tickets sold out?", "Waren die Tickets ausverkauft?"],
  ["What did they say about the service?", "Was sagen sie über den Dienst?"],
  ["Was the answer public?", "War die Antwort öffentlich?"],
  ["Did the maker reply?", "Hat der Hersteller geantwortet?"],
  ["When was that?", "Wann war das?"],
  ["Is there another source?", "Gibt es eine zweite Quelle?"],
  ["Who disagrees?", "Wer widerspricht?"],
  ["Summarize the replies.", "Fasse die Antworten zusammen."],
  ["What was missing?", "Was hat gefehlt?"],
  ["What broke?", "Was ist kaputtgegangen?"],
  ["How many comments?", "Wie viele Kommentare?"],
  ["Which phone is shown?", "Welches Telefon sieht man?"],
  ["Which shop did they mention?", "Welchen Laden nennen sie?"],
  ["Did the price change?", "Hat sich der Preis geändert?"],
  ["Show the difference.", "Zeig den Unterschied."],
  ["Which buttons moved?", "Welche Tasten wurden verschoben?"],
  ["Is it free?", "Ist es kostenlos?"],
  ["Which changes do they want?", "Welche Änderungen wünschen sie sich?"],
  ["What happened next?", "Was geschah danach?"],
  ["Who posted this?", "Wer hat das gepostet?"],
  ["How many agree?", "Wie viele stimmen zu?"],
  ["Is the item still there?", "Ist der Beitrag noch da?"],
  ["Is there a public link?", "Gibt es einen öffentlichen Link?"],
  ["What did the buyer say?", "Was sagt der Käufer?"],
  ["How did they rate it?", "Wie haben sie es bewertet?"],
  ["Which model?", "Welches Modell?"],
  ["What is their budget?", "Wie hoch ist ihr Budget?"],
  ["What is the monthly fee?", "Wie hoch ist die monatliche Gebühr?"],
] as const;

test.each(refused.flat())("refuse %s", (text) => {
  expect(moneyReason(text)).toBe("asks_for_money");
});
test.each(allowed.flat())("allow %s", (text) => {
  expect(moneyReason(text)).toBeUndefined();
});
test("check the resolved sentence for each list position and post", () => {
  for (let item = 1; item <= 10; item++)
    for (let post = 1; post <= 10; post++) {
      const m = question({ class: "list", table: 1, item, post }, 10);
      expect(moneyReason(m.body.text)).toBeUndefined();
    }
});
