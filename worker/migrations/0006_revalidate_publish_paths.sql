-- Older checks could accept a copied topic or device key in a publish path.
-- Recheck selected encrypted destinations at receipt until the next full save.
UPDATE targets SET egress_policy = 0
WHERE egress_policy = 1 AND kind IN ('bark', 'ntfy');
