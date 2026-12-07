import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';

// Current API fixtures use the latest schema. Migration-specific checks can
// explicitly select an older baseline without weakening normal test coverage.
export async function initializedDatabase(options) {
  const db = new PGlite();
  await db.exec('CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS');
  await applyTestMigrations(db, options);
  return db;
}

export async function applyTestMigrations(db, { after = 0, through = 61 } = {}) {
  for (const name of ['001-schema.sql', '002-import.sql', '003-security.sql', '004-auth.sql',
    '005-rich-text.sql', '006-reporter-tasks.sql', '007-completion-review.sql', '008-report-attachments.sql', '009-commercial-test-access.sql',
    '010-first-password-change.sql', '011-project-manager-scope.sql', '012-commercial-module-split.sql',
    '013-operator-meetings.sql', '014-completion-extensions.sql', '015-admin-plan-scopes.sql', '016-coordination-origin-review.sql',
    '017-independent-coordination.sql', '018-monthly-plans.sql',
    '019-meeting-categories.sql', '020-project-library.sql', '021-report-scopes.sql',
    '022-coordination-rich-text.sql', '023-completion-rich-text.sql', '024-management-viewers.sql', '025-monthly-module-format.sql', '026-residential-monthly-plans.sql', '027-monthly-plan-withdrawal.sql', '028-planning-ai-memory.sql', '029-scoped-residential-monthly-plans.sql', '030-merged-professional-reporting.sql', '031-admin-individual-monthly-plans.sql', '032-hongfang-design-department.sql', '033-monthly-plan-summaries.sql', '035-admin-monthly-batch-withdrawal.sql', '036-project-reporting-professions.sql', '037-project-scoped-viewers.sql', '038-hongfang-weekly-collaboration.sql', '039-weekly-collaboration-scopes.sql', '040-materials-only-viewers.sql', '041-weekly-collaboration-items.sql', '042-shared-monthly-plans.sql', '043-personnel-directory.sql', '044-weekly-report-withdrawal.sql', '045-weekly-collaboration-supplements.sql', '046-weekly-collaboration-followups.sql', '047-weekly-collaboration-outbound.sql', '048-reported-completion.sql', '049-filling-text-format.sql', '050-weekly-actual-completion-date.sql', '051-live-report-references.sql', '052-weekly-report-amendment.sql', '053-project-archive.sql', '054-project-archive-access.sql', '055-project-archive-duplicates.sql', '056-hongfang-milestone-feedback.sql', '057-project-baseline-availability.sql', '058-project-material-search.sql', '059-monthly-summary-completions.sql', '060-admin-import-diagnostics.sql', '061-admin-coordination-completion-review.sql']) {
    const version = Number(name.slice(0, 3));
    if (version > through) break;
    if (version <= after) continue;
    await db.exec(await readFile(new URL('../../db/' + name, import.meta.url), 'utf8'));
  }
}

// PGlite provides one Postgres connection. Serialize borrowers and SET ROLE for
// every borrowed connection to exercise the same RLS role as production pg.Pool.
export function testPool(db, role = 'app_runtime') {
  let tail = Promise.resolve();
  return {
    async connect() {
      const previous = tail;
      let unlock;
      tail = new Promise((resolve) => { unlock = resolve; });
      await previous;
      try { await db.exec(role ? 'SET ROLE ' + role : 'RESET ROLE'); }
      catch (error) { unlock(); throw error; }
      let released = false;
      return {
        query(q, values) { return db.query(typeof q === 'string' ? q : q.text, typeof q === 'string' ? values : q.values); },
        release() { if (!released) { released = true; unlock(); } }
      };
    },
    async query(q, values) {
      const client = await this.connect();
      try { return await client.query(q, values); } finally { client.release(); }
    },
    async end() { await tail; }
  };
}
