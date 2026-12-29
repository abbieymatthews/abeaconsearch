# Enhanced local index (experimental)

The public universal web search remains web-only. The local document API and MCP
gain optional semantic and hybrid retrieval. Existing keyword queries and
deployments require no new dependencies. There is no mandatory AI API.

Install the optional runtime packages after npm ci, using Node 22:

    node scripts/install-search-extras.mjs
    npm run build

Set BEACON_SEMANTIC_ENABLED=true to enable automatic hybrid retrieval on
GET /api/search, or pass retrieval=keyword|semantic|hybrid explicitly.
The model runs on the server and downloads weights on first use. Set
BEACON_MODEL_CACHE to a persistent directory and BEACON_MODEL_OFFLINE=true
once the weights are cached. Explicit semantic requests report unavailable
when the model fails; automatic mode falls back to keyword search. Quoted
phrases, strict AND and non-relevance sorting retain existing keyword behavior.

Initial safeguards: 1000 documents, at most 32 embedded passages per document,
500 candidates per ranking. Candidate totals are bounded, not corpus-wide.
Embeddings are cached in the in-memory vector index. The SQLite backend
also persists individual embedding vectors in a binary cache. Orama's vector
index is rebuilt from cached vectors on restart.
The first query may take substantial time. Do not enable on public production
without resource and latency testing. Search remains separate from web search.

## Private file ingestion

Use a private, loopback-bound instance, not a shared public search engine.
Set BEACON_PRIVATE_INDEX=true, BEACON_FILE_INGESTION=true, BEACON_ADMIN_TOKEN
and BEACON_HOST=127.0.0.1. The private flag requires the token on every route except health checks.
Use the API/MCP or a trusted proxy that adds authentication; the existing
browser UI does not yet send admin credentials.

MCP uses BEACON_API_URL for the local instance and BEACON_FILE_ROOT for an
explicitly authorised input directory. beacon_index_file(path) resolves
symlinks and rejects paths outside that directory; beacon_semantic_search
and beacon_hybrid_search use the local index API. Admin authentication is
passed by the client. Only import trusted files: office and PDF parsers can
consume substantial CPU or memory, and malicious archives require process
isolation and expansion limits before accepting untrusted public uploads.

The upload endpoint POST /api/documents/file accepts filename and canonical
base64 content (5 MiB maximum). Supports text, Markdown, CSV, JSON, HTML,
PDF with text, DOCX, XLSX and PPTX. Scans without a text layer need external OCR.
Chunks have deterministic content-derived IDs, original filename and part
number. Re-importing identical content updates existing chunks; changed
files create a new content version. Existing documents are not removed.

## Incremental SQLite storage

Set BEACON_SQLITE_PATH (or SQLITE_PATH) to an absolute database path on
a persistent local disk using Node 22.13+. On first startup, the existing
JSON snapshot is imported in a transaction and preserved unchanged. An
initialization marker prevents a cleared database from re-importing stale
JSON. Upserts and deletes update the document and FTS5 rows in a single
transaction. WAL and FULL synchronous mode are enabled. Use one writer
process per database. The in-memory MiniSearch index preserves existing
keyword behavior. Use GET /api/search?retrieval=fts&q=term for explicit
SQLite FTS5 BM25-ranked retrieval (up to 500 candidates, rank-based output
scores). Strict and quoted queries retain compatible keyword behavior.
Embedding vectors are stored as 384 little-endian float32 values in BLOBs.
Mutation invalidates the affected document cache. The in-memory Orama index
is rebuilt on restart using the persisted embeddings.

Cloudflare's container /tmp is ephemeral, including SQLite files there.
Do not configure this path on production as a substitute for Durable Object
storage. Production needs an authenticated persistence bridge and recovery
tests before switching storage.

## Remaining release gates

Install and lock optional packages, test live model inference and each binary
parser, verify cold start/memory, harden archives, and add the public-facing
private document UI before a production release. Durable production storage and a disk-backed approximate-nearest-neighbor
vector index are not included.
