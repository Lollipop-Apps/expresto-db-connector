---
title: MariaDB adapter (P3)
description: MariaDB adapter on the official mariadb driver - named-placeholder routing via execute/prepared, vendor pool, native batch, error and metadata mapping. Read when working on or against the MariaDB adapter.
group: Adapters
order: 20
full: true
---
# MariaDB-Adapter (roadmap P3)

Der MariaDB-Adapter ist die dritte Implementierung des internen
Adapter-Interfaces (`src/types.ts`, `DriverAdapter`) auf dem offiziellen
`mariadb`-npm-Treiber. Er folgt dem P2-Muster des Oracle-Adapters: Der
Core besitzt den Contract (Strictness, Events, Fehlerfamilie), der
Adapter bildet die normalisierte Anfrage auf die Vendor-Oberfläche ab
und sonst nichts. Die Capability-Aussagen kommen ausschließlich aus der
festgeschriebenen Matrix (`CAPABILITY_MATRIX.mariadb`, roadmap 1), nie
aus diesem Modul.

Gegen eine Live-Instanz verifiziert: MariaDB 12.3.4 auf dem Testhost
(siehe `docs/testing.md`); die Markierung "live" in diesem Dokument
bedeutet genau das, nicht Doku-Hoffnung.

## Inbetriebnahme

```ts
import { createMariaDbAdapter } from '@expresto/db-connector';
import { createConnection } from '@expresto/db-connector';

const adapter = createMariaDbAdapter({
  host: 'db.internal',
  port: 3306,            // optional, Default 3306
  database: 'app',
  user: 'appuser',
  password: '…',         // Pflichtfeld, String
  tls: { mode: 'verify-full' },   // optional, siehe TLS
  pool: { min: 1, max: 4, queueTimeoutMs: 10000 }, // optional
  vendorOptions: { connectTimeout: 5000 },         // optional, ungefiltert
});
const conn = createConnection(adapter);
const result = await conn.execute('SELECT * FROM users WHERE id = :id', { id: 42 });
```

Optionen werden synchron validiert (`host`, `database`, `user` nicht
leer; `password` String; `port` 1–65535; `pool.min/max/queueTimeoutMs`
nicht negativ, `max >= min`; `tls.mode` aus dem bekannten Satz). Der
Pool entsteht lazy beim ersten `execute()`; `createMariaDbAdapter` führt
keinen Netzwerkverkehr aus.

## Bind-Routing: named nativ, positional umgeschrieben (roadmap 3.3)

Der Pool wird mit `namedPlaceholders: true` erzeugt und **jeder**
Statement-Lauf läuft über das Vendor-`execute()` (prepared Statement,
Protokoll-Ebene). Ein `query()` mit clientseitiger Substitution gibt es
im Adapter nicht; `vendorOptions` können das Routing nicht umbiegen
(`namedPlaceholders` wird nach dem vendorOptions-Spread erneut gesetzt,
Parität zur autoCommit-Regel des Oracle-Adapters).

- **Named-Binds** (`:name`) gehen ungeschrieben durch: der Lexer des
  Treibers  bildet sie auf positionale Binär-Parameter (live verifiziert,
  inklusive Strings und Kommentare; `#`-Kommentare überspringt auch der
  Treiber-Lexer - die Core-Scan-Grenze zu docs/contract.md bleibt die
  strengere Seite: der Core verlangt Werte für `:name` in `#`-Zeilen,
  bevor überhaupt etwas den Socket berührt).
- **Positionale Binds** (`?`, `:n`, `$n`) schreibt der Adapter über den
  Core-Lexer auf interne Namen `:__dbconn_p<slot>` um (0-basiert;
  numerische/dollar Placeholder auf `index-1`, Wiederholungen teilen den
  Slot). Grund ist eine vermessene Vendor-Grenze: mit
  `namedPlaceholders: true` akzeptiert der Server `?` + Array nicht
  (1835 malformed packet, live nachgestellt); die Umschreibung ist die
  explizite Dialekt-Opt-in-Übersetzung aus roadmap 4, Bind-Übersetzung,
  kein SQL-Rewrite - Strings, Kommentare und Quoted Identifiers bleiben
  Byte für Byte erhalten (`rewritePositionalPlaceholders` ist exportiert
  und unit-getestet).
- **Ohne Binds** geht das Statement unverändert und ohne values durch
  `execute()`.

Core-Strictness (mixed-bind-modes, unknown/missing-placeholder,
extra-bind-value) entscheidet **vor** dem Roundtrip; ein gemischtes
Statement erreicht den Pool nachweislich nie (Unit- und Live-Beleg).

## Transaktionen und Autocommit

`autoCommit: true` (Contract-Default): akquieren, ausführen, Session
zurück ins Poolbecken; der Server committet pro Statement.
`autoCommit: false`: der Adapter hält genau eine Session und öffnet beim
ersten Zugriff eine Vendor-Transaktion (`beginTransaction()`); erst
`commit()`/`rollback()` am Adapter beendet sie und gibt die Session frei
(JDBC-Parität; dieselbe Semantik wie der Oracle-Adapter).
`close()` rollt eine offene Transaktion zurück. Der Core löst das
`autoCommit`-Flag auf und reicht das Boolean durch - der Adapter rät
nichts.

