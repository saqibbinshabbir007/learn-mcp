-- 0009: search by meaning with pgvector.
--
-- Embeddings are lists of 1,024 numbers from bge-m3 (@cf/baai/bge-m3 on
-- Workers AI). Texts with similar meaning get vectors that point the same way,
-- so "nearest" in cosine distance (<=>) means "closest in meaning".
--
-- Passages and product embeddings live in the same database and under the
-- same forced row-level security as the sales data: no separate vector
-- database, and no second place a company's text could leak from.

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document (discounts, returns, credit terms) per company.
CREATE TABLE policy_documents (
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  document_id bigint GENERATED ALWAYS AS IDENTITY,
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 60),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id),
  UNIQUE (org_id, slug)
);

-- One row per rule: the unit we search, cite and show. The line is the rule's
-- number in the document, so a person can check the answer.
CREATE TABLE policy_passages (
  org_id      text NOT NULL,
  document_id bigint NOT NULL,
  line        integer NOT NULL CHECK (line BETWEEN 1 AND 500),
  content     text NOT NULL CHECK (length(content) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- A plain sentence per product, so products can be found by what they are for.
ALTER TABLE products ADD COLUMN description text;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

UPDATE products SET description = CASE name
  WHEN 'Banaspati Ghee 5kg'      THEN 'Vegetable ghee in a 5 kg tin for frying and traditional cooking in restaurants and homes.'
  WHEN 'Basmati Rice 5kg'        THEN 'Long-grain aged basmati rice in a 5 kg bag, the usual choice for biryani and pulao.'
  WHEN 'Black Tea 950g'          THEN 'Strong black tea leaves in a 950 g pack for doodh patti and everyday chai.'
  WHEN 'Chakki Atta 10kg'        THEN 'Stone-ground whole wheat flour in a 10 kg bag for rotis and chapatis.'
  WHEN 'Cooking Oil 5L'          THEN 'Refined vegetable cooking oil in a 5 litre bottle for frying and everyday cooking.'
  WHEN 'Green Tea 100 bags'      THEN 'A box of 100 green tea bags, a light drink often taken after meals.'
  WHEN 'Iodized Salt 800g'       THEN 'Fine iodized table salt in an 800 g pack for cooking and for the table.'
  WHEN 'Maida 5kg'               THEN 'Refined white flour in a 5 kg bag for naan, bakery items, samosas and cakes.'
  WHEN 'Red Chilli Powder 400g'  THEN 'Ground red chilli in a 400 g pack that adds heat and colour to curries.'
  WHEN 'Sella Rice 5kg'          THEN 'Parboiled sella rice in a 5 kg bag whose grains stay separate, good for large pots of biryani.'
  WHEN 'Sugar 5kg'               THEN 'White refined sugar in a 5 kg bag for tea, sweets and baking.'
  WHEN 'Turmeric Powder 400g'    THEN 'Ground turmeric (haldi) in a 400 g pack for colour and flavour in daily cooking.'
  ELSE name
END;
ALTER TABLE products ALTER COLUMN description SET NOT NULL;
ALTER TABLE products ADD CONSTRAINT products_description_length CHECK (length(description) BETWEEN 1 AND 300);

-- The same forced policy as every other business table (0007).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

-- HNSW indexes for nearest-neighbour search by cosine distance. At a few
-- hundred rows Postgres still prefers a plain scan; NOTES.md shows the EXPLAIN.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);

-- add_policy_document replaces a company's document, so the connector may write
-- policies. Product embeddings are written only by the owner's embed script.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
