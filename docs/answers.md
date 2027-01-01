# Answer weave

Abeekay can return a short written **answer** for a query, not just a list of
hits. Answers only use retrieved evidence. When sources are missing, thin, or
identity is ambiguous, the response reports that gap rather than inventing
missing information.

- Web UI: the Search tab auto-runs an answer for question-like queries
  (`?` present, starts with who/what/how/…, or ≥ 4 words). Other queries get a
  "weave an answer" button. Disable the auto behaviour with
  `BEACON_ANSWER_AUTO=false`.
- API: `GET /api/answer?q=<query>&fresh=<bool>`. `fresh=true` bypasses the
  5-minute in-process answer cache.
- Off switch: `BEACON_ANSWER_ENABLED=false` removes the route and hides the card.

## Pipeline

1. **Retrieve** (`src/core/answer/retrieval.ts`)
   - Local index: an OR-combined search, top _n_ documents.
   - Live web: configured backends are queried in parallel under
     `BEACON_SEARCH_BUDGET_MS` — keyed ones (`BRAVE_SEARCH_API_KEY` /
     `TAVILY_API_KEY` / `SEARXNG_URL` / `MOJEEK_API_KEY`) plus keyless
     DuckDuckGo / Wikipedia and scholarly / archive sources (OpenAlex,
     Semantic Scholar, Crossref, arXiv, Europe PMC, Wikidata, Internet Archive,
     Open Library, DOAJ, Library of Congress, Project Gutenberg) when
     `BEACON_KEYLESS_WEB_SEARCH` is on. Providers with a SafeSearch parameter
     (DuckDuckGo, Brave, SearXNG, Mojeek) receive a strict request while
     `BEACON_SAFE_SEARCH` is on (the default); set it to `0` to request
     unfiltered results.
     Top URLs are fetched through the SSRF guard (`hostIsPrivate`) and
     `robots.txt`, then reduced to readable text. Unreachable / blocked URLs
     become `warnings`.
   - Sources are de-duplicated by URL and capped at `BEACON_ANSWER_MAX_SOURCES`.
2. **Ground** (`src/core/answer/extract.ts`) — each source is split into
   sentences; the sentences that best cover the query terms (weighted by source
   trust) are selected and kept tied to their source id. Index sources that
   contribute no relevant sentence are dropped.
3. **Weave** (`src/core/answer/providers/llm.ts`) — an optional LLM selects
   complete, cited sentences from the grounded extracts. It cannot add
   paraphrases or outside knowledge. Claims matching the consequential
   assertion checks require stronger evidence; same-name people are never
   linked by name alone.
   Providers are tried in order: Anthropic (`ANTHROPIC_API_KEY`), then any
   OpenAI-compatible endpoint (`OPENAI_API_KEY` + `BEACON_ANSWER_OPENAI_MODEL`).
   If none is configured, or all fail, the deterministic weave from step 2 is
   used and `synthesizer` is `extractive`.
4. **Verify** (`src/core/answer/answer-service.ts`) — every model-selected
   sentence must match the cited extract exactly except for whitespace and
   final punctuation. If verification fails, Abeekay uses the deterministic
   evidence extracts instead.

## Trust tiers

Assigned from the source URL (`src/core/answer/trust.ts`):

| Tier          | What it means                                                                                                                                                                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `official`    | `.gov` / `.gov.uk` / `.mil` / `.int` / `.edu` / `.ac.uk` / `nhs.uk` / EU / UN / WHO / …, or a domain listed in `BEACON_ANSWER_TRUSTED_DOMAINS`                                                                        |
| `established` | curated encyclopedias, wire services, standards bodies, peer-reviewed / open-scholarship publishers (Wikipedia, Wikidata, Reuters, Nature, arXiv, Crossref/DOI, OpenAlex, Europe PMC, Internet Archive, W3C, IETF, …) |
| `community`   | any other page that was fetched successfully or is in the index with a URL                                                                                                                                            |
| `unverified`  | no URL, the page could not be fetched, or an LLM-only statement                                                                                                                                                       |

## Confidence

| Value    | Condition                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------- |
| `high`   | ≥ 2 sources incl. an `official`/`established` one, at least one fetched live, every statement supported |
| `medium` | at least one `official`/`established` source and ≤ half the statements unsupported                      |
| `low`    | only `community`/`unverified` sources, or > half the statements unsupported                             |
| `none`   | no statement could be tied to a source                                                                  |

A `disclaimer` is attached for anything below `high`. With insufficient
evidence, Abeekay returns the relevant sources and any supported partial
extracts, or abstains. Identity-link scores default to conservative model
scores. To calibrate the displayed link confidence, run
`npx tsx src/cli/calibrate-identity.ts TRAIN.json EVALUATION.json OUTPUT.json`
on separate labeled sets of `{ "score": 0.92, "sameEntity": true }` records
(each file is a JSON array of scored source pairs). Use entity-disjoint splits
and check the held-out Brier scores before setting `BEACON_IDENTITY_CALIBRATION_FILE`.
Calibration does not relax the merge rules; one-source candidates are not
assigned a calibrated pair probability. Candidate graphs are generated per
answer from public evidence. Optionally set `BEACON_ENTITY_GRAPH_TRANSACTION_URL`
and `BEACON_ENTITY_GRAPH_ALLOWED_HOSTS` to persist verified professional passages
from explicitly allowlisted public hosts into a trusted Neo4j database. For
concurrent writers, install uniqueness constraints on `BeaconEntity.id` and
`BeaconEvidence.id`. The repository does not store raw queries or treat graph
membership as proof that two namesakes are the same person.

## Investigation mode

The search page can expand a query to look for original records, counterevidence,
or historical/archive material. These are targeted search strategies, not
proof that a result is a primary source or that all competing evidence has been
found. Selected variants and provider status are visible under **Search
details**. The archive option searches configured web providers, including
Internet Archive when keyless search is enabled; it does not yet reconstruct
Wayback snapshots or run recursive follow-up investigations.

## Content policy

Answers are **not refused** for morally grey, illegal-in-some-places, or
ethically debatable topics. The only deny list (see
`src/core/answer/content-policy.ts`) is:

- bestiality / zoophilia
- sexual violence against women
- physical violence against women

Those queries return `denied: true` with a short fixed message and no sources.
Other topics are answered only to the extent the retrieved evidence supports.
