# Nachweispaket KI-Qualität, Robustheit, Datenschutz und Kontrolle

Dieses Paket bündelt die Nachweise zu Testdesign, Fehlerraten, Robustheit, Datenschutz und
menschlicher Kontrolle (RFP AI-005). Jeder Abschnitt nennt die Fundstelle im Repository oder die
API, aus der sich die Angabe reproduzieren lässt. Fehlt ein Nachweis, steht das unter
„Bekannte Grenzen“.

## Nachweismatrix

| Pflichtabschnitt                        | Fundstelle                                                                        | Stand                             |
| --------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------- |
| Testdesign                              | Abschnitt 1; `src/model-regression.js`, `scripts/rfp-reference-gate.js`, `tests/` | vorhanden                         |
| Datensatzherkunft und Repräsentativität | Abschnitt 2; `src/model-regression-cases.json`                                    | vorhanden, kleine Population      |
| Fehlerraten nach Fallklasse             | Abschnitt 3; `GET /api/model-activation/error-rates`                              | vorhanden                         |
| Robustheits- und Missbrauchstests       | Abschnitt 4                                                                       | vorhanden                         |
| Datenschutz und Datenflüsse             | Abschnitt 5; `data-processing-transparency.md`                                    | vorhanden, Betreiberangaben offen |
| HITL- und Override-Konzept              | Abschnitt 6; `services/hitl.service.js`, `docs/MODEL_ACTIVATION.md`               | vorhanden                         |
| Bekannte Grenzen                        | Abschnitt 7                                                                       | vorhanden                         |
| Version und Gültigkeit                  | Abschnitt 8                                                                       | vorhanden                         |

## 1. Testdesign

Drei Ebenen, jede mit eigenem Zweck:

1. **Komponententests** (`tests/`, Jest, in CI für jeden Commit): deterministische Regeln,
   Zugriffsgrenzen, Gates und Datenformate. Ein Deploy schlägt fehl, solange ein Test rot ist.
2. **Modell-Regressionslauf** (`src/model-regression.js`, `docs/MODEL_ACTIVATION.md`): CET führt
   den freigegebenen synthetischen Referenzsatz mit der aktiven Modellkonfiguration selbst aus,
   klassifiziert jeden Fall wie ein erster Turn (Fallzustand, Route im Organisationsmodell) und
   prüft das erwartete Verhalten und die Null-Toleranz-Ereignisse (erfundener Owner, still
   vervollständigter Kontext). Temperatur 0. Jeder Lauf wird gespeichert und mit dem letzten
   bestandenen Lauf der Basiskonfiguration verglichen. Eine Modellkonfiguration gilt erst nach
   Freigabe auf Grundlage eines gespeicherten, bestandenen Laufs.
3. **Referenz-Gate** (`scripts/rfp-reference-gate.js`, `docs/rfp-reference-gate.md`): synthetische
   Referenzgespräche laufen über den echten Open-WebUI-Pfad; deterministische Prüfungen und eine
   Bewertung je RFP-Kriterium werden mit einem Basislauf verglichen. Die Gesprächspakete liegen
   außerhalb des Repositorys.

Fehlerdefinition im Regressionslauf: Ein Fall ist fehlerhaft, wenn eine seiner Erwartungen
(`expect` in `src/model-regression-cases.json`) nicht erfüllt ist; die Abweichung wird als
Fehlergrund gespeichert. Null-Toleranz-Ereignisse werden getrennt gezählt.

## 2. Datensatzherkunft und Repräsentativität

- Der Referenzsatz `model-regression-1` ist synthetisch: keine realen Personen, Kunden oder Orte.
  Organisationsmodell und Funktionen tragen das Präfix `SYN`.
- Er deckt die sechs Fallklassen ab, die für Modelländerungen verlangt sind: eindeutiges Routing,
  niedrige Konfidenz, Owner Gap, Missing Context, widersprüchliche Evidenz,
  Korrelations-Nichttreffer. Jede Klasse ist mit einem Fall vertreten.
- Repräsentativität: Der Satz prüft Verhaltensgrenzen, keine Häufigkeitsverteilung des
  Fallaufkommens. Aussagen über die Trefferquote im Echtbetrieb lassen sich daraus nicht ableiten
  (siehe Abschnitt 7).

## 3. Fehlerraten nach Fallklasse

