# Datenverarbeitung, Modellanbieter und Trainingsausschluss

Diese Seite legt offen, wie CET Daten verarbeitet, welche Modellanbieter es anspricht, wo Daten
liegen und dass Produktivdaten nicht zum Training allgemeiner Modelle verwendet werden.
Angaben, die vom Betrieb abhängen, ergänzt der Betreiber im Abschnitt „Betreiberangaben“.

## Verarbeitungskette

1. **Eingang:** Nachricht, Anhang oder Systemreferenz erreicht CET über Open WebUI, die
   Workbench-API, MCP oder einen Webhook. Dateien werden als Original mit SHA-256-Hash abgelegt
   (`services/files.service.js`); der extrahierte Text verweist auf das Original.
2. **Verständnis und Fallzustand:** CET bildet daraus den Fallzustand mit Belegen, Aussagen,
   Hypothesen, Rollen und Handlungsgrenzen (`src/case-state.js`).
3. **Modellaufruf:** Für Verständnis, Antwort, Prüfung und Bewertung ruft CET ein Sprachmodell
   ausschließlich über die zentrale Fassade `src/llm-client.js` auf. Sie protokolliert Anbieter,
   Modell, Phase und Laufzeit je Aufruf (Tracing) und setzt Kontingente durch.
4. **Ausgabe:** Antwort, Fallzustand und Prüfergebnis werden im Mandantenkontext gespeichert.

## Modellanbieter

CET ist anbieterneutral. Der Anbieter wird über `LLM_PROVIDER` gewählt:

| Adapter | Anbieter | Betriebsform |
|---|---|---|
| `gemini` | Google Gemini API | Cloud-Dienst des Anbieters |
| `openai`, `openai-compat`, `azure` | OpenAI-kompatible Endpunkte, auch Azure OpenAI oder eigene Gateways | Cloud oder selbst betrieben |
| `ollama` | Lokale Modelle über Ollama | Vollständig in der eigenen Betriebszone |

Modelle je Phase sind konfigurierbar (`LLM_MODEL`, `WORKBENCH_LLM_MODEL`, `LLM_PHASE_MODELS`,
`LLM_EMBEDDING_MODEL`). Welche Modelle produktiv laufen, steht im Tracing jedes Aufrufs.

## Was an den Modellanbieter geht

- die für den Schritt nötigen Ausschnitte aus Nachricht, Fallzustand und Belegen,
- keine Zugangsdaten: Geheimnisse werden aus Mail- und Werkzeugdaten entfernt, Logs und
  gespeicherte Diagnosen werden immer maskiert,
- Maskierung personenbezogener Angaben im Prompt mit `LLM_PROMPT_SCRUBBING=true`. Ist sie aus,
  gelangen solche Angaben unmaskiert an den Anbieter; die Entscheidung trifft der Betreiber.

## Speicherorte

CET speichert in eigenen Datenhaltungen des Betriebs (PouchDB/LevelDB, SQLite, Objektspeicher).
Die Pfade sind je Dienst über Umgebungsvariablen gesetzt (`*_DB_PATH`, `OBJECT_STORE_DB_PATH`,
siehe `.env.example`). Es gibt keinen Speicherort bei Dritten, außer dem Modellaufruf selbst und
ausdrücklich angebundenen Integrationen.

## Kein Training auf Produktivdaten

- CET enthält keinen Pfad, der Produktivdaten zum Training oder Feintuning allgemeiner
  Sprachmodelle verwendet oder an einen Anbieter zu diesem Zweck übergibt. Der Code enthält
  keine Fine-Tuning- oder Trainings-Upload-Aufrufe an Modellanbieter.
- Mandantenspezifische statistische Modelle, etwa Prognosen, entstehen nur aus Daten dieses
  Mandanten und bleiben in diesem Mandanten.
- Gelernte Arbeitsweisen (Projekt-Skills, Korrekturen) sind mandantenbezogene Programme und
  Einträge, keine Modellgewichte.
- Ob ein Cloud-Anbieter Aufrufdaten für eigenes Training nutzen darf, regeln dessen
  Vertragsbedingungen. Für den Betrieb mit Produktivdaten sind nur Anbieter oder Tarife
  zulässig, die Training auf Kundendaten vertraglich ausschließen, oder der lokale Betrieb
  über `ollama`.

### Durchsetzung je Aufruf

Jeder Modellaufruf läuft durch `src/llm-training-guard.js`:

| Anbieter | Modus | Wie |
|---|---|---|
| `ollama` | `local` | Verarbeitung lokal, kein Anbietertraining |
| `openai`, `openai-compat`, `azure` | `request_option` | jede Chat-Anfrage trägt `store: false` |
| `gemini` | `contract` oder `unverified` | kein Anfrageparameter; vertraglicher Ausschluss wird mit `LLM_TRAINING_EXCLUSION=contract` und `LLM_TRAINING_EXCLUSION_REF` festgehalten |

Ein Aufruf mit `training: true` oder `allowTraining` wird vor dem Versand abgewiesen
(`LLM_TRAINING_BLOCKED`) und als `governance.event` gemeldet. Mit `LLM_NO_TRAINING_STRICT=true`
wird auch ein Anbieter ohne belegten Ausschluss (`unverified`) abgewiesen; für den Betrieb mit
Produktivdaten ist das die vorgesehene Einstellung. Der Modus steht am Trace jedes Aufrufs
(`cernion.training_exclusion`) und im Versionsstempel jedes Falls. Das Nutzungsprotokoll des
Mandanten zählt die Aufrufe je Ausschlussmodus pro Tag und Monat (`byTrainingExclusion` in
`llm_tokens_per_day` und `llm_tokens_per_month`); ein Aufruf mit `unverified` ist dort sichtbar.

## Betreiberangaben

Der Betreiber trägt hier ein und hält aktuell:

| Angabe | Eintrag |
|---|---|
| Betriebsort und Rechenzentrum | _vom Betreiber zu ergänzen_ |
| Aktiver Modellanbieter und Tarif mit Trainingsausschluss | _vom Betreiber zu ergänzen_ |
| Unterauftragsverarbeiter mit Zweck und Ort | _vom Betreiber zu ergänzen_ |
| Auftragsverarbeitungsvertrag, Datum und Fassung | _vom Betreiber zu ergänzen_ |
| Stand von `LLM_PROMPT_SCRUBBING` | _vom Betreiber zu ergänzen_ |

Eine Vorlage für die Datenschutz-Folgenabschätzung liegt in `docs/DSFA_TEMPLATE.md`.
