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
| Art der Eingabe (Befehl, Antwort auf Rückfrage, Inhalt) | generativ | `src/workbench-turn-action.js` | Befehle wirken nur über deterministische Prüfungen (Bestätigung, Rechte, sichtbare Ziele); ein Fehler ändert keinen Zustand |
| Offenlegung an Empfänger außerhalb des Gesprächs | generativ | `src/workbench-disclosure-review.js` | Strukturierte Ausgabe; unvollständige Prüfung gilt als Fehler |
| Auswahl der Fachanleitungen (Skills) | statistisch, bei Unklarheit generativ | `src/workbench-skills.js` | Eindeutig bester Kandidat direkt, sonst Auswahl durch das schnelle Modell |
| Nutzung von Material aus anderen Fällen | generativ | `src/foreign-context-gate.js` | Nur verknüpftes Material mit Herkunft; sonst nur die übertragbare Lehre ohne Kennungen |
| Wissensschleife vor der Antwort | generativ (Abfrageplanung) | `src/workbench-knowledge-loop.js` | Abfragen laufen über die reguläre Evidenzsammlung mit Zugriffsregeln |
| Mandantengedächtnis | generativ | `src/tenant-memory.js` | Nur Aussagen mit Anker im eigenen Text der Person |
| Wissensbedarfe abgleichen | generativ | `src/knowledge-need-recognition.js` | Nur wörtliche Belegstücke aus gespeicherten Aussagen; ohne Treffer keine Zuordnung |
| Antwort auf Rollenrückfrage | generativ | `src/role-signals.js` | Wirkt nur mit wörtlicher Basis aus der Nachricht; keine Rolle ohne Antwort |
| Arbeitskontext erkennen (Rolle, Auftrag, Ziel) | generativ | `src/workbench-role-context.js` | Nur unveränderte Belegstücke aus der Nachricht |
| Fallsuche nach Inhalt | generativ | `src/workbench-case-search.js` | Auswahl nur aus sichtbaren Fällen des Mandanten; keine erfundenen Treffer |
| Fachliche Muster (Micro-Agents) | generativ | `src/micro-agents/recognizer.js`, `src/micro-agents/orchestrator.js` | Erwähnung nur mit wörtlichem Zitat; Mandantendaten nur im Gesprächsumfang |
| Fallanlage und Domänenzuordnung | regelbasiert | `src/domain-router.js` | Fallregeln und Kennungen des Mandanten |
| Vektorsuche (Embeddings) | statistisch | `src/llm-client.js` (`embeddings`) | Ähnlichkeit mit Schwelle; kein generierter Text |
| Verlangte Ausgabeform, Rolle von Kennungen, Gesprächsvorlieben, Rückfrage | generativ | `src/workbench-output-contract.js`, `src/workbench-code-classification.js`, `src/workbench-preference-extraction.js`, `src/workbench-clarification.js` | Geschlossene Schemata; Werte nur mit wörtlichem Beleg aus der Nachricht |
| Fachagenten der Domain Packs | generativ | `src/micro-agents/packs/` (`<pack>.expanders.js`) | Nur für erkannte Muster des Packs; Ergebnis geht in die Prüfung der Antwort |

## Verarbeitungsnachweis je Fall

Jeder Gesprächsschritt eines Falls hält fest, welche Schritte am Fall gearbeitet haben, in der
Reihenfolge ihrer Ausführung: Schritt, Verfahrensklasse (`regelbasiert`, `statistisch`,
`generativ`, `menschlich`), Komponente und bei Modellaufrufen Phase und Modell
(`src/processing-record.js`). Mischketten erscheinen als einzelne Schritte, etwa der generierte
Fallzustand gefolgt von seiner Regelprüfung. Der Nachweis steht im Fallzustand unter `processing`
(die letzten 20 Gesprächsschritte) und ist über `GET /api/workbench/cases/:caseId/state` abrufbar.
Jede Phase im Nachweis ist in der Tabelle oben einer Funktion zugeordnet; ein Modellaufruf ohne
bekannte Phase erscheint als generativer Schritt mit seiner Phase, eine Vektorsuche als
statistischer Schritt. Modellaufrufe über die Ausgabereparatur (`src/workbench-llm-repair.js`)
tragen die Phase ihres Aufrufers; sie dient nur dem Nachweis und ändert weder Modell noch
Aufrufoptionen.