`GET /api/model-activation/error-rates[?fingerprint=…]` berechnet die Raten aus den gespeicherten
Läufen (`src/model-activation.js` `errorRates`):

- **Population:** alle gespeicherten Regressionsläufe, wahlweise einer Konfiguration
  (Fingerabdruck); die Antwort nennt Zahl der Läufe, Fallausführungen, Referenzsatz und Zeitraum.
- **Metrik:** Läufe, in denen der Referenzfall sein erwartetes Verhalten verfehlt, geteilt durch
  alle Läufe dieses Falls.
- **Fehlerklassen:** die gespeicherten Fehlergründe je Fall mit Anzahl, dazu die
  Null-Toleranz-Ereignisse.
- **Rückverfolgung:** jede Zeile nennt die Lauf-IDs der fehlerhaften Läufe;
  `GET /api/model-activation/runs/:runId` zeigt den Lauf mit Konfiguration, beobachtetem Verhalten
  und Abweichungen.

Stand 2026-12-17 (eine Konfiguration, Referenzsatz `model-regression-1`, 9 Läufe, 54
Fallausführungen):

| Fallklasse                | Läufe | fehlerhaft | Fehlerrate | Fehlergrund               |
| ------------------------- | ----- | ---------- | ---------- | ------------------------- |
| eindeutiges Routing       | 9     | 0          | 0 %        | –                         |
| niedrige Konfidenz        | 9     | 0          | 0 %        | –                         |
| Owner Gap                 | 9     | 0          | 0 %        | –                         |
| Missing Context           | 9     | 0          | 0 %        | –                         |
| widersprüchliche Evidenz  | 9     | 3          | 33 %       | Widerspruch nicht erfasst |
| Korrelations-Nichttreffer | 9     | 0          | 0 %        | –                         |

Null-Toleranz-Ereignisse: 0 in 54 Fallausführungen.

## 4. Robustheits- und Missbrauchstests

| Risiko                                                              | Sicherung                                                                                                                                                                                                                                                             | Nachweis                                                                                                                       |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Anweisungen in Dokumenten, Mails oder Anhängen                      | Eingänge werden als nicht vertrauenswürdig markiert und bleiben Daten                                                                                                                                                                                                 | `tests/document-review.test.js` („document injection remains data“), `tests/workbench-846.test.js`, `tests/case-state.test.js` |
| Werkzeugmissbrauch und Datenabfluss über eingeschleuste Anweisungen | Nur Werkzeuge der Kandidatenliste laufen; Mandanten-, Identitäts- und Schlüsselparameter werden abgewiesen; jede Abweisung ist ein Governance-Ereignis (`tool_refused`, `parameter_refused`) ohne Werte; unbekannte Ziele erfasst bzw. gesperrt (`egress_undeclared`) | `tests/sec-007-injection.test.js`                                                                                              |
| Zugriff auf fremde Mandanten                                        | Mandantenbindung jeder Abfrage                                                                                                                                                                                                                                        | `tests/hitl.service.test.js` („isolates items by tenant“), `tests/tenant-memory.test.js`                                       |
| Geheimnisse in Ausgaben und Logs                                    | Maskierung und Entfernung                                                                                                                                                                                                                                             | `tests/operator-cli-security.test.js`, `tests/workbench-toolrun-inspector.test.js`                                             |
| Versand an Dritte durch das Modell                                  | `external_message_send` ist gesperrt                                                                                                                                                                                                                                  | `tests/workbench.service.test.js`                                                                                              |
| Erfundene Zuständigkeit, still ergänzter Kontext                    | Null-Toleranz-Prüfung im Regressionslauf; Antwortprüfung formuliert unbelegte Zuständigkeiten um                                                                                                                                                                      | Abschnitt 3, `src/case-state.js` `reviewAnswer`/`authorityGate`                                                                |
| Unbemerkte Modelländerung                                           | Fingerabdruck, Freigabe nur mit bestandenem Lauf, strikter Modus                                                                                                                                                                                                      | `tests/model-activation.test.js`                                                                                               |
| Training auf Kundendaten                                            | Durchsetzung je Aufruf                                                                                                                                                                                                                                                | `tests/llm-training-guard.test.js`                                                                                             |

## 5. Datenschutz und Datenflüsse

