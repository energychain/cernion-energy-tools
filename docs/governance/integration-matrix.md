# Integrationsmatrix

Für jede Integration: führendes System, Datenobjekte, Lese- und Schreibrichtung, Verhalten bei
Ausfall und verantwortliche Rolle. Grundsatz: Fachsysteme bleiben führend; CET liest, bereitet
Entwürfe vor und schreibt nur, wo es ausdrücklich freigeschaltet und durch ein Gate abgesichert
ist.

| Integration | Führend | Datenobjekte | CET liest | CET schreibt | Bei Ausfall | Verantwortliche Rolle |
|---|---|---|---|---|---|---|
| Open WebUI (`services/openai-compatible.service.js`) | Open WebUI für Chatverlauf | Nachrichten, Dateireferenzen | ja | Antworten in den Chat | Antwort mit Hinweis, kein stiller Verlust; Fall bleibt im Mandanten | Betrieb |
| Dateikanal (`services/files.service.js`) | CET-Objektspeicher (Original mit Hash) | Dateien, extrahierter Text | ja | Ablage des Originals | Fehler mit Klärhinweis; nicht lesbare Seiten werden als solche markiert | Betrieb |
| Wissensbasen (`services/knowledge-gateway.service.js`) | Wissensplattform des Mandanten | Dokumente, Abschnitte | ja, mit Zitat | Indexierung durch Berechtigte | Kein externer Ersatz; fehlende Quelle wird nicht als Fehlen gewertet | Wissensredaktion |
| E-Mail (`src/workbench-mail-evidence.js`) | Postfach | Mails als Beleg | ja, nach Freigabe des Kontos | nein; Versand ist gesperrt (`external_message_send`) | Werkzeugfehler wird gemeldet | Fachbereich |
| MCP-Server (`services/mcp-server.service.js`) | CET | Fähigkeiten, Lesezugriffe | über RBAC-Gate | nur freigegebene Prozesse mit Quittung | Abweisung mit Code | Betrieb |
| Webhooks (`services/webhooks.service.js`) | Empfängersystem | Ereignisse | – | signierte Ereignisse (HMAC) | Wiederholplan, Abschalten nach Fehlserie | Betrieb |
| Identität (OIDC/SAML, `src/auth/`) | Identity Provider | Personen, Rollen | ja | nein | Anmeldung schlägt sicher fehl | Informationssicherheit |
| Öffentliche Register (MaStR, OEP, `services/mastr-*`, `services/oep.service.js`) | Registerbetreiber | Anlagen- und Netzdaten | ja | nein | Hinweis auf nicht verfügbaren Stand | Fachbereich |
| Fachwissen extern (`services/willi-*.service.js`) | Anbieter | Fachauskünfte | ja, als allgemeines Fachwissen gekennzeichnet | nein | Hinweis; keine Ersatzbehauptung | Fachbereich |
| Budibase-Arbeitsoberfläche (`integrations/budibase`) | CET | Fallansichten | ja | keine beliebigen Schreibzugriffe | Ansicht ohne Daten | Betrieb |

Schreibzugriffe auf Fachsysteme (Status, Zuordnung, Buchung, Versand) sind nicht freigeschaltet.
CET schlägt sie als nächsten Schritt vor und führt sie als Handlungsgrenze, bis eine autorisierte
Rolle sie im führenden System ausführt.
