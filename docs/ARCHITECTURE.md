# Architettura

Obiettivo: un orchestratore personale per video multi-scena, pilotabile da Claude via MCP, con una struttura che permetta di aggiungere un'interfaccia grafica più avanti senza toccare la logica.

## Livelli

```
apps/mcp          adattatore MCP (oggi)
apps/web          interfaccia web (futura, non ancora creata)
      \          /
       packages/core        logica, dati, provider
```

- `packages/core` contiene tutto ciò che conta: dominio, database SQLite, registro dei modelli, provider (fal, mock), compilatore dei prompt, controllo del budget e la classe `Studio`.
- `Studio` (`packages/core/src/studio.ts`) è l'unico punto di ingresso. Ogni adattatore chiama i suoi metodi e non contiene regole di business.
- `apps/mcp` traduce i metodi di `Studio` in tool MCP. È sottile di proposito: se un tool diventa complicato, la logica va spostata in `Studio`.
- `apps/web` (futura): una app Next.js può importare `@fisvideo/core`, chiamare `createStudio()` nelle route o nei server action e ascoltare l'evento `generation` emesso da `Studio` per aggiornare la UI. I metodi restituiscono dati serializzabili, già pronti per essere mostrati.

## Asset

Un asset è un file del progetto: immagine, audio o video, con nome, descrizione e tag.

- **Caricati**: `import_asset` copia un file del computer (o scarica un URL) in `data/media/<progetto>/assets/`.
- **Generati**: quando una generazione riesce, `Studio` crea l'asset (nome automatico tipo "S2 keyframe 3", tag con la fase) e lo collega alla generazione, che conserva prompt, modello e costo. `parentAssetId` indica da quale asset deriva (il keyframe di una clip, il primo riferimento di un keyframe).
- **Uso**: una scena sceglie i suoi asset con `approve` (keyframe e clip, ma anche voiceover ed effetti); un keyframe può usare altri asset come riferimento (`referenceAssetIds`); una clip può partire da un asset a scelta (`startAssetId`); un'immagine può diventare riferimento di un element (`add_asset_to_element`, il file viene copiato).
- **Eliminazione**: `delete_asset` toglie l'asset e le approvazioni. Il file caricato viene cancellato, quello generato resta perché appartiene alla generazione.

Le generazioni restano il registro tecnico (stato, richiesta al provider, costo); gli asset sono ciò che l'utente vede e organizza.

## Flusso di produzione

1. **Elements**: personaggi, oggetti e ambienti con descrizione, regole ("Never: ...") e immagini di riferimento. Si citano nei prompt con `@handle`.
2. **Scaletta**: scene con prompt visivo, movimento, regia, voiceover, sfx. La salva Claude (o chiunque) con `save_storyboard`; gli `@handle` inesistenti vengono rifiutati.
3. **Keyframe**: il compilatore sostituisce `@handle` con i nomi, aggiunge le schede degli element e allega le immagini di riferimento al modello di image-edit.
4. **Approvazione**: si sceglie il keyframe migliore (generato o caricato). Qui si controlla la coerenza dei personaggi prima di spendere sui video.
5. **Clip**: image-to-video a partire dal keyframe approvato. Bozza economica o versione finale.
6. **Audio**: voiceover ed effetti sonori per scena.
7. **Montaggio**: non ancora implementato (vedi sotto).

## Regia e controlli di qualità

L'harness esiste per non spendere soldi in clip sbagliate. Le regole stanno nel codice, non nella memoria di chi lo usa.

