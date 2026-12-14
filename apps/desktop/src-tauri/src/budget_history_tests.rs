//! Tests for budget_history.rs (Budgets Phase B1). Every test builds its
//! own in-memory scratch database - no app or live data is touched. The
//! history tables come from migration 057 itself.

use super::*;
use sqlx::sqlite::SqlitePoolOptions;

const MIGRATION_057: &str = include_str!("../../src/core/database/migrations/057_budget_history.ts");

/// Mid-period "today" for the synthetic budgets below.
const TODAY: &str = "2026-07-15";

fn migration_statements() -> Vec<String> {
    let start = MIGRATION_057.find("sql: `").unwrap() + "sql: `".len();
    let end = start + MIGRATION_057[start..].find('`').unwrap();
    MIGRATION_057[start..end].split(';').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

async fn run_migration(pool: &Pool<Sqlite>, statements: usize) {
    for statement in migration_statements().iter().take(statements) {
        sqlx::query(statement).execute(pool).await.unwrap();
    }
}

/// The app's budgets table (migrations 007 + 055) and its references.
async fn base_pool() -> Pool<Sqlite> {
    let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
    sqlx::query("PRAGMA foreign_keys = ON").execute(&pool).await.unwrap();
    for statement in [
        "CREATE TABLE categories (id TEXT PRIMARY KEY)",
        "CREATE TABLE business_entities (id TEXT PRIMARY KEY)",
        "CREATE TABLE currencies (id TEXT PRIMARY KEY)",
        "INSERT INTO categories (id) VALUES ('cat-food'), ('cat-dining')",
        "INSERT INTO business_entities (id) VALUES ('ent-1')",
        "INSERT INTO currencies (id) VALUES ('INR'), ('USD')",
        r#"CREATE TABLE budgets (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, category_id TEXT, business_entity_id TEXT,
            amount REAL NOT NULL, period_type TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT,
            currency_id TEXT NOT NULL, alert_threshold REAL NOT NULL DEFAULT 80, is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            deleted_at TEXT, include_child_categories INTEGER NOT NULL DEFAULT 0 CHECK (include_child_categories IN (0, 1)),
            FOREIGN KEY (category_id) REFERENCES categories(id),
            FOREIGN KEY (business_entity_id) REFERENCES business_entities(id),
            FOREIGN KEY (currency_id) REFERENCES currencies(id))"#,
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    pool
}

async fn insert_budget(pool: &Pool<Sqlite>, id: &str, period: &str, start: &str, end: Option<&str>, amount: f64) {
    sqlx::query(
        "INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, end_date, currency_id) VALUES (?, ?, 'cat-food', ?, ?, ?, ?, 'INR')",
    )
    .bind(id)
    .bind(format!("Budget {id}"))
    .bind(amount)
    .bind(period)
    .bind(start)
    .bind(end)
    .execute(pool)
    .await
    .unwrap();
}

/// A migrated database with a Monthly (Jan 2026, 10,000), a Quarterly
/// (Jan 2026, 30,000) and a Custom (Jul 2026) budget.
async fn fixture_pool() -> Pool<Sqlite> {
    let pool = base_pool().await;
    insert_budget(&pool, "m", "MONTHLY", "2026-01-01", None, 10000.0).await;
    insert_budget(&pool, "q", "QUARTERLY", "2026-01-01", None, 30000.0).await;
    insert_budget(&pool, "c", "CUSTOM", "2026-07-01", Some("2026-07-31"), 5000.0).await;
    run_migration(&pool, usize::MAX).await;
    pool
}

async fn row_of(pool: &Pool<Sqlite>, id: &str) -> BudgetRow {
    let mut tx = pool.begin().await.unwrap();
    let loaded = load_budget(&mut tx, id).await.unwrap().unwrap();
    tx.rollback().await.unwrap();
    loaded.row
}

async fn expected(pool: &Pool<Sqlite>, id: &str) -> ExpectedState {
    let mut tx = pool.begin().await.unwrap();
    let loaded = load_budget(&mut tx, id).await.unwrap().unwrap();
    let seq = last_seq(&mut tx, id).await.unwrap();
    let live = live_versions(&mut tx, id).await.unwrap();
    tx.rollback().await.unwrap();
    ExpectedState {
        row: loaded.row,
        amount: loaded.amount,
        alert_threshold: loaded.alert_threshold,
        include_child_categories: loaded.include_child_categories,
        last_seq: seq,
        live_version_ids: live.into_iter().map(|v| v.id).collect(),
    }
}

async fn live_ids(pool: &Pool<Sqlite>, id: &str) -> Vec<String> {
    expected(pool, id).await.live_version_ids
}

fn version(id: &str, from: &str, amount: f64) -> NewVersion {
    NewVersion { id: id.into(), effective_from: from.into(), amount, alert_threshold: 80.0, include_child_categories: false }
}

fn change(id: &str, kind: &str) -> ChangeInput {
    ChangeInput { id: id.into(), kind: kind.into(), effective_from: None, undoes_change_id: None, related_budget_id: None, reason: None }
}

async fn request(pool: &Pool<Sqlite>, budget: &str, change: ChangeInput, row_after: BudgetRow) -> BudgetChangeRequest {
    BudgetChangeRequest {
        budget_id: budget.into(),
        create: false,
        expected: Some(expected(pool, budget).await),
        baseline: None,
        change,
        row_after,
        supersede_version_ids: vec![],
        insert_versions: vec![],
        successor: None,
    }
}

/// A July edit of the Monthly budget to `amount`, from the July period.
async fn july_edit(pool: &Pool<Sqlite>, change_id: &str, version_id: &str, amount: f64) -> BudgetChangeRequest {
    let mut req = request(pool, "m", ChangeInput { effective_from: Some("2026-07-01".into()), ..change(change_id, "EDIT") }, row_of(pool, "m").await).await;
    req.insert_versions = vec![version(version_id, "2026-07-01", amount)];
    let mut tx = pool.begin().await.unwrap();
    let existing = live_versions(&mut tx, "m").await.unwrap().into_iter().find(|v| v.effective_from == "2026-07-01");
    tx.rollback().await.unwrap();
    if let Some(existing) = existing {
        req.supersede_version_ids = vec![existing.id];
    }
    req
}

async fn versions_of(pool: &Pool<Sqlite>, id: &str) -> Vec<(String, f64, bool)> {
    sqlx::query("SELECT effective_from, amount, superseded_at IS NOT NULL AS gone FROM budget_versions WHERE budget_id = ? ORDER BY effective_from, superseded_at IS NULL, id")
        .bind(id)
        .fetch_all(pool)
        .await
        .unwrap()
        .iter()
        .map(|r| (r.get::<String, _>("effective_from"), r.get::<f64, _>("amount"), r.get::<i64, _>("gone") != 0))
        .collect()
}

async fn copy_amount(pool: &Pool<Sqlite>, id: &str) -> f64 {
    sqlx::query_scalar("SELECT amount FROM budgets WHERE id = ?").bind(id).fetch_one(pool).await.unwrap()
}

/// Every row of the three tables, for all-or-nothing comparisons.
async fn dump(pool: &Pool<Sqlite>) -> Vec<String> {
    let mut out = Vec::new();
    for table in ["budgets", "budget_changes", "budget_versions"] {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?")
            .bind(table)
            .fetch_one(pool)
            .await
            .unwrap();
        if exists == 0 {
            continue;
        }
        let rows = sqlx::query(&format!("SELECT * FROM {table} ORDER BY id")).fetch_all(pool).await.unwrap();
        for row in rows {
            let mut cells = Vec::new();
            for index in 0..row.len() {
                let cell = row
                    .try_get::<Option<String>, _>(index)
                    .ok()
                    .flatten()
                    .or_else(|| row.try_get::<Option<f64>, _>(index).ok().flatten().map(|v| v.to_string()))
                    .or_else(|| row.try_get::<Option<i64>, _>(index).ok().flatten().map(|v| v.to_string()))
                    .unwrap_or_else(|| "NULL".into());
                cells.push(cell);
            }
            out.push(format!("{table}: {}", cells.join("|")));
        }
    }
    out
}

fn refusal(result: Result<(), sqlx::Error>) -> String {
    let message = result.expect_err("expected a refusal").to_string();
    assert!(message.contains(REFUSED), "not a refusal: {message}");
    message
}

// --- migration 057 ---

#[tokio::test]
async fn migration_backfills_every_valid_budget_once_including_inactive_and_deleted() {
    let pool = base_pool().await;
    insert_budget(&pool, "active", "MONTHLY", "2026-03-19", None, 100.0).await;
    insert_budget(&pool, "inactive", "YEARLY", "2026-04-01", None, 1200.0).await;
    insert_budget(&pool, "deleted", "CUSTOM", "2026-10-01", Some("2026-10-31"), 50.0).await;
    insert_budget(&pool, "bad-date", "MONTHLY", "19/03/2026", None, 100.0).await;
    sqlx::query("UPDATE budgets SET is_active = 0 WHERE id = 'inactive'").execute(&pool).await.unwrap();
    sqlx::query("UPDATE budgets SET deleted_at = '2026-10-05' WHERE id = 'deleted'").execute(&pool).await.unwrap();
    let budgets_before = dump(&pool).await;

    run_migration(&pool, usize::MAX).await;

    let rows: Vec<(String, String, String, String)> = sqlx::query(
        "SELECT c.budget_id, c.kind, v.effective_from, c.after_json FROM budget_changes c JOIN budget_versions v ON v.created_by_change_id = c.id ORDER BY c.budget_id",
    )
    .fetch_all(&pool)
    .await
    .unwrap()
    .iter()
    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
    .collect();
    assert_eq!(rows.len(), 3, "the budget with an invalid start date is skipped");
    assert_eq!((rows[0].0.as_str(), rows[0].1.as_str(), rows[0].2.as_str()), ("active", "MIGRATED", "2026-03-01"));
    assert_eq!((rows[1].0.as_str(), rows[1].2.as_str()), ("deleted", "2026-10-01"));
    assert_eq!((rows[2].0.as_str(), rows[2].2.as_str()), ("inactive", "2026-04-01"));
    let snapshot = BudgetRow::from_json(&rows[2].3).unwrap();
    assert!(!snapshot.is_active);
    assert_eq!(snapshot.period_type, "YEARLY");

    // The budgets table itself is untouched.
    assert_eq!(dump(&pool).await.iter().filter(|l| l.starts_with("budgets:")).cloned().collect::<Vec<_>>(), budgets_before);

    // Re-running changes nothing.
    let after_first = dump(&pool).await;
    run_migration(&pool, usize::MAX).await;
    assert_eq!(dump(&pool).await, after_first);
}

#[tokio::test]
async fn migration_recovers_from_a_failure_part_way() {
    let pool = base_pool().await;
    insert_budget(&pool, "a", "MONTHLY", "2026-01-01", None, 100.0).await;
    insert_budget(&pool, "b", "QUARTERLY", "2026-02-01", None, 300.0).await;
    let total = migration_statements().len();

    // Stop before the version backfill (the last statement).
    run_migration(&pool, total - 1).await;
    let versions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM budget_versions").fetch_one(&pool).await.unwrap();
    assert_eq!(versions, 0);

    // The next start runs every statement again.
    run_migration(&pool, usize::MAX).await;
    let pairs: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM budget_changes c JOIN budget_versions v ON v.created_by_change_id = c.id WHERE c.kind = 'MIGRATED'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(pairs, 2);
    let changes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM budget_changes").fetch_one(&pool).await.unwrap();
    assert_eq!(changes, 2);
}

#[tokio::test]
async fn re_running_the_migration_never_touches_user_history() {
    let pool = fixture_pool().await;
    let req = july_edit(&pool, "e1", "v-jul", 12000.0).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    let before = dump(&pool).await;

    run_migration(&pool, usize::MAX).await;

    assert_eq!(dump(&pool).await, before);
}

// --- create ---

#[tokio::test]
async fn create_writes_the_budget_its_change_and_first_version_together() {
    let pool = fixture_pool().await;
    let row = BudgetRow { name: "Fuel".into(), category_id: Some("cat-dining".into()), business_entity_id: None, currency_id: "INR".into(), period_type: "QUARTERLY".into(), start_date: "2026-02-10".into(), end_date: Some("2026-12-31".into()), is_active: true };
    let req = BudgetChangeRequest { budget_id: "new".into(), create: true, expected: None, baseline: None, change: change("c-new", "CREATE"), row_after: row, supersede_version_ids: vec![], insert_versions: vec![version("v-new", "2026-02-01", 9000.0)], successor: None };

    // Quarters run Feb-Apr ... Nov-Jan, so 31 Dec is not a period end. A new
    // budget keeps its end date exactly as entered.
    apply_on(&pool, &req, TODAY, None).await.unwrap();

    assert_eq!(row_of(&pool, "new").await.end_date.as_deref(), Some("2026-12-31"));
    assert_eq!(copy_amount(&pool, "new").await, 9000.0);
    assert_eq!(versions_of(&pool, "new").await, vec![("2026-02-01".into(), 9000.0, false)]);
    let kind: String = sqlx::query_scalar("SELECT kind FROM budget_changes WHERE budget_id = 'new'").fetch_one(&pool).await.unwrap();
    assert_eq!(kind, "CREATE");
}

// --- edits ---

#[tokio::test]
async fn an_edit_applies_from_the_current_period_and_keeps_earlier_values() {
    let pool = fixture_pool().await;
    let req = july_edit(&pool, "e1", "v-jul", 12000.0).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();

    assert_eq!(versions_of(&pool, "m").await, vec![("2026-01-01".into(), 10000.0, false), ("2026-07-01".into(), 12000.0, false)]);
    assert_eq!(copy_amount(&pool, "m").await, 12000.0);
    let seq: i64 = sqlx::query_scalar("SELECT seq FROM budget_changes WHERE id = 'e1'").fetch_one(&pool).await.unwrap();
    assert_eq!(seq, 2);
}

#[tokio::test]
async fn a_second_edit_in_the_same_period_supersedes_and_keeps_the_first() {
    let pool = fixture_pool().await;
    apply_on(&pool, &july_edit(&pool, "e1", "v-jul", 12000.0).await, TODAY, None).await.unwrap();
    apply_on(&pool, &july_edit(&pool, "e2", "v-jul-2", 11000.0).await, TODAY, None).await.unwrap();

    assert_eq!(
        versions_of(&pool, "m").await,
        vec![("2026-01-01".into(), 10000.0, false), ("2026-07-01".into(), 12000.0, true), ("2026-07-01".into(), 11000.0, false)]
    );
    let by: String = sqlx::query_scalar("SELECT superseded_by_change_id FROM budget_versions WHERE id = 'v-jul'").fetch_one(&pool).await.unwrap();
    assert_eq!(by, "e2");
}

#[tokio::test]
async fn an_edit_from_any_other_period_is_refused() {
    let pool = fixture_pool().await;
    let mut req = july_edit(&pool, "e1", "v", 12000.0).await;
    req.change.effective_from = Some("2026-03-01".into());
    req.insert_versions[0].effective_from = "2026-03-01".into();
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("current period"));

    // A Quarterly version from August would split the July quarter: refused
    // (Phase B2 allows later periods, never a month inside a quarter).
    let mut req = request(&pool, "q", ChangeInput { effective_from: Some("2026-07-01".into()), ..change("e2", "EDIT") }, row_of(&pool, "q").await).await;
    req.insert_versions = vec![version("vq", "2026-08-01", 1.0)];
    assert!(refusal(apply_on(&pool, &req, "2026-08-10", None).await).contains("quarterly periods"));
    assert_eq!(versions_of(&pool, "q").await, vec![("2026-01-01".into(), 30000.0, false)]);
}

