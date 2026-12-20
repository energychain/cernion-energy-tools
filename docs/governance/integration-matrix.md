# Integrationsmatrix

Für jede Integration: führendes System, Datenobjekte, Lese- und Schreibrichtung, Verhalten bei
Ausfall und verantwortliche Rolle. Grundsatz: Fachsysteme bleiben führend; CET liest, bereitet
Entwürfe vor und schreibt nur, wo es ausdrücklich freigeschaltet und durch ein Gate abgesichert
ist.

| Integration                                                                      | Führend                                | Datenobjekte                 | CET liest                                     | CET schreibt                                         | Bei Ausfall                                                             | Verantwortliche Rolle  |
| -------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------- | --------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------- | ---------------------- |
| Open WebUI (`services/openai-compatible.service.js`)                             | Open WebUI für Chatverlauf             | Nachrichten, Dateireferenzen | ja                                            | Antworten in den Chat                                | Antwort mit Hinweis, kein stiller Verlust; Fall bleibt im Mandanten     | Betrieb                |
| Dateikanal (`services/files.service.js`)                                         | CET-Objektspeicher (Original mit Hash) | Dateien, extrahierter Text   | ja                                            | Ablage des Originals                                 | Fehler mit Klärhinweis; nicht lesbare Seiten werden als solche markiert | Betrieb                |
| Wissensbasen (`services/knowledge-gateway.service.js`)                           | Wissensplattform des Mandanten         | Dokumente, Abschnitte        | ja, mit Zitat                                 | Indexierung durch Berechtigte                        | Kein externer Ersatz; fehlende Quelle wird nicht als Fehlen gewertet    | Wissensredaktion       |
| E-Mail (`src/workbench-mail-evidence.js`)                                        | Postfach                               | Mails als Beleg              | ja, nach Freigabe des Kontos                  | nein; Versand ist gesperrt (`external_message_send`) | Werkzeugfehler wird gemeldet                                            | Fachbereich            |
| MCP-Server (`services/mcp-server.service.js`)                                    | CET                                    | Fähigkeiten, Lesezugriffe    | über RBAC-Gate                                | nur freigegebene Prozesse mit Quittung               | Abweisung mit Code                                                      | Betrieb                |
| Webhooks (`services/webhooks.service.js`)                                        | Empfängersystem                        | Ereignisse                   | –                                             | signierte Ereignisse (HMAC)                          | Wiederholplan, Abschalten nach Fehlserie                                | Betrieb                |
| Identität (OIDC/SAML, `src/auth/`)                                               | Identity Provider                      | Personen, Rollen             | ja                                            | nein                                                 | Anmeldung schlägt sicher fehl                                           | Informationssicherheit |
| Öffentliche Register (MaStR, OEP, `services/mastr-*`, `services/oep.service.js`) | Registerbetreiber                      | Anlagen- und Netzdaten       | ja                                            | nein                                                 | Hinweis auf nicht verfügbaren Stand                                     | Fachbereich            |
| Fachwissen extern (`services/willi-*.service.js`)                                | Anbieter                               | Fachauskünfte                | ja, als allgemeines Fachwissen gekennzeichnet | nein                                                 | Hinweis; keine Ersatzbehauptung                                         | Fachbereich            |
| Budibase-Arbeitsoberfläche (`integrations/budibase`)                             | CET                                    | Fallansichten                | ja                                            | keine beliebigen Schreibzugriffe                     | Ansicht ohne Daten                                                      | Betrieb                |

Schreibzugriffe auf Fachsysteme (Status, Zuordnung, Buchung, Versand) sind nicht freigeschaltet.
CET schlägt sie als nächsten Schritt vor und führt sie als Handlungsgrenze, bis eine autorisierte
Rolle sie im führenden System ausführt.

## Maschinenlesbarer Integrationsvertrag für Datenquellen

Eine angebundene Datenquelle (`POST /api/datasources`, `PUT /api/datasources/:id`) trägt ihren
Vertrag im Feld `integrationContract` (`src/integration-contracts.js`):

| Merkmal               | Feld                                                           | Regel                                                                 |
| --------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------- |
| Führendes System      | `leadingSystem`                                                | Pflicht                                                               |
| Datenobjekte          | `objects[].name`, `objects[].fields`                           | Pflicht; nur diese Felder verlassen einen Lesevorgang                 |
| Leserichtung          | `read.direction` (`source_to_cet` oder `none`), `read.objects` | Nur genannte Objekte; Lesen nur mit `GET`/`HEAD`                      |
| Schreibrichtung       | `write.mode` (`disabled` oder `enabled`), `write.objects`      | Nur `cet_to_source`; deaktiviert ohne Objekte, aktiviert mit Objekten |
| Fehlerverhalten       | `errorBehaviour.onFailure`, `retry`, `escalation`              | Pflicht; jede Abweisung nennt Wiederholung und Eskalation             |
| Verantwortliche Rolle | `responsibleRole`                                              | Pflicht                                                               |

- Ein Vertrag mit Lücke oder Widerspruch wird abgewiesen (`INTEGRATION_CONTRACT_INVALID`); jede
  Änderung erhöht die Version, die vorige bleibt in `integrationContractHistory`.
- Lesen (`datasource-connector.read`, auch Cache und Schemaerkennung) prüft den Vertrag, bevor die
  Quelle aufgerufen wird: nicht vereinbartes Objekt `INTEGRATION_OBJECT_NOT_APPROVED`, falsche
  Richtung `INTEGRATION_DIRECTION_DENIED`. Felder außerhalb des Objekts werden verworfen und als
  `droppedFields` benannt; jede Zeile trägt `_provenance` mit führendem System, Objekt und
  Vertragsversion.
- Schreiben (`POST /api/datasources/:sourceId/write`) braucht einen Vertrag
  (`INTEGRATION_CONTRACT_MISSING`), einen aktivierten Schreibweg (`INTEGRATION_WRITE_DISABLED`) und
  ein vereinbartes Objekt; eine Abweisung geschieht vor jedem Aufruf der Quelle, es ändert sich
  nichts.
- Export aller Verträge: `GET /api/integration-contracts`.
- Für Sandbox- und Abnahmetests liefert der Connector `inline` die konfigurierten synthetischen
  Zeilen ohne Verbindung zu einem System.
- Grenzen: Ein Lesen ohne registrierte Datenquelle (Vorschau mit Ad-hoc-Konfiguration) hat keinen
  Vertrag; das Register der Datenquellen ist instanzweit, nicht je Mandant.
