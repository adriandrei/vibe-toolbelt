# Instructions for coding agents

## Committing and CI

- **Never follow the public GitHub CI, under any circumstance.** Don't watch, poll or read workflow runs, checks or deployments on GitHub: not with `gh`, the GitHub API, a browser, a scheduled check or a background task.
- **"Commit and push" ends with the push.** Confirm that the push succeeded, report it and stop. Don't check CI, the deployment or the live site afterwards.
- Do the checking before the commit instead, locally: `npm run lint`, `npm run test:unit`, `npm run build` and `npm audit --omit=dev --audit-level=high` are what CI runs besides the browser tests.
