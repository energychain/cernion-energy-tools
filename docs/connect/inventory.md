# Cernion Connect – Bestandsaufnahme (CC-01)

Stand: 2026-12-20 · Revision CET `origin/main` 65a0f24d (v0.99.22) · Tenant Console Release
vom 16.11.2026 auf dem internen Server · nur lesende Prüfung, nichts geändert oder deployt.

Grundlage: interner Entwicklungsauftrag „Cernion Connect v1.0“ (außerhalb des Repos). Dieses
Dokument beschreibt den Ist-Zustand und die Entscheidung je Baustein. Die Zielarchitektur steht in
[`architecture.md`](architecture.md).

## 1. Bausteine und Entscheidung

| Baustein          | Ist-Zustand (Codepfad, Test)                                                                                                                                                                                                                                                                                                                                                                                  | System  | Entscheidung                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Remote-MCP-Server | `src/mcp-transport.js`, `services/mcp-server.service.js`, `tests/mcp-transport.test.js`. JSON-RPC über Streamable HTTP unter `/api/mcp`, 9 Meta-Tools (`cernion_ask`, `cernion_search`, …). Sitzungen nur im Speicher; nach Deploy HTTP 404 und neues `initialize`. In Claude bereits als Connector „CET“ eingebunden.                                                                                        | CET     | **übernehmen**; Connect-Fachtools als eigener, begrenzter Katalog ergänzen (keine Meta-Tools, kein `execute_read` für Kunden) |
| OAuth 2.1         | `src/oauth-server.js`, `src/oauth-store.js`, `docs/oauth.md`, `tests/oauth-server.test.js`. Authorization Code + PKCE, RFC 8414/9728, DCR und statischer Client. **Consent = Einfügen eines `ck_`-Tokens**; `access_token` ist dieses Token. Clients und Codes nur im Speicher.                                                                                                                               | CET     | **ergänzen**: Anmeldung per Einladung statt Token-Paste, eigenes Grant-Token je Plattformverbindung, persistente Grants       |
| Identität         | `services/token-manager.service.js`: SHA-256-gespeicherte Tokens mit `tenantId`, `userId`, Scope `read-only`/`full-access`; höchstens 20 aktive Tokens je Installation (REST). `services/auth.service.js`: OIDC/SAML hinter `AUTH_FOUNDATION_MODE`, laut CHANGELOG nicht produktionsreif.                                                                                                                     | CET     | **neu**: Identity, Membership und ProviderConnection; Token-Manager bleibt für Service-/Admin-Tokens                          |
| Org-Modell        | `services/org-model.service.js`, `docs/ORG_MODEL.md`: Funktionen je Prozessfamilie, versioniert, **ohne Personen**.                                                                                                                                                                                                                                                                                           | CET     | **nicht verwechseln**; Fachrolle für Connect wird eigenständig an der Membership geführt                                      |
| Kontingente       | `services/tenant-quota.service.js`, `src/rate-quota-store.js`, `src/rate-quota/factory.js`: Ratenlimits und Quoten für LLM-Tokens, Async-Jobs, RAG-Chunks je Tag/Monat. Keine Reservierung, kein Fachabruf als Einheit, keine Vorgangskennung.                                                                                                                                                                | CET     | **neu** (UsageEvent-Journal mit Reservierung); Treiber-/Speicherlogik wiederverwenden, wo passend                             |
| Sidecars          | `services/agent-sidecar.service.js` (`/descriptor`, `/tools`, `/mcp/tools/:name/call`), `services/chatgpt-sidecar.service.js` (`/sessions`, `/s/:ticket/*`, `/metering`). Ticket-basierte Sitzungen; `metering` ist eine redigierte Sitzungszusammenfassung.                                                                                                                                                  | CET     | **nicht als Kundenidentität oder Journal verwenden**; nur als Referenz für Antwortformen                                      |
| GRID-Fachdaten    | MaStR-Logik in `services/mastr-quality.service.js`, `assets`, `grid-connection`, `residual-load`. Kein Werkzeug `grid_generation_delta`; Gebietsbindung je Tenant nicht als bestätigte Konfiguration vorhanden.                                                                                                                                                                                               | CET     | **ergänzen**: Werkzeug über bestehende MaStR-Pfade, Gebiet aus Tenant-Konfiguration                                           |
| REG / BRIEF       | Regulierungs- und Evidenzpfade vorhanden (`willi-regulatorik`, Evidence Registry), kein Soll-Vertrag `regulatory_evidence` / `management_brief`.                                                                                                                                                                                                                                                              | CET     | **ergänzen** in CC-05                                                                                                         |
| Tenant Console    | Release vom 16.11.2026 auf dem internen Server, getrennte Dienste für Console und privilegierten Provisioning-Daemon. Node ohne Framework, SQLite: `tenants`, `users`, `usage_events`, `billable_intervals`, `receipts`, `audit_log`, `knowledge_*`, `permission_reviews`. Provisioning-Saga dry-run/live mit Gates. Metering `tenant_month`/`user_month`, Regel `full_month_if_active_any_day`, ohne Preise. | Console | **erweitern** (Auftrag, Produkt, Plätze, Einladungen, Export); kein paralleles Portal                                         |
| Faktura           | Keine Anbindung in CET oder Console.                                                                                                                                                                                                                                                                                                                                                                          | extern  | **Export-Datei** an bestehende Faktura, kein Rechnungsversand                                                                 |