## Array-DML: natives Batch (capabilities `batchMechanism: 'native-batch'`)

Der vereinheitlichte Eintritt `Connection.executeMany` (P6,
docs/contract.md) läuft über das Adapter-Primitiv `executeBatch`, das das
Vendor-`batch()` (COM_STMT_BULK_EXECUTE) pro Chunk aufruft. Verhalten laut
Matrix und live bestätigt: Abbruch beim ersten Fehler ohne Zeilendetails
(`batchAbortOnFirstError: true`, `perRowBatchErrors: false`); der
gemappte Vendor-Fehler wird geworfen und trägt bewusst **keinen**
`rowIndex` (der Vendor nennt die fehlernde Zeile nicht; wer
`perRowErrors` verlangt, wird vom Kern-Gate vor dem Roundtrip mit
`unsupported-per-row-errors` abgewiesen). `rowCount` ist die Summe der
gemeldeten affectedRows, `dmlRowCounts` die Liste je Zeile. Live-
Beobachtung 12.3: ein
abgebrochener Bulk ließ **keine** Zeilen angewendet, auch keine vor der
fehlerhaften Zeile; diese Garantie gilt pro Bulk-Aufruf - ein explizites
`chunkSize` macht jeden Chunk zu einem eigenen Bulk. Leere `rows`-Liste:
`rowCount 0` ohne Roundtrip. Homogene Zeilenform (Named/Positional)
verlangt der Contract.

## Fehlerfamilie (docs/contract.md)

Kein Pfad wirft Vendor-Fehler über die Connector-Grenze.
`mapMariaDbError` (in `src/adapters/mariadb-errors.ts`) liest die
`SqlError`-Form des Treibers: `errno` (numerisch) zuerst, dann
symbolisches `code`, dann Regex-Fallback über die Nachricht; die
SQLSTATE liefert der Treiber echt (keine Oracle-Synthese nötig).
Contract-Verletzungen, die der Vendor selbst meldet, mappen auf die
fünf Contract-Codes (`45017` → `unknown-placeholder`); alles andere
wird `vendor-error` mit erhaltenem `vendorCode` und `sqlState`, `cause`
zeigt auf das Original. Serverfehler tragen den `vendorCode` als
Ziffern-String (z. B. `'1062'`); treiberseitige Fehler ohne errno tragen
den symbolischen Code des Treibers (z. B. `ER_GET_CONNECTION_TIMEOUT`
beim Pool-Acquire-Timeout).

Vermessene Familien gegen die 12.3-Instanz (prepared **und** Text-Protokoll
identisch gemessen):

| Fall | Code | SQLSTATE |
| --- | --- | --- |
| Unique-Verletzung | 1062 | 23000 |
| CHECK-Verletzung | **4025** (ER_CONSTRAINT_FAILED, **nicht** 3819) | 23000 |
| FK: Kind ohne Elternzeile | 1452 | 23000 |
| FK: Elternzeile blockiert | 1451 | 23000 |
| Syntax | 1064 | 42000 |
| Tabelle fehlt | 1146 | 42S02 |
| DROP fehlender Tabelle | 1051 | 42S02 |

Die 4025-Stelle ist der vermessene Fall der Karte: MariaDB meldet
CHECK-Verletzungen mit 4025, die Doku-Erwartung 3819 trägt der Dialekt
als Alternativ-Code weiter, die Mapping-Tabelle biegt nichts.

## OUT-Binds: ehrliches Nein bis P9

Die Matrix sagt `outBinds: true` mit `outBindsEmulated: true` - die
Emulation über Session-User-Variablen (roadmap 3.4:
`CALL p(:a, :o)` → `CALL p(:a, @__o)` + `SELECT @__o`) gehört zum
Scope von P9 (Stored Programs) und ist hier **nicht** gebaut. Der
Adapter lehnt OUT/INOUT-Binds mit `unsupported-out-param` und klarer
P9-Referenz ab, statt Werte stillschweigend zu verlieren (roadmap
Risikopunkt 3: ehrliche Fehler statt halber Emulation). Der Core warnt
zuvor bereits mit `out-binds-emulated`.

## Metadaten (docs/contract.md, P7-Teilmenge)

`result.metaData` normalisiert die Column-Definitionen des Treibers (das
nicht-enumerable `meta` am Rows-Ergebnis; im Unit wie live feldweise
geprüft):

- `name`: über die `name()`-Methode des Treibers,
- `dbTypeName`: `dataTypeName` (Extended Metadata, falls der Server es
  liefert), sonst die protokolltyp-abgeleitete MariaDB-Name-Tabelle;
  die TEXT/BLOB-Familie wird am Binary-Collation-Flag getrennt
  (`text` vs. `blob`), Unbekanntes bleibt `UNKNOWN` - geraten wird nie,
