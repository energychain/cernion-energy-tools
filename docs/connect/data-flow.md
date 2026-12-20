# Cernion Connect – Datenfluss für IT und Datenschutz

Stand: Implementierung CC-03 (Verbindung, Berechtigung, Abrufjournal) und erstes Fachwerkzeug
`regulatory_evidence`. Dieses Blatt beschreibt, was technisch umgesetzt ist. Es ist keine
Rechtsberatung und ersetzt nicht die Prüfung durch Ihren Datenschutz.

## Beteiligte

| Rolle                 | Wer                                                        | Was dort liegt                                          |
| --------------------- | ---------------------------------------------------------- | ------------------------------------------------------- |
| KI-Plattform          | ChatGPT (OpenAI) oder Claude (Anthropic), Konto der Person | Gesprächsverlauf, die Frage, die Antwort des Werkzeugs  |
| Cernion Connect (CET) | STROMDAO                                                   | Verbindungen je Plattform, Abrufjournal (nur Metadaten) |
| Tenant Console        | STROMDAO                                                   | Auftrag, Plätze, Mitgliedschaften, Einladungen          |
| Fachquelle            | Willi-Regulatorik (regulatorische Fachartikel)             | öffentliche Fachinhalte, keine Kundendaten              |

## Ablauf einer Verbindung

1. Die Organisation bucht Cernion Connect. Ein Tenant-Admin lädt eine Person ein. Die Console
   speichert E-Mail-Adresse, Anzeigename, Rolle und freigegebene Fachmodule.
2. Die Person fügt in ChatGPT oder Claude den Cernion-Connector hinzu und meldet sich mit ihrem
   einmaligen Cernion-Code an (OAuth 2.1 mit PKCE). Für jede weitere Plattform erzeugt die Console
   einen eigenen Verbindungscode (15 Minuten gültig, einmalig).
3. Cernion stellt der Plattform ein eigenes Zugangstoken je Person und Plattform aus. Gespeichert
   wird nur sein Hashwert. Das Token taugt ausschließlich für den Cernion-Connect-Endpunkt, nicht
   für andere Cernion-Schnittstellen.
4. Eine Verbindung lässt sich einzeln trennen. Wird eine Person aus der Console entfernt, scheitert
   ihr nächster Abruf auch in einem bereits offenen Gespräch.

## Was bei einem Fachabruf übertragen wird

- **Von der Plattform zu Cernion:** Werkzeugname und die Parameter, die das Sprachmodell aus dem
  Gespräch ableitet, z. B. `thema: netzanschluss` und optional eine kurze Präzisierung (höchstens
  300 Zeichen). Der übrige Gesprächsverlauf wird nicht übertragen.
- **Cernion prüft vor jedem Abruf** die aktuelle Berechtigung bei der Console: Vertrag aktiv, Person
  aktiv, Platz zugewiesen, Fachmodul gebucht und freigegeben. Ist die Console nicht erreichbar,
  wird nichts geliefert (keine zwischengespeicherte Berechtigung).
- **Innerhalb von Cernion:** Das Thema und die Präzisierung gehen als Suchanfrage an
  Willi-Regulatorik. Ein von Cernion genutztes Sprachmodell wählt aus den gefundenen Artikeln die
  Fristpassage aus. Eine Frist wird nur geliefert, wenn die Passage wörtlich im Artikel steht.
- **Von Cernion zur Plattform:** die Antwort mit Fristen, wörtlichem Beleg und Quellenverweis.
  Diese Antwort wird Teil des Gesprächs auf der Plattform und unterliegt deren Bedingungen.

## Was Cernion speichert

| Daten                    | Zweck                  | Inhalt                                                             |
| ------------------------ | ---------------------- | ------------------------------------------------------------------ |
| Verbindung               | Anmeldung, Trennung    | Organisation, Mitglieds-ID, Plattform, Zeitpunkte, Hash des Tokens |
| Abrufjournal             | Kontingent, Abrechnung | Organisation, Verbindung, Werkzeug, Zeitpunkt, Ergebnisart, Dauer  |
| Mitgliedschaft (Console) | Plätze, Einladungen    | E-Mail-Adresse, Anzeigename, Rolle, Module, Status                 |

Das Abrufjournal enthält **keine Fragen, keine Antworten und keine Gesprächsinhalte**. Es zählt nur
verwertbare Abrufe. Fehler, leere Ergebnisse und wiederholt gesendete Anfragen werden nicht
gezählt. Das Kontingent gilt für die Organisation über alle Plattformen hinweg.

## Was nicht übertragen wird

- Keine Daten aus Ihren eigenen Systemen: Das Werkzeug `regulatory_evidence` liest ausschließlich
  öffentliche Fachartikel.
- Keine Preise oder Vertragsdetails über die KI-Plattform. Bestellung und Verwaltung laufen über
  die Console, nicht über ChatGPT oder Claude.
- Kein allgemeiner Zugriff auf Cernion: Die Plattform sieht nur die freigegebenen
  Connect-Werkzeuge.

## Offene Punkte für Ihre Prüfung

- Auftragsverarbeitung mit STROMDAO für Console und Connect.
- Nutzung von ChatGPT oder Claude in Ihrer Organisation: Kontoart (privat, Team, Enterprise),
  Datenverwendung zum Training, Speicherort. Das entscheiden Sie mit dem jeweiligen Anbieter.
- Löschfristen für Abrufjournal und getrennte Verbindungen.
