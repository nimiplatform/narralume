# NarraLume

NarraLume is a local-first, recoverable long-form fiction studio for Nimi Desktop and Hosted Web. Maintain your Story Bible (author intent, outline, entities, confirmed facts, relationships, timeline, character knowledge, and foreshadowing), write and version chapters, annotate selections, run grounded editorial reviews, and deliver manuscripts in TXT, Markdown, DOCX, EPUB, or NarraLume project bundle format.

## First steps

1. Open the Bookshelf and click **New Book** (blank manuscript) or **Import** to bring in an existing `.txt`, `.md`, `.docx`, `.html`, `.epub`, or `.narrative.json` file.
2. Start writing immediately in **Studio**. Manual writing, chapter versions, annotations, Story Bible editing, and manuscript export work right away—even in Guest Draft mode before connecting your Nimi PC.
3. To draft chapters with AI, run editorial review, request selection edits, launch continuous creation, or sync your library to your Nimi PC, click **Sync to Nimi PC** or invoke any AI action to sign in and connect via Nimi Center.

## Models and configuration

All AI routing and credentials are managed by Nimi Center on your Nimi PC—NarraLume never asks for or stores third-party provider API keys.

- **Writing & Revision (`writing`, required for AI):** Primary model for drafting, revision, co-creation, and story settlement.
- **Planning & Outline (`planning`, optional):** Used for outline and scene planning; inherits `writing` when unset.
- **Editorial Review (`review`, optional):** Used for grounded consistency review; inherits `writing` when unset.
- **Semantic Recall (`embedding`, optional):** Enables vector recall across long manuscripts. When unset, NarraLume explicitly uses full-text and entity recall without requiring a reranker.

## Data handling and storage

- **Guest Draft mode (before connecting Nimi):** Work is saved locally inside an isolated browser OPFS working database (`narralume-guest`) and is **not** synced to your Nimi PC. You can export manuscripts or project bundles locally at any time.
- **Connected Nimi PC mode:** Your library uses an account-isolated working OPFS replica hydrated from and durably persisted to your Nimi PC Runtime managed storage (`assets`) using WAL-checkpointed SQLite snapshots and atomic `expectedSha256` manifest commits.
- **Explicit guest-to-account import:** When connecting an account while non-empty guest drafts exist, NarraLume prompts you once to explicitly **Import** or **Discard** those drafts—guest and account libraries are never silently merged.
- **Sign-out, revocation, or account switch:** Private working OPFS state and in-memory caches are closed and purged immediately.

## Known limitations

- **Browser-session execution:** Long-running AI tasks run inside the active browser session. Closing or reloading the tab marks orphaned in-flight runs and streams as interrupted with partial output preserved; NarraLume will never silently re-run an external billed model request on restart.
- **Separate Desktop and Web partitions:** Desktop (`managed-web`) and Hosted Web (`web`) use separate Nimi Runtime registrations. To transfer a copy between them, export and import a NarraLume project bundle (`.narrative.json`).
- **Offline edits:** If your Nimi PC disconnects mid-session, unconfirmed edits remain visible locally and are clearly marked as unsynced until connection and confirmation succeed.

## Help and source

- Source and documentation: https://github.com/abligail/narralume
- Issue tracker and support: [Nimi Issues](https://github.com/nimiplatform/nimi/issues)
