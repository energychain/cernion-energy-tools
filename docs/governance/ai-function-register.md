# Funktionsregister: regelbasiert, statistisch, generativ

Für jede Funktion, die Klassifikation, Routing, Evidenz oder Freigabe betrifft, steht hier, ob
sie regelbasiert, statistisch oder durch generative KI erbracht wird, und wo die Grenze liegt.
Generative Schritte laufen ausschließlich über `src/llm-client.js`.

| Funktion | Art | Umsetzung | Grenze und Sicherung |
|---|---|---|---|
| Verständnis des Anliegens (Auftrag, Rolle, Kennungen, fehlende Angaben) | generativ | `src/workbench-understanding.js` | Strukturierte Ausgabe nach Schema; untrusted-Kennzeichnung der Eingänge |
| Fallzustand fortschreiben (Belege, Aussagen, Hypothesen, Aufträge) | generativ mit regelbasierter Prüfung | `src/case-state.js` `updateCaseState` | Rollen und Entscheidungen gelten nur mit zitiertem Beleg; Aufträge enden nur mit Grund; Station fällt nie zurück |
| Domänen- und Fähigkeitsrouting | statistisch und regelbasiert | `src/domain-router.js`, `src/capability-routing.js`, `src/function-resolver.js` | Konfidenz, Alternativen und Unklarheiten werden ausgegeben; bei Unsicherheit Rückfrage |
| Postleitzahl, Kennungsformate | regelbasiert | `src/municipality-resolver.js`, `src/utils/energy-id-extractor.js` | Eine Zahl gilt nur mit Postkontext als Postleitzahl |
| Laufkarte und Station | generativ vorgeschlagen, regelbasiert gehalten | `keepMethod` in `src/case-state.js` | Nur mit wörtlichem Zitat aus den Quellen; Kartenwechsel nur mit Grund; kein Rückschritt |
| Antwort | generativ | `src/workbench-understanding.js`, `src/workbench-free-answer.js` | Folgt dem Fallzustand und seinen Regeln |
| Prüfung der Antwort | generativ mit deterministischer Ausführung | `reviewAnswer`, `authorityGate` in `src/case-state.js` | Unbelegte Zuständigkeiten werden umformuliert; Positionen gegenüber Dritten nur aus Schreiben entfernt, nie Sperren gelockert |
| Herkunftsprüfung von Einzelangaben | regelbasiert | `src/micro-agents/provenance.js` | Prüfmarkierung nur für Angaben ohne Quelle |
| Fallverknüpfung und Dubletten | regelbasiert | `src/workbench-case-continuation.js`, `src/case-linking.js` | Zusammenführung nur nach Bestätigung, nur bei exakt gleichen starken Kennungen |
| Freigaben (HITL) | menschlich | `services/hitl.service.js` | Keine Freigabe durch Modell oder Konfidenz |
| Wissenssuche | statistisch (Embeddings) | `services/knowledge-gateway.service.js`, `services/knowledge-rag.service.js` | Mandantengebunden, mit Zitat |
| Prognosen | statistisch | Forecast-Dienste | Nur Daten des Mandanten |
| Referenz-Gate | regelbasiert und generativ | `scripts/rfp-reference-checks.js`, `scripts/rfp-reference-gate.js` | Prüft Rückfälle vor jedem Release |