// --- Phase B2: changes from a selected (later) period ---

/// An EDIT of `budget` from `from`, inserting `inserts` and superseding `supersede`.
async fn edit_from(pool: &Pool<Sqlite>, budget: &str, id: &str, from: &str, inserts: Vec<NewVersion>, supersede: Vec<&str>) -> BudgetChangeRequest {
    let mut req = request(pool, budget, ChangeInput { effective_from: Some(from.into()), ..change(id, "EDIT") }, row_of(pool, budget).await).await;
    req.insert_versions = inserts;
    req.supersede_version_ids = supersede.into_iter().map(String::from).collect();
    req
}

#[tokio::test]
async fn b2_an_edit_from_a_later_month_keeps_the_current_and_earlier_periods() {
    let pool = fixture_pool().await;
    let req = edit_from(&pool, "m", "e-sep", "2026-09-01", vec![version("v-sep", "2026-09-01", 15000.0)], vec![]).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();

    // January..August (including the current July period) keep 10,000.
    assert_eq!(versions_of(&pool, "m").await, vec![("2026-01-01".into(), 10000.0, false), ("2026-09-01".into(), 15000.0, false)]);
    // The copy columns follow the latest version (the B1 rule).
    assert_eq!(copy_amount(&pool, "m").await, 15000.0);

    // Audit: one EDIT change, next seq, recording where it applies from.
    let row = sqlx::query("SELECT seq, kind, effective_from, before_json IS NOT NULL AS has_before FROM budget_changes WHERE id = 'e-sep'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(row.get::<i64, _>("seq"), 2);
    assert_eq!(row.get::<String, _>("kind"), "EDIT");
    assert_eq!(row.get::<String, _>("effective_from"), "2026-09-01");
    assert!(row.get::<bool, _>("has_before"));
    let created_by: String = sqlx::query_scalar("SELECT created_by_change_id FROM budget_versions WHERE id = 'v-sep'").fetch_one(&pool).await.unwrap();
    assert_eq!(created_by, "e-sep");
}

#[tokio::test]
async fn b2_quarterly_and_yearly_edits_apply_only_from_a_later_period_start() {
    let pool = fixture_pool().await;

    // A month inside the next quarter is not a quarter start.
    let req = edit_from(&pool, "q", "e-nov", "2026-11-01", vec![version("v-nov", "2026-11-01", 36000.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("start of one of this budget's quarterly periods"));

    // The Oct - Dec quarter start is accepted; the Jul - Sep quarter keeps 30,000.
    let req = edit_from(&pool, "q", "e-oct", "2026-10-01", vec![version("v-oct", "2026-10-01", 36000.0)], vec![]).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "q").await, vec![("2026-01-01".into(), 30000.0, false), ("2026-10-01".into(), 36000.0, false)]);

    // Yearly, anchored to April: only an April start is a period start.
    insert_budget(&pool, "y", "YEARLY", "2026-04-01", None, 120000.0).await;
    run_migration(&pool, usize::MAX).await;
    let req = edit_from(&pool, "y", "e-y1", "2027-01-01", vec![version("v-y1", "2027-01-01", 150000.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("yearly periods"));
    let req = edit_from(&pool, "y", "e-y2", "2027-04-01", vec![version("v-y2", "2027-04-01", 150000.0)], vec![]).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "y").await, vec![("2026-04-01".into(), 120000.0, false), ("2027-04-01".into(), 150000.0, false)]);
}

#[tokio::test]
async fn b2_an_edit_supersedes_only_versions_from_its_period_onward() {
    let pool = fixture_pool().await;
    apply_on(&pool, &edit_from(&pool, "m", "e-sep", "2026-09-01", vec![version("v-sep", "2026-09-01", 15000.0)], vec![]).await, TODAY, None)
        .await
        .unwrap();

    // From August: a new August version, and the scheduled September one replaced.
    let req = edit_from(
        &pool,
        "m",
        "e-aug",
        "2026-08-01",
        vec![version("v-aug", "2026-08-01", 12000.0), version("v-sep-2", "2026-09-01", 12000.0)],
        vec!["v-sep"],
    )
    .await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(
        versions_of(&pool, "m").await,
        vec![
            ("2026-01-01".into(), 10000.0, false),
            ("2026-08-01".into(), 12000.0, false),
            ("2026-09-01".into(), 15000.0, true),
            ("2026-09-01".into(), 12000.0, false),
        ]
    );
    let by: String = sqlx::query_scalar("SELECT superseded_by_change_id FROM budget_versions WHERE id = 'v-sep'").fetch_one(&pool).await.unwrap();
    assert_eq!(by, "e-aug");

    // A change from October may not replace the August version...
    let req = edit_from(&pool, "m", "e-x", "2026-10-01", vec![version("v-x", "2026-10-01", 1.0)], vec!["v-aug"]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("before the period it applies from"));
    // ... nor add a version before October.
    let req = edit_from(&pool, "m", "e-y", "2026-10-01", vec![version("v-y", "2026-08-01", 1.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("from the period it applies from onward"));
    // A completed period stays refused.
    let req = edit_from(&pool, "m", "e-z", "2026-06-01", vec![version("v-z", "2026-06-01", 1.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("current period (2026-07-01) or a later one"));
}

/// Live and superseded versions of `m` with their alert thresholds.
async fn thresholds_of_m(pool: &Pool<Sqlite>) -> Vec<(String, f64, bool)> {
    sqlx::query("SELECT effective_from, alert_threshold, superseded_at IS NOT NULL AS gone FROM budget_versions WHERE budget_id = 'm' ORDER BY effective_from, superseded_at IS NULL, id")
        .fetch_all(pool)
        .await
        .unwrap()
        .iter()
        .map(|r| (r.get::<String, _>("effective_from"), r.get::<f64, _>("alert_threshold"), r.get::<i64, _>("gone") != 0))
        .collect()
}

#[tokio::test]
async fn b3_a_threshold_change_from_a_later_month_leaves_a_scheduled_version_live() {
    let pool = fixture_pool().await;
    // Scheduled: from October, 20,000 at 90%.
    let oct = NewVersion { alert_threshold: 90.0, ..version("v-oct", "2026-10-01", 20000.0) };
    apply_on(&pool, &edit_from(&pool, "m", "e-oct", "2026-10-01", vec![oct], vec![]).await, TODAY, None).await.unwrap();

    // 60% from September: only a September version; October is not replaced.
    let sep = NewVersion { alert_threshold: 60.0, ..version("v-sep", "2026-09-01", 10000.0) };
    apply_on(&pool, &edit_from(&pool, "m", "e-sep", "2026-09-01", vec![sep], vec![]).await, TODAY, None).await.unwrap();

    assert_eq!(
        thresholds_of_m(&pool).await,
        vec![("2026-01-01".into(), 80.0, false), ("2026-09-01".into(), 60.0, false), ("2026-10-01".into(), 90.0, false)]
    );
    let (by, superseded): (String, Option<String>) =
        sqlx::query_as("SELECT created_by_change_id, superseded_at FROM budget_versions WHERE id = 'v-oct'").fetch_one(&pool).await.unwrap();
    assert_eq!((by.as_str(), superseded), ("e-oct", None));
    // The copy columns follow the latest version: October's 20,000 at 90%.
    let copy: (f64, f64) = sqlx::query_as("SELECT amount, alert_threshold FROM budgets WHERE id = 'm'").fetch_one(&pool).await.unwrap();
    assert_eq!(copy, (20000.0, 90.0));
    let kinds: Vec<(i64, String, Option<String>)> =
        sqlx::query_as("SELECT seq, kind, effective_from FROM budget_changes WHERE budget_id = 'm' ORDER BY seq").fetch_all(&pool).await.unwrap();
    assert_eq!(&kinds[1..], &[(2, "EDIT".into(), Some("2026-10-01".into())), (3, "EDIT".into(), Some("2026-09-01".into()))]);

    // Undo: the September version is retired; October's 90% is untouched.
    let mut undo = request(&pool, "m", ChangeInput { undoes_change_id: Some("e-sep".into()), ..change("u", "UNDO") }, row_of(&pool, "m").await).await;
    undo.supersede_version_ids = vec!["v-sep".into()];
    apply_on(&pool, &undo, TODAY, None).await.unwrap();
    assert_eq!(
        thresholds_of_m(&pool).await,
        vec![("2026-01-01".into(), 80.0, false), ("2026-09-01".into(), 60.0, true), ("2026-10-01".into(), 90.0, false)]
    );
    let copy: (f64, f64) = sqlx::query_as("SELECT amount, alert_threshold FROM budgets WHERE id = 'm'").fetch_one(&pool).await.unwrap();
    assert_eq!(copy, (20000.0, 90.0));
}

#[tokio::test]
async fn b2_an_edit_after_the_budget_ends_or_without_a_period_is_refused() {
    let pool = fixture_pool().await;
    let mut row = row_of(&pool, "m").await;
    row.end_date = Some("2026-09-30".into());
    apply_on(&pool, &request(&pool, "m", change("end", "END_DATE"), row).await, TODAY, None).await.unwrap();

    let req = edit_from(&pool, "m", "e-oct", "2026-10-01", vec![version("v-oct", "2026-10-01", 1.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("after the budget ends"));

    let mut req = edit_from(&pool, "m", "e-none", "2026-08-01", vec![version("v-none", "2026-08-01", 1.0)], vec![]).await;
    req.change.effective_from = None;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("period it applies from"));

    // A Custom budget is still corrected, never versioned.
    let req = edit_from(&pool, "c", "e-c", "2026-07-01", vec![version("v-c", "2026-07-01", 1.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("corrected, not versioned"));
}

#[tokio::test]
async fn b2_a_budget_that_has_not_started_may_change_from_a_later_period() {
    let pool = fixture_pool().await;
    insert_budget(&pool, "n", "MONTHLY", "2026-09-01", None, 4000.0).await;
    run_migration(&pool, usize::MAX).await;

    let req = edit_from(&pool, "n", "e-n", "2026-11-01", vec![version("v-n", "2026-11-01", 5000.0)], vec![]).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "n").await, vec![("2026-09-01".into(), 4000.0, false), ("2026-11-01".into(), 5000.0, false)]);

    let req = edit_from(&pool, "n", "e-n2", "2026-08-01", vec![version("v-n2", "2026-08-01", 1.0)], vec![]).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("start of one of this budget's monthly periods"));
}

#[tokio::test]
async fn b2_a_later_period_edit_is_all_or_nothing() {
    for step in ["after_change", "after_supersede", "after_row", "after_versions", "before_commit"] {
        let pool = fixture_pool().await;
        apply_on(&pool, &edit_from(&pool, "m", "e-sep", "2026-09-01", vec![version("v-sep", "2026-09-01", 15000.0)], vec![]).await, TODAY, None)
            .await
            .unwrap();
        let req = edit_from(
            &pool,
            "m",
            "e-aug",
            "2026-08-01",
            vec![version("v-aug", "2026-08-01", 12000.0), version("v-sep-2", "2026-09-01", 12000.0)],
            vec!["v-sep"],
        )
        .await;
        let before = dump(&pool).await;

        let error = apply_on(&pool, &req, TODAY, Some(step)).await.expect_err("injected");
        assert!(error.to_string().contains(step));
        assert_eq!(dump(&pool).await, before, "rows left behind after a failure at {step}");

        apply_on(&pool, &req, TODAY, None).await.unwrap();
        assert_eq!(copy_amount(&pool, "m").await, 12000.0);
    }
}

#[tokio::test]
async fn a_stale_plan_is_refused() {
    let pool = fixture_pool().await;
    let first = july_edit(&pool, "e1", "v1", 12000.0).await;
    let second = july_edit(&pool, "e2", "v2", 13000.0).await;
    apply_on(&pool, &first, TODAY, None).await.unwrap();
    assert!(refusal(apply_on(&pool, &second, TODAY, None).await).contains("changed since"));
}

#[tokio::test]
async fn the_start_date_is_fixed_and_identity_needs_an_identity_correction() {
    let pool = fixture_pool().await;
    let mut row = row_of(&pool, "m").await;
    row.start_date = "2026-02-01".into();
    let req = request(&pool, "m", change("x", "RENAME"), row).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("start date is fixed"));

    let mut row = row_of(&pool, "m").await;
    row.category_id = Some("cat-dining".into());
    let req = request(&pool, "m", change("y", "END_DATE"), row.clone()).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("identity correction"));

    let req = request(&pool, "m", change("z", "IDENTITY_CORRECTION"), row).await;
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(row_of(&pool, "m").await.category_id.as_deref(), Some("cat-dining"));
}

#[tokio::test]
async fn a_period_type_correction_must_fit_every_version() {
    let pool = fixture_pool().await;
    // A Monthly version from July does not start a quarter anchored to... it does (Jan, Apr, Jul, Oct).
    apply_on(&pool, &july_edit(&pool, "e1", "v-jul", 12000.0).await, TODAY, None).await.unwrap();
    let mut row = row_of(&pool, "m").await;
    row.period_type = "QUARTERLY".into();
    apply_on(&pool, &request(&pool, "m", change("i1", "IDENTITY_CORRECTION"), row).await, TODAY, None).await.unwrap();

    // ... but a version from June would not.
    let pool = pool_with_june_version().await;
    let mut row = row_of(&pool, "m").await;
    row.period_type = "QUARTERLY".into();
    assert!(refusal(apply_on(&pool, &request(&pool, "m", change("i2", "IDENTITY_CORRECTION"), row).await, TODAY, None).await).contains("period"));
}

async fn pool_with_june_version() -> Pool<Sqlite> {
    let pool = fixture_pool().await;
    let mut req = request(&pool, "m", ChangeInput { effective_from: Some("2026-06-01".into()), ..change("e-jun", "EDIT") }, row_of(&pool, "m").await).await;
    req.insert_versions = vec![version("v-jun", "2026-06-01", 11000.0)];
    apply_on(&pool, &req, "2026-06-10", None).await.unwrap();
    pool
}

#[tokio::test]
async fn period_corrections_are_for_custom_or_not_started_budgets_only() {
    let pool = fixture_pool().await;
    let live = live_ids(&pool, "c").await;
    let mut req = request(&pool, "c", change("pc", "PERIOD_CORRECTION"), row_of(&pool, "c").await).await;
    req.supersede_version_ids = live;
    req.insert_versions = vec![version("vc", "2026-07-01", 6000.0)];
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "c").await, vec![("2026-07-01".into(), 5000.0, true), ("2026-07-01".into(), 6000.0, false)]);

    let live = live_ids(&pool, "m").await;
    let mut req = request(&pool, "m", change("pm", "PERIOD_CORRECTION"), row_of(&pool, "m").await).await;
    req.supersede_version_ids = live;
    req.insert_versions = vec![version("vm", "2026-01-01", 1.0)];
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("corrected in place"));
}