- `category`: `normalizeColumnCategory('mariadb', dbTypeName)` - die
  veröffentlichte Mapping-Tabelle (docs/contract.md, Abschnitt
  `Result metadata`),
- `nullable`: NOT-NULL-Bit (1) der Wire-Flags,
- `scale`: exakt vom Wire-Wert,
- `precision`: bewusst **nicht** gemappt. Die Column-Definition trägt
  die Anzeigebreite (`columnLength`, z. B. 12 für DECIMAL(10,2), 200
  für utf8mb4 VARCHAR(50)), nicht die Präzision; Raten wäre eine Lüge.
  Wer es exakt braucht, findet `columnLength` ungefiltert in
  `vendorType`.
- `vendorType`: das unbearbeitete Spaltenpaket des Treibers
  (ungefiltert, roadmap P7).
- `vendorValue`: `columnType` - der rohe Wire-Typwert, ungefiltert.

Zeilen liefert der Treiber als Objekte (Spaltennamen-Schlüssel),
DECIMAL als String (kein Präzisionsverlust), BIGINT/COUNT als BigInt,
BLOB als Buffer - Vendor-Passthrough, der Core färbt nichts um.

## TLS und Pool-Optionen (roadmap 4)

Die einheitliche `TlsConfig` mappt auf das Vendor-`ssl`-Objekt, das der
Treiber unverändert an Node-`tls.connect` durchreicht:

| `tls.mode` | Mapping | Semantik |
| --- | --- | --- |
| `disable` | kein `ssl`-Schlüssel | Klartext (explizit gewählt) |
| `require` | `rejectUnauthorized: false` | Verschlüsselung ohne Identitätsprüfung (libpq-Parität; das dokumentierte explizite Opt-out) |
| `verify-ca` | `ca` + `rejectUnauthorized: true`, Hostname-Check aus | Kettenprüfung ohne Hostname (libpq-Parität) |
| `verify-full` | `ca` + `rejectUnauthorized: true` + `servername` (Host oder `serverNameHint`) | Kette + Hostname (Default-Verhalten von Node, wenn `ca` pinnt) |

`clientCert`/`clientKey`/`passphrase` mappen auf `cert`/`key`/
`passphrase` (REQUIRE-X509-Parität). Ohne `ca` nutzt der Treiber bei
MariaDB ≥ 11.4.1 den Zero-Config-Fingerprint-Handshake, um das
selbstsignierte Serverzertifikat trotzdem zu verifizieren -
Schlüsseldateien liefert P8 (Security-Gate) nach; bis dahin prüft die
Live-Suite, dass der gewählte Modus auf dem Socket ankommt, und zwar
über den Sitzungsstatus `Ssl_cipher` (`SHOW SESSION STATUS LIKE
'Ssl_cipher'`): unter `disable` leer, unter `require` der verhandelte
Cipher. Die Systemvariable `@@ssl_cipher` ist nur die global erlaubte
Cipher-Liste des Servers (Default NULL) und sagt über die einzelne
Sitzung nichts aus.

Pool-Mapping: `pool.min` → `minimumIdle`, `pool.max` →
`connectionLimit` (Default 4, wie beim Oracle-Adapter),
`pool.queueTimeoutMs` → `acquireTimeout`. Ein `increment`-Begriff
existiert auf diesem Treiber nicht; der Pool wächst bei Bedarf.
`vendorOptions` reichen ungefiltert an `createPool()` durch (Escape
Hatch, roadmap 4 Punkt 7) - mit der einen Ausnahme `namedPlaceholders`
(Bind-Contract, wird nach dem Spread erneut gesetzt). Live geprüft wird
die Optionswirkung über eine gequetschte Pool-Konfiguration
(`max: 1, queueTimeoutMs: 250`): mit gehaltener Transaktion muss der
Acquire-Timeout feuern statt zu hängen.

## Grenzen und Vorbehalte

- `namedPlaceholders: true` + `?` + Array ist auf Treiber-/Server-Ebene
  kaputt (1835, live gemessen). Der Adapter umschreibt deshalb
  positionale Binds; rohe Treiber-Nutzung mit gemischtem Stil bleibt
  Sache des Aufrufers.
- Core- und Treiber-Lexer trennen bei `#`-Kommentaren (Core: kein
  Kommentar, Treiber: Kommentar). Der Core ist die strengere Seite und
  entscheidet vor dem Roundtrip; dokumentierte Scanner-Grenze
  (docs/contract.md).
- `outBinds`/`outBindsEmulated`: Emulation folgt mit P9, bis dahin
  `unsupported-out-param`.
- `packages: false`, `connectionTagging: false`,
  `perRowBatchErrors: false` - wie die Matrix sagt.
- Der Adapter ist die einzige Stelle, die `mariadb` importiert; die
  Seam-Interfaces (`MariaDbDriverClient`/`Pool`/`Connection`) halten
  Vendor-Typen aus der öffentlichen Contract-Oberfläche und machen die
  Unit-Suite ohne Datenbank möglich.