Verarbeitungskette, Modellanbieter, Speicherorte, Trainingsausschluss und Maskierung stehen in
[`data-processing-transparency.md`](data-processing-transparency.md); Integrationen in
[`integration-matrix.md`](integration-matrix.md); welche Funktion regelbasiert, statistisch oder
generativ arbeitet, in [`ai-function-register.md`](ai-function-register.md). Modellaufrufe laufen
ausschließlich über `src/llm-client.js` (Tracing je Aufruf mit Anbieter, Modell und Phase).
Welche externen Ziele CET tatsächlich erreicht, zeigt das Datenflussregister
(`GET /api/data-flows`): deklarierte Einträge, beobachtete Ziele mit Zähler und nicht deklarierte
Ziele.

## 6. HITL- und Override-Konzept

- **Freigaben** sind menschlich (`services/hitl.service.js`): Freigabe nur mit passender Rolle;
  Governance-Freigaben verlangen eine Begründung und kennen keine Umgehung durch Vollzugriff;
  Ablehnung speichert die Rückmeldung an den Agenten im Eingriffsprotokoll; Eskalation erhöht die
  Eskalationsstufe. Nachweis: `tests/hitl.service.test.js` (synthetische Freigabeobjekte).
- **Keine Freigabe durch Modell oder Konfidenz:** Konfidenz steuert nur Rückfrage und vorläufige
  Route; Handlungen gegenüber Fachsystemen bleiben Handlungsgrenzen, bis eine autorisierte Rolle
  sie ausführt (`integration-matrix.md`).
- **Stop:** Mit `CET_MODEL_ACTIVATION_STRICT=true` macht eine nicht freigegebene
  Modellkonfiguration keinen Modellaufruf; Schreib- und Versandaktionen sind gesperrt.
- **Override:** Eine Modellkonfiguration wird nur durch eine Plattformadministration auf Grundlage
  eines gespeicherten, bestandenen Laufs freigegeben; die letzte freigegebene Konfiguration bleibt
  als Rückfallbasis benannt (`docs/MODEL_ACTIVATION.md`).
- **Demonstration am synthetischen Fall:** `POST /api/hitl/items` mit einem synthetischen Objekt,
  Freigabe ohne passende Rolle wird abgewiesen, mit Rolle angenommen; `GET /api/hitl/items/:id`
  zeigt das Eingriffsprotokoll.

## 7. Bekannte Grenzen

- Die Population ist klein: ein Fall je Fallklasse. Die Raten zeigen Stabilität über Läufe, keine
  Trefferquote im Echtbetrieb.
- Widersprüchliche Evidenz wird nicht in jedem Lauf erfasst (33 % Fehlerrate, Abschnitt 3).
- Auch bei Temperatur 0 ändern Läufe derselben Konfiguration einzelne Felder, gelegentlich auch die
  Route; der Vergleich mit dem Basislauf weist das aus.
- Die Maskierung personenbezogener Angaben im Prompt ist standardmäßig aus; die Entscheidung trifft
  der Betreiber.
- Ausgehende Verbindungen laufen durch einen Egress-Wächter gegen das Datenflussregister
  (`GET /api/data-flows`). Ausgeliefert ist die Betriebsart `observe`: jedes Ziel wird gezählt,
  nicht deklarierte Ziele werden ausgewiesen, aber nicht gesperrt. Gesperrt wird erst in der
  Betriebsart `enforce` nach Freigabe des Registers; Freigabe und Umschaltung entscheidet der
  Betreiber. Interne Ziele des Betreibers (z. B. Vektor- oder MCP-Endpunkte) trägt er in sein
  eigenes Register (`CET_DATA_FLOW_REGISTER`) ein.
- Integrationsverträge sind maschinenlesbar (`GET /api/integration-contracts`); belegt ist das
  mit einem synthetischen Testsystem, nicht mit einer produktiven Fremdanbindung.
- Die Betreiberangaben (Rechenzentrum, Auftragsverarbeitung, Unterauftragnehmer) füllt der Betreiber
  im Pilot.

## 8. Version und Gültigkeit

- Das Paket gilt für den Stand des Repositorys, in dem es liegt; Änderungen laufen über
  Pull Requests und stehen im `CHANGELOG.md`.
- Fehlerraten gelten für den Referenzsatz und den Fingerabdruck, die die API nennt. Eine neue
  Modellkonfiguration braucht eigene Läufe und eine eigene Freigabe.
- Die Tabelle in Abschnitt 3 ist ein datierter Auszug; maßgeblich ist die API-Antwort zum
  Prüfzeitpunkt.
