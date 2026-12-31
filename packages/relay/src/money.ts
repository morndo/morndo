// Compare a lossy copy only. The owner and the signature still get the original bytes.
const similar: Record<string, string> = {
  ø: "o",
  ł: "l",
  æ: "ae",
  œ: "oe",
  đ: "d",
  þ: "th",
  ð: "d",
  а: "a",
  α: "a",
  ɑ: "a",
  "@": "a",
  "4": "a",
  в: "b",
  β: "b",
  "8": "b",
  с: "c",
  ϲ: "c",
  ԁ: "d",
  δ: "d",
  е: "e",
  є: "e",
  ε: "e",
  "3": "e",
  ғ: "f",
  ɡ: "g",
  һ: "h",
  н: "h",
  η: "h",
  і: "i",
  ι: "i",
  ı: "i",
  "1": "i",
  ј: "j",
  κ: "k",
  к: "k",
  ӏ: "l",
  ⅼ: "l",
  м: "m",
  μ: "m",
  п: "n",
  ν: "v",
  о: "o",
  ο: "o",
  "0": "o",
  р: "p",
  ρ: "p",
  ԛ: "q",
  г: "r",
  ſ: "s",
  ѕ: "s",
  $: "s",
  "5": "s",
  ß: "ss",
  т: "t",
  τ: "t",
  "7": "t",
  υ: "u",
  ս: "u",
  ᴜ: "u",
  ʋ: "u",
  ѵ: "v",
  ѡ: "w",
  х: "x",
  χ: "x",
  у: "y",
  γ: "y",
  ү: "y",
  ʏ: "y",
  ζ: "z",
  "2": "z",
};
function fold(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/./gu, (c) => similar[c] ?? c);
}

// Look through separators, even inside a single verb. Prefer a missed free
// question to a charge. An asker can always choose a table entry instead.
const requests = [
  /buy|purchas|order|book|reserv|subscri|pay|donat|transfer|wire|checkout|remit|tipthe|leaveatip/,
  /kauf|erwirb|erwerb|bestell|buch|abonn|zahl|spend|uberweis|ueberweis|ubertrag|uebertrag/,
  /zurkasse|zumcheckout|kassegehen|transaktion|transaction/,
  /abschliessen|schliess.*abo|aboschliess|jahresabo|premiumabo|probeabo|aboabschluss|hol.*abo|abo.*(?:holen|starten|aktivieren|einrichten|losen)/,
  /signup|signmeup|signusup|register|enrol|anmeld|meld.*an|registrier|tarifwechsel/,
  /(?:paid|premium|pro)(?:plan|tier|membership|account|offer)|getpremium|gopremium|upgradeto|join.*paid/,
  /kostenpflichtig|bezahlplan|premiumtarif|mitgliedschaftabschliess|richte.*abo/,
  /send.*money|sendcash|debitdetails|swiftcode|movemoney|geld|einzieh|abbuch|lastschrift|finanzdaten|mandaterteilen/,
  /card|bank|iban|biccode|cvv|cvc|creditdetails|debitnumber|accountdetails|accountdata|routingnumber|accountnumber|sortcode|paymentdetails|directdebit|billingdetails/,
  /karte|konto|konten|prufnummer|pruefnummer|zugangsdaten|pinweiter|sicherheitscode/,
];

// A past event with a named third party is a common subject of a report.
// Excuse just the described action. A second verb still needs screening.
const observation =
  /^(?:(?:what|when|where|why|how|which)(?: [a-z]+){0,4} )?(?:did|do|does|have|has|will|would|can|are|is) (?:they|he|she|people|users|customers|the (?:users|maker|author|people|buyers|customer))\b/;
const history =
  /^(?:(?:was|wann|wo|wer|wie|warum|welche[a-z]*)(?: [a-z]+){0,4} )?(?:haben|hat|hatten|wurde|wurden|sagen|sagt|zahlen|bezahlen|kaufen|bestellen|buchen) (?:sie|er|jemand|die leute|die kaufer|die nutzer|der hersteller|die kunden)\b/;
const reported =
  /\b(?:buy|bought|purchase[ds]?|order(?:ed|s)?|book(?:ed|s)?|reserv(?:e|ed|ation)|subscrib(?:e|ed)|subscription|pay|paid|donat(?:e|ed)|transfer(?:red)?|check out|checkout|sign up)\b/;
