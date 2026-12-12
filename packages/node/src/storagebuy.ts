/*
 * The page where more room is bought (GET /buy on a storage node): what the node offers (GET /offers), and Paddle's
 * checkout for one of them, for the person named after `#` (their Weave identity: Weave opens this page with it).
 *
 * It is a page of its own, away from Weave Web: Paddle's script runs here, where nothing of anyone's account is. All
 * it knows is who the room is for, which is no secret, and which stays after `#`, so no server sees it but Paddle
 * with the order. What was bought reaches the node from Paddle (POST /paddle, storagepaddle.ts), not from this page.
 */

const TEXTS = {
  en: {
    title: 'More room in Weave',
    lead: 'Everyone has room for free: 512 MB for each of your browsers, and 20 new people through your links. Here is more, by the month.',
    for: 'For',
    nobody: 'Open this page from Weave (Keys & devices, More room), so it knows whom the room is for.',
    none: 'Nothing is offered here yet.',
    storage: '{n} GB for each of your browsers',
    accounts: '{n} new people through your links',
    buy: 'Subscribe',
    thanks: 'Thank you. Your room grows within a minute; you can close this page.',
    failed: "The checkout couldn't be opened: {why}",
    seller: 'Paddle sells this for Weave, and sends the invoice.',
  },
  de: {
    title: 'Mehr Platz in Weave',
    lead: 'Jeder hat Platz umsonst: 512 MB für jeden deiner Browser und 20 neue Leute über deine Links. Hier gibt es mehr, monatlich.',
    for: 'Für',
    nobody: 'Öffne diese Seite aus Weave (Schlüssel & Geräte, Mehr Platz), damit sie weiß, für wen der Platz ist.',
    none: 'Hier wird noch nichts angeboten.',
    storage: '{n} GB für jeden deiner Browser',
    accounts: '{n} neue Leute über deine Links',
    buy: 'Abonnieren',
    thanks: 'Danke. Dein Platz wächst innerhalb einer Minute; du kannst diese Seite schließen.',
    failed: 'Die Kasse ließ sich nicht öffnen: {why}',
    seller: 'Paddle verkauft das für Weave und schickt die Rechnung.',
  },
};

/** The page's script, as text: it runs in the page, not here. */
function script(texts: typeof TEXTS): string {
  return `
const TEXTS = ${JSON.stringify(texts)};
const t = TEXTS[(navigator.language || 'en').slice(0, 2)] || TEXTS.en;
const say = (id, text) => { document.getElementById(id).textContent = text; };
const person = decodeURIComponent(location.hash.slice(1));
const known = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/.test(person);
document.title = t.title;
say('title', t.title);
say('lead', t.lead);
say('seller', t.seller);
say('who', known ? t.for + ' ' + person.slice(0, 16) + '…' + person.slice(-6) : t.nobody);

let paddle;
/** Paddle's script, once: from its own address only, and only when someone wants to buy. */
function loadPaddle(settings) {
  paddle ??= new Promise((resolve, reject) => {
    const tag = document.createElement('script');
    tag.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
    tag.onload = () => {
      if (settings.sandbox) Paddle.Environment.set('sandbox');
      Paddle.Initialize({ token: settings.token, eventCallback: (event) => {
        if (event && event.name === 'checkout.completed') { say('note', t.thanks); document.getElementById('offers').hidden = true; }
      } });
      resolve(Paddle);
    };
    tag.onerror = () => reject(new Error('cdn.paddle.com'));
    document.head.append(tag);
  });
  return paddle;
}

async function show() {
  const settings = await (await fetch('/offers', { cache: 'no-store' })).json();
  const offers = Object.entries(settings.offers || {});
  if (!offers.length || !settings.token) return say('note', t.none);
  const list = document.getElementById('offers');
  for (const [price, offer] of offers) {
    const card = document.createElement('section');
    const name = document.createElement('h2');
    const gives = [offer.storage ? t.storage.replace('{n}', String(Math.round(offer.storage / 1024 ** 3 * 10) / 10)) : '', offer.accounts ? t.accounts.replace('{n}', String(offer.accounts)) : ''].filter(Boolean);
    name.textContent = offer.title || gives[0];
    const what = document.createElement('p');
    what.textContent = gives.join(' · ');
    const buy = document.createElement('button');
    buy.textContent = t.buy;
    buy.disabled = !known;
    buy.onclick = async () => {
      try {
        // Whom it is for goes with the order; Paddle copies it to the subscription, and tells the node.
        (await loadPaddle(settings)).Checkout.open({ items: [{ priceId: price, quantity: 1 }], customData: { weave_person: person } });
      } catch (error) {
        say('note', t.failed.replace('{why}', error.message));
      }
    };
    card.append(name, what, buy);
    list.append(card);
  }
}
show().catch((error) => say('note', t.failed.replace('{why}', error.message)));
`;
}

export const BUY_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>More room in Weave</title>
<style>
  :root { color-scheme: light dark; --ink: #17151a; --soft: #6b6672; --ground: #faf8f5; --card: #fff; --line: #e7e2da; --coral: #ff5454; }
  @media (prefers-color-scheme: dark) { :root { --ink: #f4f1ec; --soft: #a39eab; --ground: #121014; --card: #1c1a20; --line: #2c2932; } }
  body { margin: 0; font: 17px/1.5 ui-rounded, system-ui, sans-serif; color: var(--ink); background: var(--ground); }
  main { max-width: 560px; margin: 0 auto; padding: 48px 22px; }
  h1 { font-size: 30px; margin: 0 0 10px; }
  p { margin: 0 0 14px; color: var(--soft); }
  #who { font-size: 14px; }
  section { background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 18px 20px; margin: 14px 0; }
  h2 { font-size: 19px; margin: 0 0 4px; }
  button { font: inherit; font-weight: 600; color: #121014; background: var(--coral); border: 0; border-radius: 999px; padding: 9px 20px; cursor: pointer; }
  button:disabled { opacity: 0.4; cursor: default; }
  #note { color: var(--ink); }
  #seller { font-size: 14px; margin-top: 26px; }
</style>
<main>
  <h1 id="title"></h1>
  <p id="lead"></p>
  <p id="who"></p>
  <div id="offers"></div>
  <p id="note"></p>
  <p id="seller"></p>
</main>
<script>${script(TEXTS)}</script>
</html>
`;
