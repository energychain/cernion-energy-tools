# Cernion Connect – Zielarchitektur (Entwurf)

Status: Entwurf zur Abstimmung, keine Freigabe für produktive Änderungen. Ist-Zustand:
[`inventory.md`](inventory.md).

## Aufteilung der Systeme

```
ChatGPT-App/Plugin ─┐                       ┌─ Tenant Console (kaufmännisch, Soll)
                    ├─ OAuth (CET) ─ MCP ───┤   Produkt, Preisversion, Auftrag, Subscription,
Claude-Connector ───┘   Grant je Plattform  │   Plätze, Einladungen, BillingExport
                                            │        │ Entitlement-Snapshot (push, Readback)
                                            └─ CET (Durchsetzung, Ist)
                                                Identity, Membership, ProviderConnection,
                                                Entitlement-Prüfung, UsageEvent-Journal,
                                                Fachwerkzeuge GRID/REG/BRIEF
```

- **Console = Vertrags-Soll.** Sie kennt Debitor, Auftrag, Paket, Preisversion, Plätze und erzeugt
  den Faktura-Export. Sie hat bereits Tenants, Nutzer, Usage-Events, Billable Intervals, Receipts
  und eine Provisioning-Saga mit Readback.
- **CET = wirksame Rechte.** CET prüft jeden Fachaufruf gegen den zuletzt übernommenen
  Entitlement-Snapshot und führt das Abruf-Journal. Die Console liest beides zurück und zeigt
  Soll, Ist und letzten Abgleich getrennt.
- Kein Kauf, keine Preisanzeige und keine Verwaltung über MCP.

## Identität und Anmeldung

1. Tenant-Admin lädt eine Person in der Console ein → Membership `invited`, Platz reserviert.
2. Die Person öffnet in ChatGPT oder Claude den Connector → CET-OAuth `/oauth/authorize`.
3. Statt Token-Paste: Anmeldung mit Einladungscode (einmalig) bzw. bestehender Cernion-Sitzung;
   bei mehreren Mitgliedschaften Tenant-Auswahl auf der Cernion-Seite.
4. CET legt eine **ProviderConnection** (Identity × Tenant × Plattform) an und gibt ein eigenes,
   gehashtes Grant-Token aus. Es ist getrennt widerrufbar und unterliegt nicht der Grenze von 20
   Tokens im Token-Manager.
5. `src/mcp-auth.js` löst Grant-Tokens zu `{identityId, tenantId, provider, connectionId}` auf.
   Tenant und Person kommen nie aus Tool-Argumenten.

Ein externer Identitätsanbieter (SSO) folgt erst mit CC-ENTERPRISE.

## Rechteprüfung je Fachaufruf

Schnittmenge, nie Addition:

`ProviderConnection aktiv ∧ Membership bestätigt ∧ Subscription aktiv im Zeitraum ∧ Platz zugewiesen ∧
Modul gebucht ∧ Fachrolle ∧ Datenfreigabe ∧ Restkontingent reserviert`

Fehlt ein Glied, folgt der Status `nicht berechtigt` ohne Daten. Entzug invalidiert den Snapshot-Cache
sofort (Versionszähler je Tenant).

## Kontingent

- Einheit: erfolgreich abgeschlossener externer Fachaufruf mit verwertbarem Ergebnis.
- Ablauf: `reserve(tenant, period, operationId)` atomar → Werkzeug → `commit` oder `release`.
- Eindeutigkeit über `(tenant, provider, operationId)`; fehlt eine stabile ID, entsteht ein Klärfall
  statt einer Doppelbuchung.
- Journal ohne Prompt- oder Dokumentinhalt: Zeit, Tenant, Connection, Werkzeug, Status,
  Latenz, Kostenkennzahl und `requestId`.

## Datenmodell (Zuordnung)

| Entität                      | Ort                                                 | Herkunft                         |
| ---------------------------- | --------------------------------------------------- | -------------------------------- |
| Organization/Tenant          | Console `tenants` ↔ CET Tenant                      | vorhanden                        |
| Identity                     | CET (neu)                                           | –                                |
| Membership, SeatAssignment   | Console (neu, ersetzt globale E-Mail-Eindeutigkeit) | `users` erweitern                |
| ProviderConnection           | CET (neu)                                           | ersetzt Token-Paste              |
| ProductVersion, PriceVersion | `config/connect/catalog.v1.json` + Console-Import   | CC-02                            |
| Order, Subscription          | Console (neu)                                       | –                                |
| Entitlement                  | Console Soll → CET Snapshot                         | –                                |
| UsageEvent                   | CET-Journal, Aggregat in Console                    | Console `usage_events` erweitern |
| BillingExport                | Console (neu)                                       | `billable_intervals`             |

## Antwortformat der Fachwerkzeuge

`status` (`belegt` | `teilweise_belegt` | `nicht_verfuegbar` | `nicht_berechtigt`), `asOf`,
`scopeLabel`, `facts[]` (Wert, Einheit, Zeitraum), `sources[]` (Fundstelle, Stand), `limitations[]`,
`nextSteps[]`, `requestId`.