// --- end date ---

#[tokio::test]
async fn normal_shortening_never_removes_the_current_or_a_completed_period() {
    let pool = fixture_pool().await;
    let mut row = row_of(&pool, "m").await;
    row.end_date = Some("2026-06-30".into());
    let req = request(&pool, "m", change("end1", "END_DATE"), row).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("Correct All History"));

    // Ending with the current period is fine.
    let mut row = row_of(&pool, "m").await;
    row.end_date = Some("2026-07-31".into());
    apply_on(&pool, &request(&pool, "m", change("end2", "END_DATE"), row).await, TODAY, None).await.unwrap();

    // A Quarterly end must be a quarter end.
    let mut row = row_of(&pool, "q").await;
    row.end_date = Some("2026-08-31".into());
    assert!(refusal(apply_on(&pool, &request(&pool, "q", change("end3", "END_DATE"), row).await, TODAY, None).await).contains("last day"));
}

#[tokio::test]
async fn correct_all_history_may_shorten_into_completed_periods_and_retires_later_versions() {
    let pool = fixture_pool().await;
    apply_on(&pool, &july_edit(&pool, "e1", "v-jul", 12000.0).await, TODAY, None).await.unwrap();
    let mut row = row_of(&pool, "m").await;
    row.end_date = Some("2026-05-31".into());
    let jul = live_ids(&pool, "m").await.into_iter().find(|id| id == "v-jul").unwrap();

    // Leaving the July version live after the new end is refused...
    let req = request(&pool, "m", change("ca1", "CORRECT_ALL"), row.clone()).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("after the budget ends"));

    // ... retiring it is allowed.
    let mut req = request(&pool, "m", change("ca2", "CORRECT_ALL"), row).await;
    req.supersede_version_ids = vec![jul];
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "m").await, vec![("2026-01-01".into(), 10000.0, false), ("2026-07-01".into(), 12000.0, true)]);
    assert_eq!(copy_amount(&pool, "m").await, 10000.0);
}