- **Geografia della location** (`projects.geography`, tool `update_project`): lato di guida, corsie, senso di marcia, pendenza, curve, punti di riferimento. Entra in ogni prompt e nei controlli.
- **Regole** (`rules.ts`): regole di casa in `config/rules.json` (valide per ogni video, filtrate per fase, tipo di inquadratura, tipo di element, parole chiave, blocking), regole degli element (`elements.rules_json`) e del progetto (`projects.invariants_json`). `promptRules` mette nei prompt quelle di element e progetto; `checkRules` passa ai giudici tutte quelle applicabili come controlli numerati; `parseJudgeOutput` trasforma ogni `checks[].ok = false` in un problema grave (`invariant`). `review_storyboard` segnala progetto senza regole, element ricorrenti senza regole o con una sola vista.
- **Specifica di inquadratura** per scena: `shotType`, `actionStart` (primo frame), `actionEnd` (ultimo frame), `continuity` (stato a FINE inquadratura, chiave → valore), `mustNot`, `transition`, `screenDirection`. Lo stato iniziale di una scena è quello finale della precedente (`shotStates` in `direction.ts`).
- **Prompt compilati** (`keyframeSections`, `clipSections`): il keyframe riceve lo stato iniziale e cosa mostra il primo frame; la clip riceve inizio, fine, i soli cambi ammessi (da → a), cosa resta fermo, i divieti, la geografia e la regia. Se il modello ha un limite di lunghezza (`maxPromptChars`) si tolgono prima le sezioni meno importanti.
- **Revisione di regia** (`reviewStoryboard`, tool `review_storyboard`, eseguita anche da `save_storyboard`): dati mancanti, azioni che i modelli sbagliano (`RISK_RULES`: camminate all'indietro, soggettive, auto senza conducente, portiere non fissate, prese di oggetti, cadute, testo), cambi di stato non descritti, troppe azioni per clip, inversioni della direzione di schermo, suggerimento di concatenare le transizioni continue.
- **Blocking in coordinate di schermo** (`blocking`: per ogni personaggio lato dello spettatore, profondità, postura, cosa tiene e verso dove guarda, all'inizio e alla fine): diventa le righe "In frame only" e "Blocking in viewer coordinates" del prompt, viene confrontato sui tagli (salti di lato, oggetti in mano che cambiano) ed è richiesto con due o più personaggi.
- **Compito d'attore** (`acting`): obiettivo e tattica, lo sguardo come azione (dal metodo della skill higgsfield-acting-director); entra nel prompt della clip e nel controllo.
- **Divieti fissi** in coda a ogni clip: niente testo né loghi, nessuna persona in più, niente musica, nulla che appare o sparisce senza causa.
- **Fedeltà del prodotto**: i giudici controllano gli element di tipo prop citati nella scena (nella clip al primo, a metà e all'ultimo frame); il giudice di immagini riceve anche la loro immagine di riferimento.
- **Storyboard a griglia** (`storyboard_grid`): un'unica immagine con una vignetta per scena, da approvare prima dei keyframe.
- **Routing per tipo di inquadratura** (`routing` in `config/models.json`): modello indicato a mano > routing per `shotType` > default.
- **Giudici** (`judges` e `qa` in `config/models.json`, `qa.ts`): modelli di visione che confrontano il risultato con la specifica della scena (mai un intento scritto a mano). Default: `gemini-image` sui keyframe, `video-understanding` + `gemini-video` sulle clip, `gemini-image` sui tagli. Basta un giudice che boccia (o un problema di gravità media o alta) per bocciare. Ogni esito è salvato nella tabella `reviews` e il suo costo conta nella spesa.
- **Cancelli**: `approve` rifiuta keyframe e clip bocciati (o con controllo in corso) salvo `overrideReason`, registrata come deroga; una clip non parte da un keyframe bocciato.
- **Fotogrammi** (`frames.ts`, serve ffmpeg): foglio provini a 2 fotogrammi al secondo con i tempi per ogni clip controllata, `extract_frame` per concatenare (`chainFromPrevious`), `check_cut` per confrontare ultimo e primo frame ai tagli.
- **Frame finale** (`endAssetId`) e **soggetti** per i modelli che li supportano (`input.endImage`, `input.elements`: Kling cita i soggetti come `@Element1`).

Le istruzioni di lavoro per l'assistente sono nel server MCP (`INSTRUCTIONS` in `apps/mcp/src/server.ts`): arrivano al client a ogni connessione.

## Generazioni asincrone

`generate` invia la richiesta al provider, salva `request_id` nel database e risponde subito. `check_generations` interroga il provider, scarica il file in `data/media/` e aggiorna stato e costo. Se il processo si riavvia, le generazioni in corso si riprendono dal database.

## Budget

- Ogni progetto può avere un `budgetUsd`. `generate` rifiuta le richieste che lo supererebbero (stima + speso).
- `maxCostUsd` pone un tetto alla singola chiamata.
- Le generazioni fallite hanno costo 0 e non contano nella spesa.
- I prezzi sono in `config/models.json`, con il campo `verified`. Quelli con `verified: false` sono stime da confrontare con la pagina del modello.

## Aggiungere un modello o un provider

- Nuovo modello su fal: aggiungi una voce a `config/models.json` con endpoint, mappatura dei campi e percorso dell'URL nell'output. Poi `npm run verify-models`.
- Nuovo provider (WaveSpeed, Replicate, API ufficiali): implementa `MediaProvider` (`submit`, `poll`, `upload`) in `packages/core/src/providers/`, registralo in `createStudio` e imposta `provider` nelle voci dei modelli. Per ora lo schema accetta `fal` e `mock`: estendi l'enum in `models.ts`.

## Dati

Tutto in `data/` (ignorata da git, creata alla prima esecuzione). Si può cambiare cartella con `STUDIO_DATA_DIR`.

```
data/
  studio.db
  elements/<handle>/                  immagini di riferimento degli element
  progetti/<nome-progetto>/
    immagini/ audio/ video/           file con il nome dell'asset (s2-keyframe-3.png)
  esportazioni/<nome-progetto>-<data>/
    scena-01-<titolo>/                asset approvati: keyframe, clip, voce, effetti
    storyboard.md  project.json       scaletta leggibile, metadati e costi
```

- Il nome della cartella del progetto si ricava dal nome alla creazione e poi resta stabile (rinominare il progetto non la sposta). A parità di nome si aggiunge `-2`, `-3`.
- Rinominare un asset rinomina anche il file e aggiorna il percorso della generazione collegata.
- Il database conserva i percorsi relativi a `data/`, quindi si può spostare l'intera cartella.
- `export_project` copia, non sposta: lo si può ripetere (ogni export ha data e ora nel nome). Con `includeAll` copia anche gli asset non approvati.

## Non ancora fatto

- Montaggio finale (Remotion o ffmpeg) con voiceover, effetti e musica. Gli asset approvati per scena sono già il suo ingresso naturale.
- Durata e anteprime degli asset (oggi si salva solo il tipo MIME).
- Musica (nessun modello configurato) e montaggio a tempo di musica.
- Benchmark dei modelli video per tipo di inquadratura (il routing è pronto, le scelte vanno misurate).
- Interfaccia web.
