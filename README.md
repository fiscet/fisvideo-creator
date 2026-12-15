# fisvideo-creator

Orchestratore personale per video multi-scena. Tiene in un database locale gli elements (personaggi, oggetti, ambienti), genera keyframe, clip e audio tramite le API di fal e si pilota da Claude via MCP.

Vedi `docs/ARCHITECTURE.md` per la struttura.

## Installazione

```bash
npm install
cp .env.example .env     # poi inserisci FAL_KEY nel file .env
npm run seed             # importa i 10 elements di seed/elements.json
npm run cache-elements   # scarica le immagini di riferimento in data/
npm run verify-models    # confronta i campi di config/models.json con gli schemi fal
```

La chiave fal va solo nel file `.env`, che è ignorato da git. Non incollarla in chat.

## Collegamento a Claude Desktop

In `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "fisvideo-creator": {
      "command": "npx",
      "args": ["tsx", "/Users/fiscet/Webapps/fisvideo-creator/apps/mcp/src/server.ts"]
    }
  }
}
```

Riavvia Claude Desktop. Se `npx` non viene trovato, usa il percorso assoluto (`which npx`).

## Uso tipico

1. `create_project` con brief, formato, stile, budget e tetto per scena (`sceneBudgetUsd`, consigliato 1,5-2 $ in bozza). Il progetto nasce con la sua bibbia (`bibbia.md` nella cartella del progetto): `get_bible` la legge, `update_bible` ci scrive ogni decisione (stile, brand, audio, modelli, divieti). Impostazioni ed elements citati si aggiornano da soli dal database.
2. Facoltativo: `import_asset` per portare nel progetto immagini, audio o video già pronti (file del Mac o URL), con nome, descrizione e tag. `list_assets` li elenca e li filtra, `update_asset` cambia nome, descrizione e tag.
3. Elements del progetto: `upsert_element` con `projectId` (regole in `rules`), oppure `copy_element` dalla libreria o da un altro progetto. Controlla che le immagini di riferimento non contraddicano le regole: il modello segue l'immagine, non il testo.
4. `update_project` con la geografia della location (lato di guida, corsie, senso di marcia, pendenza, curve, punti di riferimento) e le regole fisse del luogo (`invariants`, es. "The car always stops in the right-hand lane"). Le scene in un altro luogo hanno `useGeography: false`. `list_rules` mostra tutte le regole e i controlli obbligatori di una scena.
5. Claude scrive la scaletta e la salva con `save_storyboard`, citando gli element con `@handle` e compilando per ogni scena la specifica di inquadratura: `shotType`, `actionStart`, `actionEnd`, `continuity` (stato a fine inquadratura), `mustNot`, `transition`, `screenDirection`, `blocking` (posizioni per lato di schermo all'inizio e alla fine) e `acting` (compito d'attore). Una sola azione per clip: un'azione complessa si divide in inquadrature brevi con stacco sull'azione. La risposta contiene già la revisione di regia; `review_storyboard` la ripete dopo ogni modifica.
6. `storyboard_grid`: un'unica immagine con tutte le scene in ordine, da approvare prima di spendere per i keyframe.
7. Per ogni scena: `estimate_cost`, `generate` (keyframe), `check_generations`, `analyze` sul keyframe, `approve` solo se il controllo passa. Un keyframe non controllato non può essere usato per una clip, salvo `allowUncheckedStart` esplicito per prove.
8. Clip: `generate` prima con `quality: "draft"` (HappyWan image-to-video 480p), poi `"final"` (720p). Il keyframe approvato è il primo frame bloccato. Con un modello mai approvato nel progetto si fa una prova alla volta (vedi sotto). `chainFromPrevious` per le transizioni continue, `endAssetId` quando conta l'ultimo frame. `analyze` su ogni clip restituisce l'esito dei giudici e il foglio provini; dopo due clip consecutive approvate, `check_cut`. Poi voiceover e sfx.
9. `add_asset_to_element` per rafforzare un personaggio con una nuova immagine di riferimento, `remove_element_image` per togliere una vista che confonde il modello. Le immagini possono avere ruoli di vista (`front`, `rear`, `side_right`, `three_quarter_rear`, `interior`, `detail`, `wide`): i keyframe scelgono prima la vista coerente con lo shot e poi completano con `primary`/`sheet`/`extra`.
10. `get_spend` per il riepilogo dei costi (generazioni e controlli).
11. `export_project` per copiare il progetto in una cartella autonoma (scene con gli asset approvati, `storyboard.md`, `project.json`).

Dove finiscono i file: `data/progetti/<nome-progetto>/immagini|audio|video/`, con il nome dell'asset. La cartella `data/` nasce alla prima esecuzione (`npm run seed`).

Prova prima la coerenza dei personaggi su una sola scena, poi estendi.

## Regole e controlli per ogni video

Tre livelli, sommati in ogni controllo:

- **Regole di casa** (`config/rules.json`): valgono per ogni video. Ogni regola è una frase in inglese verificabile a vista, con condizioni facoltative (`targets`: keyframe, clip, cut; `shotTypes`; `elementKinds`; `keywords`; `hasBlocking`). Esempi: niente testo, nessuna persona in più, anatomia, identità di personaggi e prodotti, lato del volante, corsia, fisica dei veicoli, movimento plausibile, continuità ai tagli. Per aggiungere un controllo a tutti i video futuri si aggiunge una voce a questo file.
- **Regole degli element** (`rules` in `upsert_element`): seguono l'element del progetto.
- **Regole del progetto** (`invariants` in `update_project`): valgono per le scene con `useGeography` (default).

Regole di element e progetto entrano nei prompt dei keyframe ("Hard rules, true in every frame"), non in quelli delle clip: la clip parte dal keyframe che le rispetta già. Tutte e tre diventano controlli numerati per i giudici, che rispondono a ognuno; una regola violata è un problema grave e boccia, anche se il giudice dice pass. `review_storyboard` avvisa se il progetto non ha regole fisse, se un element ricorrente non ha regole o ha una sola immagine di riferimento (il modello può specchiarlo).

### Prodotti che cambiano stato

Se in una scena un prodotto (element di tipo prop) cambia stato (preso, spostato, rivelato), una clip con un modello che vede solo il primo frame viene bloccata (`reference_required`): il modello inventerebbe le parti del prodotto che non vede. Serve `endAssetId` con un ultimo frame in cui il prodotto è corretto (e uno spostamento piccolo), oppure dividere l'azione in inquadrature più brevi. Un modello a riferimenti (HappyWan o Seedance reference-to-video) vede le foto del prodotto ma non blocca il primo frame: ricompone sfondo e posizioni, quindi si usa solo su scelta esplicita dell'utente. `allowNoProductReference` solo per prove esplicite. Il prodotto conta come "cambiato" se la scena lo cita con `@handle` in `motionPrompt` o `actionEnd`, o se un cambio di `continuity` lo nomina.

### Prompt delle clip

Il prompt di una clip contiene solo ciò che si muove, in quest'ordine: aggancio al primo frame, `motionPrompt`, fine (`actionEnd`), camera, `mustNot`, chi è in campo, recitazione, divieti fissi brevi. Massimo 1.500 caratteri: niente geografia, regole fisse, stato di continuità o nota di stile, che stanno già nel primo frame. Con i modelli a riferimenti l'aggancio è la prima riga ("Image 1 is the first frame...") con la sintassi del modello (`referenceLabel` in `config/models.json`: `@Image{n}` per Seedance, `Image {n}` per HappyWan), e al massimo due foto per element. Prima del 14/12/2026 i prompt arrivavano a 11.000 caratteri e i modelli ne ignoravano quasi tutto.

## Elements del progetto

Ogni element appartiene a un progetto: modificarlo non tocca gli altri progetti. Gli element senza progetto formano la libreria (`npm run seed` la riempie): un `@handle` che il progetto non ha viene copiato dalla libreria al primo uso, e da lì è del progetto. `copy_element` copia un element dalla libreria o da un altro progetto; `list_elements` e `get_element` senza `projectId` mostrano la libreria. La migrazione 8 ha assegnato ogni element esistente ai progetti che lo citano (con una copia per ciascuno se più di uno).

## Spesa e autorizzazioni

- Budget del progetto e tetto per scena (`sceneBudgetUsd`, keyframe + clip + controlli). Quando una scena tocca il tetto la generazione si ferma (`scene_budget_exceeded`): si ripensa l'inquadratura invece di rigenerarla.
- Alzare o togliere budget e tetto, superarli (`allowOverBudget`) e approvare in deroga ai giudici (`overrideReason`) richiedono `userApproval` con le parole testuali dell'utente. Le deroghe sono contate in `get_project` (`overrides`): se crescono, il metodo non sta funzionando.
- Prova pilota: con un modello video mai approvato nel progetto si genera una sola clip alla volta (`pilot_required`), finché l'utente non ne approva una. Una prova sbagliata si cancella con `delete_asset`.
- La spesa dei controlli resta registrata anche quando si cancella l'asset controllato (migrazione 10).

## Requisiti

- ffmpeg per fogli provini, concatenazione e controllo dei tagli: `brew install ffmpeg` (oppure `FFMPEG_PATH` nel file `.env`). Senza ffmpeg i giudici funzionano lo stesso, ma senza foglio provini.

## Comandi

- `npm test`: test con provider finto, nessuna chiamata di rete e nessun costo.
- `npm run typecheck`
- `npm run mcp`: avvia il server MCP a mano (utile per vedere gli errori).

## Note

- I prezzi con `verified: false` in `config/models.json` sono stime; quelli dei giudici a token vengono letti dalla risposta quando disponibili.
- I giudici sbagliano anche loro (taratura del 12/12/2026: trovano circa l'80% dei difetti, mancano soprattutto i cambi di geometria della strada dentro una clip). Il foglio provini restituito da `analyze` serve a controllare a vista.