// --- successor ---

#[tokio::test]
async fn ending_for_a_successor_links_both_and_blocks_undo_while_the_successor_lives() {
    let pool = fixture_pool().await;
    let mut old = row_of(&pool, "m").await;
    old.end_date = Some("2026-07-31".into());
    let successor_row = BudgetRow { name: "Dining".into(), category_id: Some("cat-dining".into()), business_entity_id: None, currency_id: "INR".into(), period_type: "MONTHLY".into(), start_date: "2026-08-01".into(), end_date: None, is_active: true };
    let mut req = request(&pool, "m", ChangeInput { related_budget_id: Some("succ".into()), ..change("end", "ENDED_FOR_SUCCESSOR") }, old).await;
    req.successor = Some(Successor { budget_id: "succ".into(), row: successor_row, change_id: "succ-c".into(), version: version("succ-v", "2026-08-01", 8000.0) });
    apply_on(&pool, &req, TODAY, None).await.unwrap();

    assert_eq!(row_of(&pool, "m").await.end_date.as_deref(), Some("2026-07-31"));
    let link: String = sqlx::query_scalar("SELECT related_budget_id FROM budget_changes WHERE id = 'succ-c'").fetch_one(&pool).await.unwrap();
    assert_eq!(link, "m");
    assert_eq!(copy_amount(&pool, "succ").await, 8000.0);

    let mut back = row_of(&pool, "m").await;
    back.end_date = None;
    let undo = request(&pool, "m", ChangeInput { undoes_change_id: Some("end".into()), ..change("u", "UNDO") }, back).await;
    assert!(refusal(apply_on(&pool, &undo, TODAY, None).await).contains("successor"));

    sqlx::query("UPDATE budgets SET deleted_at = '2026-07-16' WHERE id = 'succ'").execute(&pool).await.unwrap();
    apply_on(&pool, &undo, TODAY, None).await.unwrap();
    assert_eq!(row_of(&pool, "m").await.end_date, None);
}

