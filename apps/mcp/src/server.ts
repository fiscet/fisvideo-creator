import { readFile, stat } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { createStudio, StudioError, SceneInputSchema, type Generation, type QaReport, type Studio } from "@fisvideo/core";

/**
 * Adattatore MCP: nessuna logica di business qui. Ogni tool chiama il servizio
 * `Studio` di @fisvideo/core, lo stesso che userà una futura interfaccia web.
 * Attenzione: su stdio non si scrive mai su stdout, i log vanno su stderr.
 */

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

const json = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

async function run(fn: () => Promise<ToolResult> | ToolResult): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    const text = e instanceof StudioError ? `${e.code}: ${e.message}` : `Errore inatteso: ${(e as Error).message}`;
    if (!(e instanceof StudioError)) console.error(e);
    return { content: [{ type: "text", text }], isError: true };
  }
}

const StageSchema = z.enum(["keyframe", "clip", "voiceover", "sfx"]);
const ReferenceRoleSchema = z.enum([
  "primary",
  "sheet",
  "extra",
  "front",
  "rear",
  "side",
  "side_right",
  "three_quarter_front",
  "three_quarter_rear",
  "top",
  "interior",
  "detail",
  "wide",
]);
const GenOptions = {
  model: z.string().optional().describe("Id del modello (vedi list_models). Se omesso si usa il default della fase."),
  quality: z.enum(["draft", "final"]).optional().describe("Solo clip: draft = modello economico, final = modello di qualità."),
  count: z.number().int().min(1).max(4).optional().describe("Numero di varianti da generare (default 1)."),
  voice: z.string().optional().describe("Solo voiceover: voce da usare."),
  referenceAssetIds: z.array(z.string()).optional().describe("Keyframe: asset immagine aggiuntivi. Modelli reference-to-video (solo su scelta dell'utente): asset immagine, video o audio come riferimenti."),
  startAssetId: z.string().optional().describe("Solo clip: asset immagine di partenza, al posto del keyframe approvato."),
  endAssetId: z.string().optional().describe("Solo clip: asset immagine dell'ultimo frame (modelli con frame finale, es. happy-wan-i2v, h3-max-i2v). Obbligatorio quando un prodotto cambia stato. Funziona per piccoli spostamenti: per azioni grandi dividi la scena in inquadrature più brevi."),
  chainFromPrevious: z
    .boolean()
    .optional()
    .describe("Solo clip: parte dall'ultimo frame della clip approvata della scena precedente. Da usare con le transizioni continue."),
  allowUncheckedStart: z
    .boolean()
    .optional()
    .describe("Solo clip: consente esplicitamente di partire da un'immagine senza QA passato. Usare solo per prove o reference già verificate fuori dal sistema."),
  allowNoProductReference: z
    .boolean()
    .optional()
    .describe("Solo clip: consente un modello senza riferimenti e senza ultimo frame anche se un prodotto cambia stato nella scena. Solo per prove esplicite: il modello inventerà le parti del prodotto che non vede nel primo frame."),
};

/** Istruzioni di lavoro inviate al client: il metodo che evita di spendere per clip sbagliate. */
const INSTRUCTIONS = `FisVideoCreator produce video multi-scena. Metodo obbligatorio, in quest'ordine:
1. Leggi la bibbia (get_bible). Ogni decisione dell'utente diventa una regola nella sezione giusta (update_bible): niente diario né storico, la bibbia dice com'è il film, non come ci si è arrivati.
2. Elements: appartengono al progetto (upsert_element con projectId, list_elements con projectId; copy_element per riusarne uno). Prima di generare controlla che ogni immagine di riferimento rispetti le regole dell'element: un riferimento che le contraddice vince sempre sul testo (es. occhiali in testa nella scheda = doppi occhiali nelle clip).
3. Geografia del luogo e regole fisse (invariants) con update_project. Valgono per le scene con useGeography true; una scena in un altro luogo ha useGeography false.
4. Scaletta (save_storyboard): una sola azione per clip. Un'azione complessa (un'auto che parte mentre qualcuno afferra un oggetto) si divide in 2-3 inquadrature brevi con stacco sull'azione: nessun modello la regge in una ripresa unica. motionPrompt descrive solo ciò che si muove, in poche righe; le regole di movimento della scena (l'auto va solo avanti, nessuno entra in campo) vanno in mustNot. Correggi gli errori di review_storyboard; storyboard_grid per far approvare la sequenza all'utente.
5. Keyframe: generate → analyze → guarda tu l'immagine ingrandita (lato di guida, stemmi, oggetti doppi, scala, corsia) → mostrala all'utente. Approva solo con verdetto pass; una deroga (overrideReason) vale solo con le parole testuali dell'utente in userApproval.
6. Clip: il default è image-to-video, con il keyframe approvato come primo frame bloccato. I modelli reference-to-video ricompongono la scena: solo se l'utente li sceglie. Se un prodotto cambia stato serve endAssetId (ultimo frame corretto) e uno spostamento piccolo. Il prompt della clip è corto per costruzione (massimo 1.500 caratteri): non aggiungere regole.
7. Prova pilota: con un modello mai approvato nel progetto si genera UNA clip, la si controlla (analyze + foglio provini guardato da te) e la si fa vedere all'utente. Solo dopo la sua approvazione si generano le altre.
8. Spesa: budget e tetto per scena li alza solo l'utente (userApproval). Se una scena raggiunge il tetto, non rigenerare: ripensa l'inquadratura e chiedi.
9. Dopo due clip consecutive approvate, check_cut sul taglio.
Non mostrare all'utente risultati non controllati. I giudici sbagliano in entrambe le direzioni: ogni loro segnalazione su una regola fissa va verificata a vista, non liquidata.`;

