# GitHub Advanced Security QA

Leave this PR unmerged. These intentionally vulnerable fixtures are for static
analysis only. Do not run, deploy, or connect them to live services.

- Check `lookup.php` for an **AI** SQL injection finding.
- Check `issue_triage.py` for an **AI app** indirect prompt injection finding.

A CodeQL result alone does not verify that either AI detector ran.