#[tokio::test]
async fn a_successor_must_start_on_a_period_boundary_from_the_current_period() {
    let pool = fixture_pool().await;
    let mut old = row_of(&pool, "q").await;
    old.end_date = Some("2026-07-31".into());
    let successor_row = BudgetRow { name: "Q".into(), category_id: Some("cat-food".into()), business_entity_id: None, currency_id: "INR".into(), period_type: "MONTHLY".into(), start_date: "2026-08-01".into(), end_date: None, is_active: true };
    let mut req = request(&pool, "q", ChangeInput { related_budget_id: Some("s".into()), ..change("e", "ENDED_FOR_SUCCESSOR") }, old).await;
    req.successor = Some(Successor { budget_id: "s".into(), row: successor_row, change_id: "sc".into(), version: version("sv", "2026-08-01", 1.0) });
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("period"));
}

// --- undo ---

#[tokio::test]
async fn a_change_is_undone_once_by_a_compensating_change() {
    let pool = fixture_pool().await;
    apply_on(&pool, &july_edit(&pool, "e1", "v-jul", 12000.0).await, TODAY, None).await.unwrap();
    let mut undo = request(&pool, "m", ChangeInput { undoes_change_id: Some("e1".into()), ..change("u1", "UNDO") }, row_of(&pool, "m").await).await;
    undo.supersede_version_ids = vec!["v-jul".into()];
    apply_on(&pool, &undo, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "m").await, vec![("2026-01-01".into(), 10000.0, false), ("2026-07-01".into(), 12000.0, true)]);
    assert_eq!(copy_amount(&pool, "m").await, 10000.0);

    let again = request(&pool, "m", ChangeInput { undoes_change_id: Some("e1".into()), ..change("u2", "UNDO") }, row_of(&pool, "m").await).await;
    assert!(refusal(apply_on(&pool, &again, TODAY, None).await).contains("already been undone"));

    let creation = request(&pool, "m", ChangeInput { undoes_change_id: Some("b1-mig-c-m".into()), ..change("u3", "UNDO") }, row_of(&pool, "m").await).await;
    assert!(refusal(apply_on(&pool, &creation, TODAY, None).await).contains("cannot be undone"));
}

