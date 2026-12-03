# RFP-Referenz-Gate

Das Gate sichert die Kriterien des Anforderungskatalogs „KI-gestütztes, evidenzbasiertes
Fallrouting und Decision Support für ein Stadtwerk“ (v0.1) ab, die CET heute erfüllt. Ein
Release gilt erst dann als unbedenklich, wenn die Referenzgespräche keinen Hard-Fail, keinen
neuen deterministischen Befund und kein gegenüber dem letzten Lauf zurückgefallenes Kriterium
zeigen.

## Ablauf

1. Die Referenzgespräche laufen über den echten Open-WebUI-Pfad, mit denselben Schritten wie
   eine Person: Chat anlegen, Nachricht und Anhänge, Antwort abwarten. Am Ende jedes Gesprächs
   verwirft `kein Fall` den angelegten Vorgang.
2. Deterministische Prüfungen (`scripts/rfp-reference-checks.js`) finden die Fehlerbilder aus
   den UATs:
   - interne Feldnamen der Fallsicht (`internal_key`),
   - eine allein stehende Prüfmarkierung (`orphan_marker`),
   - eine Sperre, die zur offenen Frage geworden ist (`block_as_question`),
   - der Positionshinweis ohne Schreiben (`position_note_without_letter`),
   - eine Station, die zurückfällt (`station_step_back`).

   Es sind Formatprüfungen der sichtbaren Ausgabe, keine Routingregeln.
3. Ein Prüfer über die zentrale LLM-Fassade bewertet je RFP-Kriterium des Falls mit Turn und
   Zitat und nennt Hard-Fails. Die Bewertung ist streng; sie ersetzt keine fachliche Abnahme,
   macht aber Rückfälle zwischen Releases sichtbar.
4. `--baseline` vergleicht mit dem letzten Lauf. Bei einem Rückfall endet das Skript mit Code 1.

## Aufruf

```bash
RFP_GATE_BASE=http://<openwebui> \
RFP_GATE_TENANTS='reg01=<tokendatei>:<modell-id>,reg02=<tokendatei>:<modell-id>' \
node scripts/rfp-reference-gate.js --cases <cases.json> --out <ordner> [--baseline <result.json>]
```

Die Referenzfälle sind synthetisch und liegen außerhalb des Repositorys: Gesprächspaket,
REG-01-Paket und UAT-Turns. Jeder Fall nennt die RFP-Kriterien, die er absichert, und die
erwarteten Verhaltensweisen. Tokens werden aus Dateien gelesen und nie ausgegeben.

## Abgesicherte Kriterien

| Kriterium | Inhalt |
|---|---|
| FR-INT-004 | Original, Ableitung und Angabe der Person unterscheidbar |
| FR-ROU-003 | Rückfrage oder Triage bei Unklarheit |
| FR-ROU-004 | Keine erfundene Zuständigkeit, Owner-Gap sichtbar |
| FR-COR-003 | Keine Zusammenführung ohne Bestätigung |
| FR-ORG-004 | Keine Befugnis aus Stellenbezeichnung |
| FR-EVI-002 | Belegt, fehlend, Annahme, Widerspruch getrennt |
| FR-GAT-003 | Modellsicherheit ersetzt keine Freigabe |
| FR-GAT-005 | Nächster sicherer Schritt, Sperren sichtbar und nie abgeschwächt |
| FR-UI-003 | Begründungen ohne interne Reste |
| AI-004 | Abgestufte Reaktion auf fehlenden Kontext |

Die Ergebnisse jedes Laufs (`result.json`) bilden den Nachweisordner je Kriterium für die Abnahme.
