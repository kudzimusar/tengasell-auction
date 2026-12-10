-- TENGASELL-BACKEND-READINESS-01 — three synthetic UAT participants.
-- Applied ONLY to the disposable readiness depot (a copy of
-- mini-services/trailbase-db/traildepot); the canonical depot in the
-- repository is never modified by the readiness programme.
-- Password: Readiness#2026 (disposable staging credential — not a
-- production secret; lives only in the throwaway depot copy and the
-- isolated journey drivers).
INSERT INTO _user (id, email, username, password_hash, verified, admin)
VALUES
  (uuid_v4(), 'readybuyer01@readiness.local',  'readybuyer01',  (hash_password('Readiness#2026')), TRUE, FALSE),
  (uuid_v4(), 'readybuyer02@readiness.local',  'readybuyer02',  (hash_password('Readiness#2026')), TRUE, FALSE),
  (uuid_v4(), 'readyseller01@readiness.local', 'readyseller01', (hash_password('Readiness#2026')), TRUE, FALSE);

-- Profiles so the trade engine's identity resolution (profiles lookup by
-- username → user id) works for all three participants.
INSERT INTO profiles (user, username, display_name, bio, city, verified, joined_at)
VALUES
  ((SELECT id FROM _user WHERE username = 'readybuyer01'),  'readybuyer01',  'Ready Buyer 01',  'Synthetic UAT participant', 'Harare', 1, '2026-12-08T00:00:00Z'),
  ((SELECT id FROM _user WHERE username = 'readybuyer02'),  'readybuyer02',  'Ready Buyer 02',  'Synthetic UAT participant', 'Harare', 1, '2026-12-08T00:00:00Z'),
  ((SELECT id FROM _user WHERE username = 'readyseller01'), 'readyseller01', 'Ready Seller 01', 'Synthetic UAT participant', 'Harare', 1, '2026-12-08T00:00:00Z');