## 2. Befunde, die vor CC-03 zu klären sind

1. **Console ohne Versionskontrolle.** Die Arbeitsquelle der Console
   ist im Workspace-Git unversioniert; das laufende Release weicht davon ab (u. a. `server.js`,
   `public/app.js`, `provision-*.js`; Rechte-Review-Dateien fehlen im Release). Es gibt keinen
   prüfbaren Stand. Vorschlag: eigenes Repository, Release-Stand als Ausgangscommit.
2. **E-Mail global eindeutig.** `users.email` ist `UNIQUE` über alle Tenants. Eine Person kann damit
   nur einem Tenant angehören; das widerspricht der Mehrfachmitgliedschaft aus dem Zielmodell.
   Zusammenführung nur über E-Mail ist laut Auftrag ohnehin ausgeschlossen → Identity und Membership trennen.
3. **Widerruf pro Plattform nicht möglich.** Der OAuth-`access_token` ist das CET-Token selbst;
   Entzug wirkt auf alle Clients gleichzeitig, und der Entzug eines einzelnen Grants ist nicht vorgesehen.
4. **Token-Obergrenze.** 20 aktive Tokens je Installation passen nicht zu Grants je Person und
   Plattform. Grants brauchen eine eigene Tabelle, nicht den Token-Manager.
5. **In-Memory-Zustand.** OAuth-Clients, Codes und MCP-Sitzungen gehen bei Deploy verloren. Für
   Grants (lange gültig) nicht tragfähig; für Codes und Sitzungen akzeptabel.
6. **Kontingent-Einheit fehlt.** Bestehende Quoten zählen Modell-Tokens, der Auftrag verlangt
   erfolgreiche Fachabrufe mit Reservierung und Vorgangskennung.

## 3. Offene Plattformfragen

| Frage                                          | Stand                                                                                                                                                                                                          |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Testkonten                                     | **Keine Testkonten vorhanden** (2026-12-20). Nur persönliche Bestandskonten. Admin-Freigabe je Workspace (Business/Enterprise, Team/Enterprise) ist damit nicht nachweisbar → Szenario 8 teilweise ausstehend. |
| Custom Connector mit persönlichem Claude-Konto | Ein Connector „CET“ ist bereits verbunden. Zu prüfen: OAuth mit statischem Client, Widerruf, Verhalten ohne Organisations-Admin.                                                                               |
| Custom MCP in ChatGPT mit persönlichem Konto   | Zu prüfen anhand der aktuellen OpenAI-Hilfe (Developer Mode / Custom Apps, Planverfügbarkeit). Nicht vorausgesetzt.                                                                                            |
| Stabile Vorgangskennung je Client              | Unbekannt, ob ChatGPT/Claude bei Wiederholung dieselbe Tool-Call-ID senden. Im Pilot messen; bis dahin Klärfall statt Doppelbuchung.                                                                           |
| Skills-Bündelung                               | Claude-Plugin (Connector + Skills) im Organisationsmarktplatz und ChatGPT-Plugin mit Skills nur mit Workspace-Konten prüfbar → ausstehend.                                                                     |
| OAuth-Client je Plattform                      | DCR (ChatGPT) und statischer Client (Claude laut `docs/oauth.md`) parallel betreiben; Redirect-URIs je Plattform fest hinterlegen.                                                                             |

