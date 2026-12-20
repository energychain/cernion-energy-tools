# Abhängigkeiten, Lizenzgrenzen und Austauschbarkeit

Inventar der Komponenten, von denen CET abhängt, mit Lizenz, Datenort, Austauschbarkeit und
Auswirkung auf einen Exit (RFP NFR-005). CET selbst steht unter GPL-3.0; der Quellcode ist
öffentlich, ein Betrieb ohne den Anbieter ist damit lizenzrechtlich möglich.

## Betriebskomponenten und Dienste

| Komponente                                       | Anbieter                                | Lizenz / Lizenzgrenze                                                                             | Datenort                    | Austauschbar                              | Exit-Auswirkung                                  |
| ------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------- | ----------------------------------------- | ------------------------------------------------ |
| CET (Moleculer-Dienste)                          | STROMDAO                                | GPL-3.0                                                                                           | Betriebszone des Betreibers | –                                         | Quellcode und Daten verbleiben beim Betreiber    |
| Node.js                                          | OpenJS Foundation                       | MIT                                                                                               | Betriebszone                | nein (Laufzeit)                           | keine                                            |
| PouchDB/LevelDB, SQLite                          | Apache-2.0 / Public Domain              | offene Formate                                                                                    | Betriebszone                | über Export und Sicherung                 | Daten lesbar ohne CET                            |
| Open WebUI                                       | Open WebUI                              | Open-WebUI-Lizenz (BSD-3 mit Branding-Klausel ab v0.6.6); eingesetzte Version prüft der Betreiber | eigener Container           | ja, CET bietet eine OpenAI-kompatible API | Chatverlauf über Open WebUI exportieren          |
| Budibase-Arbeitsoberfläche (optional)            | Budibase                                | GPL-3.0 (Community), Enterprise-Funktionen gesondert                                              | eigener Container           | ja, Ansichten lesen die CET-API           | keine Fachdaten in Budibase                      |
| Qdrant (optional)                                | Qdrant                                  | Apache-2.0                                                                                        | Betriebszone                | ja, Vektorindex wird neu berechnet        | Index neu aufbauen                               |
| Sprachmodell Cloud (`gemini`, `openai`, `azure`) | Google, OpenAI, Microsoft               | Vertragsbedingungen des Anbieters; Trainingsausschluss nur mit passendem Tarif                    | Rechenzentrum des Anbieters | ja, `LLM_PROVIDER` ohne Codeänderung      | Regressionslauf und Freigabe für das neue Modell |
| Sprachmodell lokal (`ollama`)                    | Ollama                                  | MIT; Modelllizenz je Modell                                                                       | Betriebszone                | ja                                        | wie oben                                         |
| Fachauskünfte Willi-Mako (optional)              | STROMDAO                                | Vertrag                                                                                           | Anbieter                    | ja, abschaltbar                           | Fachauskünfte entfallen, Fälle bleiben           |
| Öffentliche Register (MaStR, OEP)                | Bundesnetzagentur, Open Energy Platform | Nutzungsbedingungen der Register                                                                  | Registerbetreiber           | –                                         | nur lesend, keine Exit-Wirkung                   |

## npm-Pakete

Stand: `package-lock.json` dieses Repositorys, nur Laufzeitpakete (ohne Entwicklungswerkzeuge).

- 33 direkte Abhängigkeiten. Lizenzen: MIT (18), Apache-2.0 (11), ISC (2), BSD-2-Clause (1),
  MIT-0 (1).
- 366 Laufzeitpakete einschließlich transitiver Abhängigkeiten. Lizenzen: MIT 275, Apache-2.0 39,
  ISC 24, BSD-3-Clause 7, BlueOak-1.0.0 6, BSD-2-Clause 3, Unlicense 2, sonstige freie
  Lizenzen 4.
- Ohne Lizenzangabe im Lockfile: 6 Pakete (`cli-color`, `clui`, `end-stream`,
  `level-write-stream`, `png-js`, `write-stream`). Sie sind vor dem Pilot einzeln zu prüfen.
- Keine Laufzeitabhängigkeit verlangt eine kommerzielle Lizenz. Die Anbieter-SDKs
  (`@google/generative-ai`) sind Apache-2.0; die Nutzungsgrenzen liegen im Anbietervertrag.

Neu erzeugen:

```bash
node -e "const l=require('./package-lock.json');const c={};for(const[k,v]of Object.entries(l.packages)){if(!k||v.dev)continue;c[v.license||'?']=(c[v.license||'?']||0)+1}console.log(c)"
```

## Nicht portable Elemente

Was das Exit-Paket nicht trägt, mit Migrationsweg und Restrisiko, nennt das Paket selbst
(`manifest.nonPortable`, siehe [`operations-exit.md`](operations-exit.md)): Cloud-Modellanbieter,
Vektorindex, Chatverlauf in Open WebUI.
