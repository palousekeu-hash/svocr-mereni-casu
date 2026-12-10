# Měření času SVoČR

Webová aplikace pro měření času na vodáckých závodech (pramice): **slalom, sprint, sjezd**.
Je stavěná na mobilní telefony a funguje **i bez signálu**.

Role: startér (jednotlivý, hromadný i intervalový start s odpočtem), cílař, brankový rozhodčí (0 / 5 / 50),
mezičasy, výsledky, monitor výsledků pro diváky (`#/tv`), monitor startu s odpočtem a pípáním (`#/startmon`)
a správce závodů.

## Jak to funguje

- Každý zápis (start, cíl, trest, DNF, oprava…) se uloží **nejdřív v telefonu** a odešle se na server,
  jakmile je signál. Bez signálu se nic neztratí.
- Zápisy se nikdy nepřepisují, jen přidávají (opravy a smazání jsou také zápisy). Díky tomu se
  zápisy z více telefonů bezpečně slučují.
- **STOP bez čísla** – cílař bez signálu nevidí, kdo jede. Klepne na STOP v okamžiku dojezdu a číslo
  posádky doplní potom.
- Čas telefonu se srovnává se serverem (± desítky až stovky ms), takže nevadí různě nastavené hodiny.
- Výpočty jako ve stávající aplikaci:
  - cílový čas = průměr cílařů; při 3+ cílařích se vyřadí zápis vzdálený víc než 1,5 s od mediánu,
  - slalom = lepší ze dvou kol (čas + trestné vteřiny), sprint = součet obou jízd, sjezd = nejlepší jízda,
  - kategorie podle startovního čísla: 1–10 muži, 11–19 ženy, 20–29 junioři, 30–39 juniorky,
    51–59 starší žáci, 60–69 mladší žáci.
- **Dva PINy:** startér, cílař a mezičasy mají jiný PIN než brankoví rozhodčí. Nastavuje je správce;
  kód správce platí všude. Server zápis s nesprávným PINem odmítne a zápis zůstane v telefonu,
  dokud se nezadá správný PIN.
- **Záloha bez internetu:** v Nastavení jde zápisy stáhnout do souboru a v jiném telefonu načíst.

## Struktura

```
index.html, css/, js/        aplikace (bez sestavování, čisté HTML/JS)
  js/core.js                 zápisy, synchronizace, čas, výpočet výsledků
  js/app.js                  obrazovky jednotlivých rolí
sw.js, manifest.webmanifest  offline režim a instalace na plochu
backend/Code.gs              server pro Google Apps Script
```

## Nasazení

### 1. Server (Google Apps Script)

1. Vytvoř novou Google Tabulku, např. „Měření SVoČR – data“.
2. *Rozšíření → Apps Script*, smaž obsah a vlož celý soubor `backend/Code.gs`.
3. Nahoře vyber funkci `setup` a klikni na *Spustit* (povol přístup). Vzniknou listy
   **Události** a **Nastavení**; v Nastavení jsou řádky `PIN_CAS`, `PIN_BRANKY` a `ADMIN` (kód správce).
4. *Implementovat → Nová implementace → Webová aplikace*:
   spustit jako **Já**, přístup **Kdokoli**. Zkopíruj adresu končící na `/exec`.

### 2. Aplikace (statický web)

Aplikace musí běžet přes HTTPS. Možnosti:

- **GitHub Pages** – *Settings → Pages → Deploy from branch → main / (root)*.
  U soukromého repozitáře to vyžaduje placený GitHub; jinak repozitář zveřejni (kód neobsahuje žádná hesla).
- **Netlify / Cloudflare Pages** – zdarma i pro soukromý repozitář, stačí napojit repozitář, bez sestavování.

### 3. Telefony

Otevři adresu aplikace → *Nastavení* → vlož adresu serveru (`…/exec`) a PIN. V telefonu pak
*Přidat na plochu*. Odkazy na jednotlivé role: `…/#/start`, `#/cil`, `#/branky`, `#/mez`, `#/tv`, `#/admin`.

## Vývoj

Stačí libovolný statický server, např. `python3 -m http.server`. Při změně souborů zvyš verzi
v `sw.js` (`CACHE`) a v `index.html` (`APP_VERSION`), aby si telefony stáhly novou verzi.