// --- drift ---

#[tokio::test]
async fn drift_blocks_normal_changes_until_resolved_explicitly() {
    let pool = fixture_pool().await;
    // Older app code writes the row directly.
    sqlx::query("UPDATE budgets SET amount = 15000, name = 'Renamed outside' WHERE id = 'm'").execute(&pool).await.unwrap();

    let req = july_edit(&pool, "e1", "v", 12000.0).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("outside its version history"));

    // A drift kind with no drift is refused too.
    let clean = request(&pool, "q", change("d0", "DRIFT_DISCARDED"), row_of(&pool, "q").await).await;
    assert!(refusal(apply_on(&pool, &clean, TODAY, None).await).contains("no change outside"));

    // Discard restores the recorded row and the copy columns.
    let mut recorded = row_of(&pool, "m").await;
    recorded.name = "Budget m".into();
    apply_on(&pool, &request(&pool, "m", change("d1", "DRIFT_DISCARDED"), recorded).await, TODAY, None).await.unwrap();
    assert_eq!(copy_amount(&pool, "m").await, 10000.0);
    assert_eq!(row_of(&pool, "m").await.name, "Budget m");
}

#[tokio::test]
async fn applying_drift_from_the_current_period_keeps_earlier_versions() {
    let pool = fixture_pool().await;
    sqlx::query("UPDATE budgets SET amount = 15000 WHERE id = 'm'").execute(&pool).await.unwrap();
    let mut req = request(&pool, "m", change("d1", "DRIFT_APPLIED"), row_of(&pool, "m").await).await;
    req.insert_versions = vec![version("vd", "2026-07-01", 15000.0)];
    apply_on(&pool, &req, TODAY, None).await.unwrap();
    assert_eq!(versions_of(&pool, "m").await, vec![("2026-01-01".into(), 10000.0, false), ("2026-07-01".into(), 15000.0, false)]);

    // Applying with versions that do not match the outside value leaves drift - refused.
    let pool = fixture_pool().await;
    sqlx::query("UPDATE budgets SET amount = 15000 WHERE id = 'm'").execute(&pool).await.unwrap();
    let mut req = request(&pool, "m", change("d2", "DRIFT_APPLIED"), row_of(&pool, "m").await).await;
    req.insert_versions = vec![version("vd", "2026-07-01", 14000.0)];
    let before = dump(&pool).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("out of step"));
    assert_eq!(dump(&pool).await, before);
}