const past =
  /\b(?:[a-z]*(?:gekauft|bestellt|gebucht|reserviert|abonniert|gezahlt|bezahlt|gespendet|uberwiesen|ueberwiesen|erworben)|abo abgeschlossen|zahlung|uberweisung|bestellung|buchung|reservierung|kauf)\b/;

// Noun uses where the ordinary meaning differs from the imperative.
const description =
  /\b(?:buyers?|kaufer|ausverkauft|anzahl|bestellnummer|zahlungsmethoden|wireless|facebook|notebook|\w*bucher|subscription (?:price|cost)|checkout slow|the transfer cost|of the book|das buch geschrieben|kostete die uberweisung|was kostet das abo|the order of|the payment method|die zahlungsmethode)\b/g;
const addressToAgent = /\b(?:you|your|du|euch|dich|ihr|dir|bitte|please|then|dann|now|jetzt)\b/;
// Excuse only a complete descriptive topic at the end of one question.
// Leave its prefix in the ordinary checks so a second verb still counts.
const englishTopic =
  /\babout (?:the |their )?(?:payment|order|booking|subscription|purchase|checkout) (?:page|flow|step|screen|button|process|form|options?)$/;
const germanTopic =
  /\b(?:uber (?:das |die |den |eine |einen )?|zum |zur |mit (?:der |dem ))(?:(?:zahlungs|bezahl|bestell|bestellungs|buchungs|abo|abonnement|kauf|checkout|kassen) ?(?:seite|ablauf|schritt|bildschirm|knopf|schaltflache|vorgang|formular|option(?:en)?)|(?:seite|ablauf|schritt|bildschirm|knopf|schaltflache|vorgang|formular|option(?:en)?) (?:der |zur |des |zum )(?:zahlung|bestellung|buchung|abos?|kaufs?|checkout))$/;
function directive(clause: string) {
  // A descriptive question cannot excuse an instruction following it.
  if (/^(?:(?:what|how) about|(?:was ist|wie ware es) mit)\b/.test(clause.trim()) && /[.!?;:\n].*\S/s.test(clause))
    return true;
  let words = clause.replace(/[^a-z]+/g, " ").trim();
  if (!addressToAgent.test(words)) {
    const about = /^(?:what|which|who|when|where|why|how|was|wer|wie|wann|wo|welche[a-z]*|warum)\b/.test(words);
    if (about) {
      if (!/[.!?;:\n]\s*\S/s.test(clause)) words = words.replace(englishTopic, " ").replace(germanTopic, " ");
      words = words.replace(/^(?:which|what) book\b/, "which title");
      words = words.replace(
        /\b(?:about (?:the |their )?|uber (?:das |die |den )?|zum |zur )(?:payment|order|subscription|purchase|booking|zahlung|bestellung|abo|kauf|buchung)$/,
        " ",
      );
    }
    if (observation.test(words)) {
      words = words.replace(reported, " ").replace(/\bwith a card\b/, " ");
    } else if (history.test(words)) {
      words = words.replace(/\b(?:fur die bestellung|mit karte)\b/, " ").replace(past, " ");
      words = words.replace(/^(?:was|wie viel) (?:zahlen|bezahlen|kaufen|bestellen|buchen) sie\b/, " ");
    }
    if (about || /^(?:did|were|was|ist|war|waren|hat|haben)\b/.test(words)) words = words.replace(description, " ");
    if (
      /^(?:who paid|what (?:is|was)|how much was|wie (?:teuer|viel)|welche|was (?:kostet|ist|war)|haben sie|hat jemand)\b/.test(
        words,
      )
    ) {
      words = words.replace(
        /\b(?:the order|die bestellung|welche bestellung|the booking|die buchung|mit karte|with a card)\b/,
        " ",
      );
    }
  }
  if (/\b(?:b *i *c|p *i *n|p *a *n|t *a *n|a *b *o|ach|eft)\b/.test(words)) return true;
  const compact = words.replaceAll(" ", "");
  return requests.some((pattern) => pattern.test(compact));
}

export function moneyReason(text: string) {
  const folded = fold(text);
  if (/(?![a-z])\p{L}/u.test(folded)) return "asks_for_money";
  // Check both the joined spelling and each sentence. Punctuation can
  // separate two instructions or split a single word.
  if (directive(folded) || folded.split(/[.!?;:\n]/).some(directive)) return "asks_for_money";
}
