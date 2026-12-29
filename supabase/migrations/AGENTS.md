# Migrations

## Pick a version no other PR uses

If you add a migration, pick a version later than the newest one on `staging` and not used by any open PR. This lists every version that two different migration files share across `staging` and all open PRs:

```bash
{
  gh api "repos/pawtograder/platform/contents/supabase/migrations?ref=staging" \
    --jq '.[].name | "staging " + .'
  gh pr list -R pawtograder/platform --state open --limit 200 --json number,files \
    --jq '.[] | .number as $n | .files[].path
          | select(startswith("supabase/migrations/"))
          | "#\($n) " + ltrimstr("supabase/migrations/")'
} | sed -E 's/\.down\.sql\.txt$/.sql/' \
  | awk '{ v = substr($2, 1, 14)
           if (!file[v, $2]++) names[v]++
           if (!src[v, $1]++) who[v] = who[v] " " $1 }
         END { for (v in names) if (names[v] > 1) print v ":" who[v] }' | sort
```

If your PR's number appears in the output, rename your migration. Another PR can take your version after you pick it, so run the check again when you mark the PR ready and before it merges. The check counts file names, not PRs, because PRs in a stack carry the same migration file and aren't a collision. `gh pr list` returns at most 100 files per PR, so for a PR larger than that, check its migrations by hand.