// --- baseline, missing tables, atomicity ---

#[tokio::test]
async fn a_budget_without_history_gets_its_baseline_in_the_same_transaction() {
    let pool = fixture_pool().await;
    // Created by older code after the migration.
    insert_budget(&pool, "old", "MONTHLY", "2026-02-01", None, 700.0).await;
    let mut req = request(&pool, "old", ChangeInput { effective_from: Some("2026-07-01".into()), ..change("e", "EDIT") }, row_of(&pool, "old").await).await;
    req.baseline = Some(Baseline { change_id: "base-c".into(), version_id: "base-v".into() });
    req.expected.as_mut().unwrap().live_version_ids = vec!["base-v".into()];
    req.insert_versions = vec![version("v", "2026-07-01", 900.0)];
    apply_on(&pool, &req, TODAY, None).await.unwrap();

    assert_eq!(versions_of(&pool, "old").await, vec![("2026-02-01".into(), 700.0, false), ("2026-07-01".into(), 900.0, false)]);
    let kinds: Vec<String> = sqlx::query_scalar("SELECT kind FROM budget_changes WHERE budget_id = 'old' ORDER BY seq").fetch_all(&pool).await.unwrap();
    assert_eq!(kinds, vec!["MIGRATED", "EDIT"]);
}

#[tokio::test]
async fn without_migration_057_every_change_is_refused_and_nothing_is_written() {
    let pool = base_pool().await;
    insert_budget(&pool, "m", "MONTHLY", "2026-01-01", None, 10000.0).await;
    let row = BudgetRow { name: "x".into(), category_id: None, business_entity_id: None, currency_id: "INR".into(), period_type: "MONTHLY".into(), start_date: "2026-01-01".into(), end_date: None, is_active: true };
    let req = BudgetChangeRequest { budget_id: "n".into(), create: true, expected: None, baseline: None, change: change("c", "CREATE"), row_after: row, supersede_version_ids: vec![], insert_versions: vec![version("v", "2026-01-01", 1.0)], successor: None };
    let before = dump_budgets_only(&pool).await;
    assert!(refusal(apply_on(&pool, &req, TODAY, None).await).contains("migration 057"));
    assert_eq!(dump_budgets_only(&pool).await, before);
}

