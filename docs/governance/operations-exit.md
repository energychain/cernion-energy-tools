# Betrieb, Verfügbarkeit und Exit

## Betriebszone

CET ist eine Node.js-Anwendung (Moleculer-Dienste) mit eigenen Datenhaltungen: PouchDB/LevelDB,
SQLite und Objektspeicher. Sie läuft vollständig in einer vom Betreiber kontrollierten Umgebung.
Eine externe Verbindung braucht sie nur für den gewählten Modellanbieter und ausdrücklich
angebundene Integrationen (siehe `integration-matrix.md`). Mit dem Adapter `ollama` laufen auch
die Modelle in derselben Zone. Open WebUI wird als eigener Container betrieben.

## Verfügbarkeit und Bereitstellung

- Releases werden als unveränderliche Fassung gebaut und vorab geprüft. Die Übergabe erfolgt im
  Blue/Green-Verfahren zwischen zwei Prozessen hinter einem Front-Proxy. Ein Rückfall ist ein
  Wechsel zurück auf den vorherigen Prozess (`docs/DEPLOYMENT_RUNBOOK.md`,
  `docs/RUNBOOK_CUTOVER_ROLLBACK.md`).
- Ein Deploy schlägt geschlossen fehl, solange eine Prüfung für den Commit aussteht oder rot ist.
- Fehler werden redigiert protokolliert und sind über Observability-Dienste und Dashboards
  sichtbar (`docs/observability/`). Laufende Aufträge lassen sich über den Job-Store
  wiederaufnehmen.
- Datensicherung und Wiederherstellung laufen über den Backup-Orchestrator mit Snapshot und
  Restore.

## Datenportabilität und Exit

- Fachdaten bleiben in den führenden Systemen. CET hält Fallzustände, Belege, Gedächtnis und
  Konfiguration.
- Konfigurationen, die das Verhalten bestimmen, sind versioniert im Repository: Funktionsmodell,
  Signal-Katalog, Fähigkeitskatalog, Domänenpakete, Blueprint-Pakete. Jede generierte Datei ist
  mit `--check` reproduzierbar.
- Datenhaltungen sind offene Formate (PouchDB/CouchDB-Dokumente, SQLite) und lassen sich über
  den Backup-Orchestrator vollständig sichern und in eine andere Umgebung übertragen.
- Der Modellanbieter ist über `LLM_PROVIDER` austauschbar, ohne Codeänderung.
- Bei Vertragsende übergibt der Betreiber die Sicherung und die versionierte Konfiguration und
  löscht die Mandantendaten nach Bestätigung des Exports.

## Exit-Paket je Mandant

`GET /api/tenant-exit/package` (Mandantenadministration) erzeugt das Exit-Paket als JSON
(`services/tenant-exit.service.js`, `src/tenant-exit.js`). Jede Objektklasse wird über die reguläre,
zugriffsgeprüfte Aktion ihres Dienstes gelesen; das Manifest nennt je Klasse Status
(`included`, `partial`, `error`), Anzahl, Inhalts-Hash, Quellaktionen, Grenzen und Fehler, dazu den
Release-Stand und einen Hash über das ganze Paket.

| Objektklasse            | Inhalt                                                                                                                  | Grenze                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Fälle                   | Fallliste ohne Seitenbegrenzung, Fallübersicht mit Belegen, Fallzustand mit Umschlag, Korrekturen und Versionen je Turn | nur Fälle der eigenen Freigabestufe                                           |
| Originalreferenzen      | Hash, Name, Typ, Größe, Fall- und Projektbezug je Original                                                              | ohne Dateiinhalt; Inhalt über `/api/files/:fileId/content` oder die Sicherung |
| Auditdaten              | Verarbeitungsprotokolle der letzten 200 Turns                                                                           | Sicherheitsereignisse als hashverkettete Dateien vom Betreiber                |
| Konfiguration           | Mandanten- und Nutzerzuordnungen, Mandantenaussagen                                                                     | Kontingente, Zustellkanäle werden neu gesetzt                                 |
| Taxonomien              | Prozessfamilien, Funktionsaktivierung                                                                                   | instanzweite Kataloge über ihre Version                                       |
| Rollenmodelle           | alle Versionen des Organisationsmodells, Rollenvorschläge                                                               | –                                                                             |
| Korrekturen             | Korrekturprotokoll, Mandanten-Skills mit Versionen                                                                      | –                                                                             |
| Modell-/Regelreferenzen | aktive Modellkonfiguration, Regressionsläufe                                                                            | Regelversionen je Fall stehen im Fallzustand                                  |

`manifest.nonPortable` nennt, was das Paket nicht trägt, mit Migrationsweg und Restrisiko.
`manifest.complete` ist nur wahr, wenn jede Klasse vollständig gelesen wurde. Abhängigkeiten und
Lizenzgrenzen: [`dependency-inventory.md`](dependency-inventory.md).
