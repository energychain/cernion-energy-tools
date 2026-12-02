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