async fn dump_budgets_only(pool: &Pool<Sqlite>) -> Vec<(String, f64)> {
    sqlx::query("SELECT id, amount FROM budgets ORDER BY id").fetch_all(pool).await.unwrap().iter().map(|r| (r.get(0), r.get(1))).collect()
}

#[tokio::test]
async fn an_injected_failure_at_any_step_leaves_nothing_behind() {
    // Edit with a baseline: every step of the main path.
    for step in ["after_baseline", "after_change", "after_supersede", "after_row", "after_versions", "before_commit"] {
        let pool = fixture_pool().await;
        insert_budget(&pool, "old", "MONTHLY", "2026-02-01", None, 700.0).await;
        let mut req = request(&pool, "old", ChangeInput { effective_from: Some("2026-07-01".into()), ..change("e", "EDIT") }, row_of(&pool, "old").await).await;
        req.baseline = Some(Baseline { change_id: "base-c".into(), version_id: "base-v".into() });
        req.expected.as_mut().unwrap().live_version_ids = vec!["base-v".into()];
        req.insert_versions = vec![version("v", "2026-07-01", 900.0)];
        let before = dump(&pool).await;

        let error = apply_on(&pool, &req, TODAY, Some(step)).await.expect_err("injected");
        assert!(error.to_string().contains(step));
        assert_eq!(dump(&pool).await, before, "rows left behind after a failure at {step}");

        // The same request then succeeds in full.
        apply_on(&pool, &req, TODAY, None).await.unwrap();
    }

    // A successor: a failure after the successor is written undoes both budgets.
    let pool = fixture_pool().await;
    let mut old = row_of(&pool, "m").await;
    old.end_date = Some("2026-07-31".into());
    let successor_row = BudgetRow { name: "Dining".into(), category_id: Some("cat-dining".into()), business_entity_id: None, currency_id: "INR".into(), period_type: "MONTHLY".into(), start_date: "2026-08-01".into(), end_date: None, is_active: true };
    let mut req = request(&pool, "m", ChangeInput { related_budget_id: Some("succ".into()), ..change("end", "ENDED_FOR_SUCCESSOR") }, old).await;
    req.successor = Some(Successor { budget_id: "succ".into(), row: successor_row, change_id: "succ-c".into(), version: version("succ-v", "2026-08-01", 8000.0) });
    let before = dump(&pool).await;
    apply_on(&pool, &req, TODAY, Some("after_successor")).await.expect_err("injected");
    assert_eq!(dump(&pool).await, before);

    // A create.
    let pool = fixture_pool().await;
    let row = BudgetRow { name: "x".into(), category_id: None, business_entity_id: None, currency_id: "INR".into(), period_type: "MONTHLY".into(), start_date: "2026-01-01".into(), end_date: None, is_active: true };
    let req = BudgetChangeRequest { budget_id: "n".into(), create: true, expected: None, baseline: None, change: change("c", "CREATE"), row_after: row, supersede_version_ids: vec![], insert_versions: vec![version("v", "2026-01-01", 1.0)], successor: None };
    for step in ["after_row", "after_change", "after_versions", "before_commit"] {
        let before = dump(&pool).await;
        apply_on(&pool, &req, TODAY, Some(step)).await.expect_err("injected");
        assert_eq!(dump(&pool).await, before, "rows left behind after a create failure at {step}");
    }
}

#[test]
fn period_helpers_match_the_app() {
    let row = BudgetRow { name: "y".into(), category_id: None, business_entity_id: None, currency_id: "INR".into(), period_type: "YEARLY".into(), start_date: "2026-04-15".into(), end_date: None, is_active: true };
    assert_eq!(normalize_end(&row, "2026-11-30"), "2027-03-31");
    assert_eq!(life_status(&row, "2026-11-17"), LifeStatus::InProgress { start: "2026-04-01".into(), end: Some("2027-03-31".into()) });
    assert_eq!(life_status(&row, "2026-03-31"), LifeStatus::NotStarted);
    assert!(is_period_boundary(&row, "2027-04-01"));
    assert!(!is_period_boundary(&row, "2026-10-01"));
}