## 4. Kostenannahmen (Platzhalter, nicht gemessen)

Formel laut Auftrag: Preisuntergrenze = (Betrieb + Support + Datenlizenzen + CET-Rechen-/Modellkosten) / (1 − Zielanteil Deckungsbeitrag).
Alle Größen sind offen und werden im Pilot erhoben:

- **Modellkosten je Fachabruf:** GRID ist überwiegend deterministisch (MaStR-Abfrage), REG/BRIEF benötigen LLM-Verdichtung über `src/llm-client.js`. Messpunkt: Modell-Tokens je Werkzeugaufruf aus dem LLM-Tracing.
- **Betrieb:** Bestehender interner Server und Produktivinstanz; anteilige Zuordnung durch Operations.
- **Datenlizenzen:** Pilot nur öffentliche (MaStR, Amtsblätter) und synthetische Daten → 0 angenommen, vor Regelbetrieb prüfen.
- **Support/Onboarding:** Pilot-Workshop und Einrichtung separat kalkulieren.

## 5. Aufwand je Arbeitspaket (Schätzung)

| Paket | Inhalt                                                                                                            | Schätzung                    |
| ----- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| CC-01 | dieses Dokument, Architektur, zwei Machbarkeitstests (ausstehend ohne Testkonten)                                 | 1 PT, erledigt bis auf Tests |
| CC-02 | Katalog, Import, Preisversion, Paketrechner                                                                       | 1–2 PT, Kern geliefert       |
| CC-03 | Console-Repo, Auftrag/Platz/Einladung, Grant-OAuth, Entitlement-Prüfung, `grid_generation_delta`, Journal, Entzug | 8–12 PT                      |
| CC-04 | zweiter Tenant, Nebenläufigkeit, Ablauf, Pilotwechsel, Abgleich, Export                                           | 5–8 PT                       |
| CC-05 | REG, BRIEF, Skills je Plattform, Referenzfragen                                                                   | 6–10 PT                      |
| CC-06 | UAT, Betrieb, Order-to-Invoice, Entscheidungsvorlage                                                              | 3–4 PT                       |

## 6. Testplan

| Szenario (Auftrag §10) | Test                                                                                                                                                                                                                                                                        | Ebene                            |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 1 Katalog              | `tests/connect/catalog.test.js` (vorhanden)                                                                                                                                                                                                                                 | Unit                             |
| 2 Mandantentrennung    | `tests/connect/entitlements.test.js`: Nord 12 MW / Süd 7 MW, fremde Quellenreferenz, Cache-Schlüssel mit Tenant                                                                                                                                                             | Unit + Integration               |
| 3 Plätze               | Console `connect-store.test.mjs`: letzter Platz bei zwei gleichzeitigen Einladungen, Verbindungscode ohne zweiten Platz; CET `connect-http.test.js`: Entfernen sperrt den nächsten Aufruf in offener Sitzung                                                                | Integration (SQLite-Transaktion) |
| 4 Rollen               | BRIEF ohne REG, Verwaltungsrolle ohne Fachabruf, unbekannter Tenant                                                                                                                                                                                                         | Unit                             |
| 5 Kontingent           | `tests/connect/metering.test.js`: letzte Einheit bei zwei parallelen Abrufen, Wiederholung gleicher Vorgangskennung, Freigabe bei Fehler, Periodengrenze mit kontrollierter Uhr                                                                                             | Unit                             |
| 6 Auftrag              | `tests/connect/billing.test.js`: Bereitstellung fortsetzen ohne zweiten Tenant, wiederholter Export mit gleicher ID, neue Preisliste ändert alten Vertrag nicht, Pilot ohne Folgerechnung                                                                                   | Unit + Console                   |
| 7 Fachqualität         | Leitfall Regulierungsfristen (Netzanschluss, § 14a EnWG, Marktkommunikation): `regulatory-evidence.test.js` – nur wörtlich belegte Fristen, „keine Frist belegt“ ≠ „Quelle nicht erreichbar“; Referenzfragen je Thema gegen Willi-Regulatorik **ausstehend** (Testumgebung) | Unit + Fixture                   |
| 8 Echter Bedienweg     | manuell je Webclient mit Protokoll; **ausstehend bis Testkonten**                                                                                                                                                                                                           | manuell                          |

Simulation, Testumgebung und Produktion werden in jedem Bericht getrennt ausgewiesen.
