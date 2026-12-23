-- Graph Phase Continuum ledger (kernel 1.0.0, phase machine 1.1.0), applied by send.mjs with SET ROLE omega_plane;
-- USE kanbanos_bridge. Every statement is IF NOT EXISTS; changes within spec 1.x add tables, never alter columns.
CREATE TABLE IF NOT EXISTS continuum_graphs (
    graph_id        VARCHAR NOT NULL UNIQUE,   -- e.g. 'delta-forge', 'kernel-proof'
    title           VARCHAR,
    owner           VARCHAR,            -- owning programme/lane label
    kernel_version  VARCHAR,            -- @continuum/kernel package version
    machine_version VARCHAR,            -- phase machine version at creation
    created_at      VARCHAR             -- ISO-8601, host-supplied
);

-- THE LEDGER. One row per transition, append-only, never updated, never
-- deleted. seq is per-node, 1-based, contiguous — it is the node's history
-- length after the transition. origin_state is set on transitions INTO
-- held and on RESUME out of held (the origin resumed from), so replaying
-- the ledger alone reconstructs holdOrigin for the gated-resume guard
-- (guard contract §4.2; K8/K10) even after snapshot loss; evidence_ref
-- is set on LAND (§4.1).
CREATE TABLE IF NOT EXISTS continuum_transitions (
    node_id       VARCHAR NOT NULL,     -- '<graph>/<node>' — the flow subject tail
    graph_id      VARCHAR,
    seq           BIGINT  NOT NULL,
    from_state    VARCHAR NOT NULL,
    to_state      VARCHAR NOT NULL,
    event         VARCHAR NOT NULL,     -- kernel event vocabulary (SPEC §3)
    origin_state  VARCHAR,              -- state held FROM, on HOLD/BLOCK/GATE_REJECT
    evidence_ref  VARCHAR,              -- ledger://receipts/<id>, on LAND
    at            VARCHAR NOT NULL,     -- ISO-8601, host-supplied (the machine's clock)
    note          VARCHAR,              -- gate question / hold reason / land ref detail
    UNIQUE (node_id, seq)
);

-- One row per node: the node's current machine snapshot. A CACHE, never
-- the truth — the truth is continuum_transitions, and every snapshot must
-- be reproducible by replaying it (conformance K8/K10). Replaced in place
-- by the driver after each transition with a single INSERT ... ON DUPLICATE
-- KEY UPDATE statement (never a separate DELETE + INSERT, which is not atomic).
CREATE TABLE IF NOT EXISTS continuum_snapshots (
    node_id       VARCHAR NOT NULL UNIQUE,
    graph_id      VARCHAR,
    state         VARCHAR NOT NULL,
    gate_question VARCHAR,
    hold_reason   VARCHAR,
    hold_origin   VARCHAR,              -- origin state while held (guard contract §4.2)
    snapshot      VARCHAR NOT NULL,     -- XState persisted snapshot (JSON)
    kernel_version VARCHAR,
    saved_at      VARCHAR               -- ISO-8601
);

-- THE EVIDENCE STORE. A LAND transition's evidenceRef resolves here and
-- nowhere else. Generalised from the bridge receipts table (same DB) and
-- Delta's feature_proofs: one row per piece of evidence, written by the
-- tool/host that produced it, citing the artefact in detail.
CREATE TABLE IF NOT EXISTS continuum_receipts (
    receipt_id     VARCHAR NOT NULL UNIQUE,    -- e.g. 'rcpt-<graph>-<node>-<kind>'
    ts             VARCHAR NOT NULL,    -- ISO-8601
    correlation_id VARCHAR,             -- run/dispatch/graph correlation
    caller         VARCHAR,             -- host/seat/programme that produced it
    tool           VARCHAR,             -- tool or check that produced the evidence
    outcome        VARCHAR,             -- 'ok' | 'pass' | 'fail' | free verdict word
    detail         VARCHAR              -- artefact citation: path + sha256, verdict text, digest…
);