/** Vista compatta di una generazione (senza parametri e prompt completi). */
const compactGen = (g: Generation) => ({
  id: g.id,
  assetId: g.assetId,
  sceneId: g.sceneId,
  stage: g.stage,
  model: g.modelId,
  status: g.status,
  costUsd: g.costUsd,
  outputPath: g.outputPath,
  error: g.error,
  warnings: Array.isArray(g.params.warnings) && g.params.warnings.length ? g.params.warnings : undefined,
});

/** Esito di un controllo, con il foglio provini (o i due frame del taglio) come immagine. */
async function qaResult(report: QaReport): Promise<ToolResult> {
  const out: ToolResult = { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
  if (report.imagePath) {
    try {
      const st = await stat(report.imagePath);
      if (st.size <= 4 * 1024 * 1024) {
        const mimeType = report.imagePath.endsWith(".png") ? "image/png" : "image/jpeg";
        out.content.push({ type: "image", data: (await readFile(report.imagePath)).toString("base64"), mimeType });
      }
    } catch {
      /* il file può mancare: resta il JSON */
    }
  }
  return out;
}

/** Immagini piccole come immagine; il resto come percorso (video e audio non si incorporano). */
async function viewFile(absPath: string, mimeType: string, caption: string): Promise<ToolResult> {
  const MAX = 4 * 1024 * 1024;
  if (mimeType.startsWith("image/") && (await stat(absPath)).size <= MAX) {
    const data = (await readFile(absPath)).toString("base64");
    return { content: [{ type: "image", data, mimeType }, { type: "text", text: `${caption} · ${absPath}` }] };
  }
  return json({ path: absPath, mimeType, note: "File non incorporabile qui: aprilo dal percorso indicato." });
}

export function buildServer(studio: Studio): McpServer {
  const server = new McpServer({ name: "fisvideo-creator", version: "0.3.0" }, { instructions: INSTRUCTIONS });

  // ───────── Elements ─────────
  server.registerTool(
    "list_elements",
    {
      description:
        "Elenca gli elements (personaggi, oggetti, ambienti) di un progetto, o senza projectId quelli della libreria. Ogni progetto ha le sue copie: modificarle non tocca gli altri progetti. Nei prompt si citano con @handle; un @handle che il progetto non ha viene copiato dalla libreria al primo uso.",
      inputSchema: z.object({
        projectId: z.string().optional().describe("Progetto. Se omesso: la libreria."),
        kind: z.enum(["character", "prop", "environment", "voice", "style"]).optional(),
      }),
    },
    ({ kind, projectId }) => run(() => json(studio.listElements(kind, projectId))),
  );
  server.registerTool(
    "get_element",
    {
      description: "Dettaglio di un element del progetto (o della libreria senza projectId), con descrizione, regole e immagini.",
      inputSchema: z.object({ handle: z.string(), projectId: z.string().optional() }),
    },
    ({ handle, projectId }) => run(() => json(studio.getElement(handle, projectId))),
  );
  server.registerTool(
    "copy_element",
    {
      description: "Copia un element (con le immagini) nel progetto: dalla libreria, o da un altro progetto con fromProjectId.",
      inputSchema: z.object({ handle: z.string(), toProjectId: z.string(), fromProjectId: z.string().optional() }),
    },
    ({ handle, toProjectId, fromProjectId }) => run(() => json(studio.copyElement(handle, toProjectId, fromProjectId))),
  );
  server.registerTool(
    "upsert_element",
    {
      description: "Crea o aggiorna un element. Le immagini sono URL pubblici; con cache_element_images vengono scaricate in locale. imageRoles assegna viste semantiche per la selezione automatica delle reference in base allo shot.",
      inputSchema: z.object({
        projectId: z.string().optional().describe("Progetto a cui appartiene l'element. Se omesso l'element va in libreria (modello da copiare nei progetti)."),
        handle: z.string().describe("Minuscolo, con trattini, es. nuvi-grande"),
        name: z.string(),
        kind: z.enum(["character", "prop", "environment", "voice", "style"]),
        description: z.string().describe("Aspetto, regole e divieti (\"Never: ...\"). Viene allegata ai prompt dei keyframe."),
        voiceId: z.string().optional(),
        rules: z
          .array(z.string())
          .optional()
          .describe(
            "Regole fisse dell'element, in inglese e verificabili a vista (es. per un'auto 'Left-hand drive: the steering wheel is on the LEFT seat'). Entrano nei prompt e i giudici le controllano. Se omesse restano quelle salvate.",
          ),
        imageUrls: z.array(z.string()).optional(),
        imageRoles: z.array(ReferenceRoleSchema).optional().describe("Ruoli delle immagini nello stesso ordine di imageUrls, per esempio front, side_right, interior o detail."),
      }),
    },
    (a) =>
      run(() =>
        json(
          studio.upsertElement({
            projectId: a.projectId ?? null,
            handle: a.handle,
            name: a.name,
            kind: a.kind,
            description: a.description,
            voiceId: a.voiceId ?? null,
            rules: a.rules,
            images: a.imageUrls?.map((url, i) => ({ url, role: a.imageRoles?.[i] ?? (i === 0 ? "primary" : "extra") })),
          }),
        ),
      ),
  );
  server.registerTool(
    "list_rules",
    {
      description:
        "Tutte le regole che valgono per un progetto: regole di casa (config/rules.json, per ogni video), regole degli element citati, regole fisse del progetto. Con sceneId restituisce anche i controlli obbligatori che i giudici faranno su quella scena.",
      inputSchema: z.object({
        projectId: z.string(),
        sceneId: z.string().optional(),
        target: z.enum(["keyframe", "clip", "cut"]).optional(),
      }),
    },
    ({ projectId, sceneId, target }) => run(() => json(studio.listRules(projectId, { sceneId, target }))),
  );
  server.registerTool(
    "import_seed_elements",
    {
      description: "Importa gli elements da seed/elements.json (idempotente): in libreria, o direttamente nel progetto indicato.",
      inputSchema: z.object({ projectId: z.string().optional() }),
    },
    ({ projectId }) => run(async () => json(await studio.importElements(undefined, projectId))),
  );
  server.registerTool(
    "cache_element_images",
    { description: "Scarica in locale le immagini di riferimento degli elements, così non dipendono da servizi esterni.", inputSchema: z.object({}) },
    () => run(async () => json(await studio.cacheElementImages())),
  );

  // ───────── Modelli ─────────
  server.registerTool(
    "list_models",
    { description: "Modelli configurati (config/models.json) con prezzo e se il prezzo è verificato.", inputSchema: z.object({ kind: z.enum(["image", "video", "speech", "sfx", "music"]).optional() }) },
    ({ kind }) =>
      run(() =>
        json({
          defaults: studio.models.config.defaults,
          routing: studio.models.config.routing,
          models: studio.models.list(kind).map((m) => ({
            id: m.id,
            label: m.label,
            kind: m.kind,
            endpoint: m.endpoint,
            endFrame: Boolean(m.input.endImage),
            subjects: Boolean(m.input.elements),
            maxPromptChars: m.maxPromptChars ?? null,
            pricing: m.pricing,
          })),
          judges: studio.models.listJudges().map((j) => ({ id: j.id, label: j.label, media: j.media, endpoint: j.endpoint, pricing: j.pricing })),
          qa: studio.models.config.qa,
        }),
      ),
  );

  // ───────── Progetti e scaletta ─────────
  server.registerTool(
    "create_project",
    {
      description: "Crea un progetto video. Imposta un budget in USD per avere un tetto di spesa automatico.",
      inputSchema: z.object({
        name: z.string(),
        brief: z.string().optional().describe("L'idea del video"),
        aspectRatio: z.string().optional().describe("Es. 16:9, 9:16, 1:1"),
        styleNote: z.string().optional().describe("Stile visivo, aggiunto a ogni prompt"),
        budgetUsd: z.number().positive().optional(),
        sceneBudgetUsd: z.number().positive().optional().describe("Tetto di spesa per singola scena (keyframe + clip + controlli). Consigliato: 1,5-2 $ per una bozza a 480p."),
      }),
    },
    (a) => run(() => json(studio.createProject({ ...a, budgetUsd: a.budgetUsd ?? null, sceneBudgetUsd: a.sceneBudgetUsd ?? null }))),
  );
  server.registerTool(
    "update_project",
    {
      description:
        "Modifica il progetto. geography è la geografia della location, valida per tutte le scene (lato di guida, corsie, senso di marcia, pendenza, curve, punti di riferimento, dove si ferma chi): entra in ogni prompt e nei controlli.",
      inputSchema: z.object({
        projectId: z.string(),
        name: z.string().optional(),
        brief: z.string().optional(),
        aspectRatio: z.string().optional(),
        styleNote: z.string().optional(),
        budgetUsd: z.number().positive().nullable().optional().describe("Alzarlo o toglierlo richiede userApproval."),
        sceneBudgetUsd: z.number().positive().nullable().optional().describe("Tetto di spesa per scena. Alzarlo o toglierlo richiede userApproval."),
        geography: z.string().optional().describe("Vale per le scene con useGeography true (default)."),
        invariants: z
          .array(z.string())
          .optional()
          .describe(
            "Regole fisse del luogo, scritte in inglese e verificabili a vista (es. 'The car always stops in the right-hand lane'). Entrano nei prompt dei keyframe delle scene con useGeography e i giudici le controllano una per una. Non entrano nei prompt delle clip: le regole di movimento di una scena vanno nel suo mustNot.",
          ),
        userApproval: z
          .string()
          .optional()
          .describe("Parole testuali dell'utente che autorizzano questa deroga (es. \"sì, sfora pure\"). Mai inventarle o parafrasarle: senza una richiesta esplicita dell'utente non usare la deroga."),
      }),
    },
    ({ projectId, userApproval, ...patch }) => run(() => json(studio.updateProject(projectId, patch, { userApproval }))),
  );
  server.registerTool(
    "get_bible",
    {
      description:
        "Legge la bibbia del progetto (data/progetti/<cartella>/bibbia.md): impostazioni ed elements sempre aggiornati dal database, piu le sezioni libere (concept e tono, personaggi, stile visivo, brand, audio, modelli, regole e divieti, decisioni). Da leggere a inizio sessione prima di lavorare su un progetto.",
      inputSchema: z.object({ projectId: z.string() }),
    },
    ({ projectId }) => run(async () => ({ content: [{ type: "text", text: (await studio.getBible(projectId)).markdown }] })),
  );
  server.registerTool(
    "update_bible",
    {
      description:
        "Scrive nella bibbia del progetto ogni decisione presa (stile, brand, audio, modelli scelti, divieti, motivazioni). Con section aggiorna solo quella sezione (## Titolo), creandola se manca; mode replace sostituisce, append aggiunge in coda. Senza section sostituisce l'intero documento. Il blocco automatico non si modifica: viene rigenerato.",
      inputSchema: z.object({
        projectId: z.string(),
        section: z.string().optional().describe("Titolo della sezione, es. 'Brand', 'Audio e musica', 'Decisioni'."),
        content: z.string().min(1).describe("Markdown della sezione (senza il titolo ##)."),
        mode: z.enum(["replace", "append"]).optional().describe("Default replace."),
      }),
    },
    ({ projectId, ...input }) => run(async () => json(await studio.updateBible(projectId, input))),
  );
  server.registerTool("list_projects", { description: "Elenca i progetti.", inputSchema: z.object({}) }, () => run(() => json(studio.listProjects())));
  server.registerTool(
    "get_project",
    { description: "Stato del progetto: scene, stato di ciascuna, durata totale, spesa e budget residuo.", inputSchema: z.object({ projectId: z.string() }) },
    ({ projectId }) => run(() => json(studio.getProjectSummary(projectId))),
  );
  server.registerTool(
    "save_storyboard",
    {
      description:
        "Salva la scaletta (sostituisce le scene esistenti) e restituisce subito la revisione di regia. Nei prompt cita gli element con @handle: gli handle inesistenti vengono rifiutati. Compila per ogni scena la specifica di inquadratura (shotType, actionStart, actionEnd, continuity, mustNot, transition, screenDirection): diventa il prompt e il metro dei controlli.",
      inputSchema: z.object({
        projectId: z.string(),
        logline: z.string().optional(),
        scenes: z.array(SceneInputSchema).min(1),
      }),
    },
    ({ projectId, logline, scenes }) =>
      run(() => {
        const summary = studio.saveStoryboard(projectId, { logline: logline ?? "", scenes });
        return json({ summary, review: studio.reviewStoryboard(projectId) });
      }),
  );
  server.registerTool(
    "storyboard_grid",
    {
      description:
        "Animatic economico: genera un'unica immagine a griglia con una vignetta per scena, in ordine, con personaggi e location bloccati dalle immagini degli element. Costa come un'immagine: da far approvare all'utente prima dei keyframe. Restituisce subito l'id: controlla con check_generations.",
      inputSchema: z.object({
        projectId: z.string(),
        sceneIds: z.array(z.string()).optional().describe("Default: tutte le scene."),
        model: z.string().optional(),
        maxCostUsd: z.number().positive().optional(),
      }),
    },
    ({ projectId, ...opts }) => run(async () => json((await studio.storyboardGrid(projectId, opts)).map(compactGen))),
  );
  server.registerTool(
    "review_storyboard",
    {
      description:
        "Revisione di regia della scaletta, senza spendere: dati mancanti, azioni che i modelli sbagliano (camminate all'indietro, soggettive, auto senza conducente, prese di oggetti, cadute), cambi di stato non descritti, inversioni della direzione di schermo, più lo stato di continuità iniziale e finale di ogni scena. Da eseguire prima di generare.",
      inputSchema: z.object({ projectId: z.string() }),
    },
    ({ projectId }) => run(() => json(studio.reviewStoryboard(projectId))),
  );
  server.registerTool(
    "update_scene",
    {
      description: "Modifica una scena (testo, durata, regia). Non cancella le generazioni già fatte.",
      inputSchema: z.object({
        sceneId: z.string(),
        title: z.string().optional(),
        durationS: z.number().min(1).max(60).optional(),
        visualPrompt: z.string().optional(),
        motionPrompt: z.string().optional(),
        camera: z.string().optional(),
        voiceover: z.string().optional(),
        sfx: z.string().optional(),
        shotType: SceneInputSchema.shape.shotType.unwrap().optional(),
        actionStart: z.string().optional(),
        actionEnd: z.string().optional(),
        continuity: z.record(z.string(), z.string()).optional().describe("Sostituisce lo stato a fine inquadratura di questa scena."),
        mustNot: z.array(z.string()).optional(),
        transition: SceneInputSchema.shape.transition.unwrap().optional(),
        screenDirection: SceneInputSchema.shape.screenDirection.unwrap().optional(),
        blocking: SceneInputSchema.shape.blocking.unwrap().optional().describe("Sostituisce il blocking della scena (null per toglierlo)."),
        acting: z.string().optional(),
        useGeography: z.boolean().optional().describe("false per una scena in un luogo diverso dalla geografia del progetto: niente geografia né regole fisse nei suoi prompt e controlli."),
      }),
    },
    ({ sceneId, ...patch }) => run(() => json(studio.updateScene(sceneId, patch))),
  );

  // ───────── Generazione ─────────
  server.registerTool(
    "generate_image",
    {
      description:
        "Genera un'immagine libera, fuori dalla scaletta. Due usi: 1) ritocco mirato di un asset: passalo per primo in referenceAssetIds e scrivi solo la modifica (es. 'Keep everything identical, only remove the badge on the hood'); 2) immagini di riferimento per gli elements (scheda personaggio, oggetto da più lati), da collegare poi con add_asset_to_element. Il prompt va al modello così com'è: niente descrizioni degli element né nota di stile (salvo includeStyle). Restituisce subito gli id: controlla con check_generations.",
      inputSchema: z.object({
        projectId: z.string(),
        prompt: z.string().min(5),
        referenceAssetIds: z.array(z.string()).optional().describe("Asset immagine del progetto da usare come riferimento, nell'ordine (il primo è l'immagine da ritoccare)."),
        elementHandles: z.array(z.string()).optional().describe("Element di cui allegare le immagini di riferimento (solo le immagini, non la descrizione)."),
        count: z.number().int().min(1).max(4).optional(),
        aspectRatio: z.string().optional().describe("Default: formato del progetto. Es. 1:1 o 16:9 per le schede di riferimento."),
        includeStyle: z.boolean().optional().describe("Aggiunge la nota di stile del progetto al prompt."),
        sceneId: z.string().optional().describe("Collega il risultato a una scena (es. un keyframe ritoccato da approvare)."),
        name: z.string().optional().describe("Nome dell'asset risultante."),
        model: z.string().optional(),
        maxCostUsd: z.number().positive().optional(),
        allowOverBudget: z.boolean().optional().describe("Solo su richiesta esplicita dell'utente, con userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("Parole testuali dell'utente che autorizzano questa deroga (es. \"sì, sfora pure\"). Mai inventarle o parafrasarle: senza una richiesta esplicita dell'utente non usare la deroga."),
      }),
    },
    ({ projectId, ...input }) => run(async () => json((await studio.generateImage(projectId, input)).map(compactGen))),
  );
  server.registerTool(
    "estimate_cost",
    {
      description: "Stima il costo di una generazione SENZA inviarla e segnala se il prezzo del modello non è verificato. Da chiamare prima di generate.",
      inputSchema: z.object({ sceneId: z.string(), stage: StageSchema, ...GenOptions }),
    },
    ({ sceneId, stage, ...opts }) => run(async () => json(await studio.estimate(sceneId, stage, opts))),
  );
  server.registerTool(
    "generate",
    {
      description:
        "Invia una generazione (keyframe, clip, voiceover o sfx) e restituisce subito gli id: il lavoro prosegue in background. Controlla con check_generations. Rispetta il budget del progetto, il tetto per scena e maxCostUsd. Clip: il default è image-to-video (il keyframe approvato è il primo frame, bloccato); con un modello mai approvato nel progetto si fa una sola prova alla volta finché l'utente non ne approva una.",
      inputSchema: z.object({
        sceneId: z.string(),
        stage: StageSchema,
        ...GenOptions,
        maxCostUsd: z.number().positive().optional().describe("Tetto di spesa per questa chiamata."),
        allowOverBudget: z.boolean().optional().describe("Consente di superare il budget del progetto o il tetto della scena. Solo su richiesta esplicita dell'utente, con userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("Parole testuali dell'utente che autorizzano questa deroga (es. \"sì, sfora pure\"). Mai inventarle o parafrasarle: senza una richiesta esplicita dell'utente non usare la deroga."),
      }),
    },
    ({ sceneId, stage, ...opts }) => run(async () => json((await studio.generate(sceneId, stage, opts)).map(compactGen))),
  );
  server.registerTool(
    "check_generations",
    {
      description: "Interroga il provider per le generazioni in corso, scarica i risultati in locale e aggiorna stato e costo. Può attendere fino a waitSeconds (max 15).",
      inputSchema: z.object({
        ids: z.array(z.string()).optional(),
        projectId: z.string().optional(),
        sceneId: z.string().optional(),
        waitSeconds: z.number().min(0).max(15).optional(),
        verbose: z.boolean().optional().describe("Include prompt e parametri completi (default: vista compatta)."),
      }),
    },
    ({ ids, projectId, sceneId, waitSeconds, verbose }) =>
      run(async () => {
        if (!ids?.length && !projectId && !sceneId) throw new StudioError("invalid_input", "Indica ids, projectId o sceneId.");
        const gens = ids?.length && waitSeconds ? await studio.waitFor(ids, waitSeconds) : await studio.refresh({ ids, projectId, sceneId });
        return json(verbose ? gens : gens.map(compactGen));
      }),
  );
  server.registerTool(
    "approve",
    {
      description:
        "Sceglie l'asset di una scena per una fase (keyframe, clip, voiceover, sfx). Accetta un asset generato o caricato, oppure una generazione riuscita. Il keyframe approvato è il punto di partenza della clip. Keyframe e clip bocciati dal controllo di qualità vengono rifiutati: la deroga (overrideReason) vale solo con le parole dell'utente in userApproval, dopo che ha visto l'immagine o il foglio provini.",
      inputSchema: z.object({
        sceneId: z.string(),
        stage: StageSchema,
        assetId: z.string().describe("Id dell'asset (o di una generazione riuscita)."),
        overrideReason: z.string().optional().describe("Deroga motivata a un controllo bocciato. Richiede userApproval."),
        userApproval: z
          .string()
          .optional()
          .describe("Parole testuali dell'utente che autorizzano questa deroga (es. \"sì, sfora pure\"). Mai inventarle o parafrasarle: senza una richiesta esplicita dell'utente non usare la deroga."),
      }),
    },
    ({ sceneId, stage, assetId, overrideReason, userApproval }) =>
      run(() => {
        const scene = studio.approve(sceneId, stage, assetId, { overrideReason, userApproval });
        const approvedId = stage === "keyframe" ? scene.approvedKeyframeId : stage === "clip" ? scene.approvedClipId : null;
        const qa = approvedId ? studio.qaStatus(approvedId) : null;
        const warning = qa?.verdict === "none" ? "Approvato senza controllo di qualità: analyze è obbligatorio prima di usarlo come punto di partenza di una clip." : undefined;
        return json({ scene, qa, ...(warning ? { warning } : {}) });
      }),
  );

  // ───────── Controlli di qualità ─────────
  server.registerTool(
    "analyze",
    {
      description:
        "Controllo di qualità di un keyframe (immagine) o di una clip (video) con i modelli giudici configurati: l'intento, lo stato di continuità e i divieti arrivano dalla scaletta. Per le clip restituisce anche il foglio provini (2 fotogrammi al secondo) da controllare a vista. Attende fino a waitSeconds; se non basta, usa check_qa.",
      inputSchema: z.object({
        assetId: z.string().describe("Asset o generazione riuscita da controllare."),
        sceneId: z.string().optional().describe("Solo se la scena non si deduce dall'asset."),
        judges: z.array(z.string()).optional().describe("Giudici da usare (default: qa in config/models.json)."),
        waitSeconds: z.number().min(0).max(90).optional().describe("Default 40."),
      }),
    },
    (a) => run(async () => qaResult(await studio.analyze(a))),
  );
  server.registerTool(
    "check_qa",
    {
      description: "Esito di un controllo di qualità (per batchId o ultimo controllo di un asset), aggiornando i giudici ancora in corso.",
      inputSchema: z.object({ batchId: z.string().optional(), assetId: z.string().optional(), waitSeconds: z.number().min(0).max(60).optional() }),
    },
    (a) => run(async () => qaResult(await studio.checkQa(a))),
  );
  server.registerTool(
    "check_cut",
    {
      description:
        "Controlla il taglio tra la scena indicata e la precedente: ultimo frame della clip approvata prima contro il primo frame della clip approvata dopo (posizioni, orientamento, portiere, oggetti, geografia, direzione di schermo). Restituisce i due frame affiancati. Serve ffmpeg.",
      inputSchema: z.object({ sceneId: z.string().describe("Scena che segue il taglio."), judges: z.array(z.string()).optional(), waitSeconds: z.number().min(0).max(90).optional() }),
    },
    (a) => run(async () => qaResult(await studio.checkCut(a))),
  );
  server.registerTool(
    "extract_frame",
    {
      description: "Estrae un fotogramma da una clip (first, last o un istante in secondi) e lo salva come asset immagine: utile per concatenare clip o ritoccare l'ultimo frame. Serve ffmpeg.",
      inputSchema: z.object({ assetId: z.string(), at: z.union([z.enum(["first", "last"]), z.number().min(0)]).optional().describe("Default last.") }),
    },
    ({ assetId, at }) => run(async () => json(await studio.extractFrame(assetId, at ?? "last"))),
  );
  server.registerTool(
    "get_spend",
    { description: "Spesa del progetto, budget e residuo, con il dettaglio delle generazioni.", inputSchema: z.object({ projectId: z.string() }) },
    ({ projectId }) =>
      run(() => {
        const s = studio.getProjectSummary(projectId);
        return json({
          spentUsd: s.spentUsd,
          budgetUsd: s.project.budgetUsd,
          remainingUsd: s.remainingUsd,
          generations: studio.listGenerations({ projectId }).map((g) => ({ id: g.id, assetId: g.assetId, sceneId: g.sceneId, stage: g.stage, model: g.modelId, status: g.status, costUsd: g.costUsd })),
        });
      }),
  );
  server.registerTool(
    "view_generation",
    {
      description: "Mostra il risultato di una generazione completata. Le immagini vengono restituite come immagine; video e audio come percorso del file locale.",
      inputSchema: z.object({ generationId: z.string() }),
    },
    ({ generationId }) =>
      run(async () => {
        const { generation, absPath, mimeType } = studio.getMedia(generationId);
        if (!absPath || !mimeType) {
          return json({ status: generation.status, outputUrl: generation.outputUrl, error: generation.error, note: "Nessun file locale: usa check_generations." });
        }
        return viewFile(absPath, mimeType, `${generation.id} (${generation.modelId}), asset ${generation.assetId ?? "-"}`);
      }),
  );

  // ───────── Asset di progetto ─────────
  const AssetKindSchema = z.enum(["image", "audio", "video"]);
  server.registerTool(
    "list_assets",
    {
      description: "Elenca gli asset di un progetto (immagini, audio, video; caricati o generati) con nome, descrizione e tag. Filtri opzionali.",
      inputSchema: z.object({
        projectId: z.string(),
        kind: AssetKindSchema.optional(),
        source: z.enum(["upload", "generated"]).optional(),
        tag: z.string().optional(),
        query: z.string().optional().describe("Testo cercato in nome, descrizione e tag."),
      }),
    },
    (a) => run(() => json(studio.listAssets(a))),
  );
  server.registerTool(
    "get_asset",
    { description: "Dettaglio di un asset, con la generazione di origine (prompt, modello, costo) se è stato generato.", inputSchema: z.object({ assetId: z.string() }) },
    ({ assetId }) =>
      run(() => {
        const asset = studio.getAsset(assetId);
        const generation = asset.generationId ? studio.getMedia(asset.generationId).generation : null;
        return json({ asset, generation: generation && { id: generation.id, stage: generation.stage, model: generation.modelId, prompt: generation.prompt, costUsd: generation.costUsd, status: generation.status } });
      }),
  );
  server.registerTool(
    "import_asset",
    {
      description:
        "Aggiunge al progetto un'immagine, un audio o un video già esistente, da un file sul computer (percorso assoluto o con ~) oppure da un URL. Il file viene copiato nella cartella dati. Il tipo si ricava dal file.",
      inputSchema: z.object({
        projectId: z.string(),
        source: z.string().describe("Percorso del file o URL http(s)."),
        name: z.string().optional().describe("Se omesso, si usa il nome del file."),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        kind: AssetKindSchema.optional().describe("Solo se il tipo non si deduce dal file."),
      }),
    },
    (a) => run(async () => json(await studio.importAsset(a))),
  );
  server.registerTool(
    "update_asset",
    {
      description: "Cambia nome, descrizione o tag di un asset. I tag indicati sostituiscono quelli esistenti. Se cambia il nome, anche il file su disco viene rinominato.",
      inputSchema: z.object({ assetId: z.string(), name: z.string().optional(), description: z.string().optional(), tags: z.array(z.string()).optional() }),
    },
    ({ assetId, ...patch }) => run(async () => json(await studio.updateAsset(assetId, patch))),
  );
  server.registerTool(
    "delete_asset",
    {
      description:
        "Toglie un asset dal progetto e dalle approvazioni delle scene. Il file caricato viene cancellato dal disco e non si recupera; il file di un asset generato resta (appartiene alla generazione). Chiedi conferma all'utente prima di usarlo.",
      inputSchema: z.object({ assetId: z.string() }),
      annotations: { destructiveHint: true },
    },
    ({ assetId }) => run(async () => json(await studio.deleteAsset(assetId))),
  );
  server.registerTool(
    "remove_element_image",
    {
      description: "Toglie un'immagine di riferimento da un element (es. una vista sbagliata che confonde il modello). L'id dell'immagine si legge con get_element.",
      inputSchema: z.object({ handle: z.string(), imageId: z.string() }),
      annotations: { destructiveHint: true },
    },
    ({ handle, imageId }) => run(() => json(studio.removeElementImage(handle, imageId))),
  );
  server.registerTool(
    "update_element_image_role",
    {
      description: "Assegna a una reference esistente un ruolo di vista per la selezione automatica in base allo shot.",
      inputSchema: z.object({ handle: z.string(), imageId: z.string(), role: ReferenceRoleSchema }),
    },
    ({ handle, imageId, role }) => run(() => json(studio.updateElementImageRole(handle, imageId, role))),
  );
  server.registerTool(
    "add_asset_to_element",
    {
      description: "Aggiunge un'immagine del progetto come riferimento di un element (il file viene copiato). Serve per migliorare la coerenza di un personaggio con una nuova vista.",
      inputSchema: z.object({ handle: z.string(), assetId: z.string(), role: ReferenceRoleSchema.optional() }),
    },
    ({ handle, assetId, role }) => run(async () => json(await studio.addAssetToElement(handle, assetId, role))),
  );
  server.registerTool(
    "export_project",
    {
      description:
        "Copia il progetto in una cartella autonoma: una sottocartella per scena con gli asset approvati, storyboard.md leggibile e project.json con metadati e costi. Con includeAll copia anche gli asset non approvati. Non cancella né sposta nulla.",
      inputSchema: z.object({
        projectId: z.string(),
        destDir: z.string().optional().describe("Cartella in cui creare l'export (percorso assoluto o con ~). Predefinita: data/esportazioni."),
        includeAll: z.boolean().optional(),
      }),
    },
    ({ projectId, ...opts }) => run(async () => json(await studio.exportProject(projectId, opts))),
  );
  server.registerTool(
    "view_asset",
    {
      description: "Mostra un asset. Le immagini (fino a 4 MB) vengono restituite come immagine; video, audio e file grandi come percorso locale.",
      inputSchema: z.object({ assetId: z.string() }),
    },
    ({ assetId }) =>
      run(async () => {
        const { asset, absPath, mimeType } = studio.getAssetMedia(assetId);
        if (!absPath || !mimeType) return json({ asset, note: "Nessun file locale: se è una generazione, usa check_generations." });
        return viewFile(absPath, mimeType, `${asset.name} (${asset.kind}) · ${asset.id}`);
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const studio = createStudio();
  const server = buildServer(studio);
  await server.connect(new StdioServerTransport());
  console.error("[fisvideo-creator] server MCP pronto su stdio");
}

// Avvio solo se eseguito direttamente (non quando importato nei test).
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
