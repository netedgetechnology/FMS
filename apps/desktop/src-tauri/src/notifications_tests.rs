//! Tests for notifications.rs (Recurring Expenses Phase 5). Every test
//! builds its own in-memory scratch database from migration 060 itself -
//! no app or live data is touched.

use super::*;
use serde_json::json;
use sqlx::sqlite::SqlitePoolOptions;

const MIGRATION_060: &str = include_str!("../../src/core/database/migrations/060_notifications.ts");
const NOW: &str = "2027-01-05T04:30:00.000Z";
const LATER: &str = "2027-01-06T04:30:00.000Z";

fn migration_statements() -> Vec<String> {
    let start = MIGRATION_060.find("sql: `").unwrap() + "sql: `".len();
    let end = start + MIGRATION_060[start..].find('`').unwrap();
    MIGRATION_060[start..end].split(';').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

async fn pool_with(migrate: bool) -> Pool<Sqlite> {
    let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
    sqlx::query("PRAGMA foreign_keys = ON").execute(&pool).await.unwrap();
    if migrate {
        for statement in migration_statements() {
            sqlx::query(&statement).execute(&pool).await.unwrap();
        }
    }
    pool
}

async fn pool() -> Pool<Sqlite> {
    pool_with(true).await
}

async fn count(pool: &Pool<Sqlite>, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

async fn text(pool: &Pool<Sqlite>, sql: &str) -> Option<String> {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

fn request(changes: serde_json::Value) -> NotificationRequest {
    serde_json::from_value(json!({ "changes": changes })).unwrap()
}

fn create(id: &str, key: &str) -> serde_json::Value {
    json!({
        "op": "CREATE", "id": id, "source": "RECURRING_EXPENSE", "kind": "UPCOMING", "dedupKey": key,
        "severity": "INFO", "title": "Car Insurance", "message": "Due 2027-01-15", "entityType": "RECURRING_EXPENSE_OCCURRENCE",
        "entityId": "occ-1", "groupId": "re-1", "linkPath": "/recurring-expenses?expense=re-1", "conditionDate": "2027-01-15",
        "payload": "{\"remaining\":18000}"
    })
}

fn content(op: &str, key: &str, message: &str) -> serde_json::Value {
    json!({
        "op": op, "dedupKey": key, "kind": "UPCOMING", "severity": "INFO", "title": "Car Insurance", "message": message,
        "linkPath": "/recurring-expenses?expense=re-1", "conditionDate": "2027-01-15", "payload": "{\"remaining\":18000}"
    })
}

fn resolve(key: &str, reason: &str) -> serde_json::Value {
    json!({ "op": "RESOLVE", "dedupKey": key, "reason": reason })
}

async fn run(pool: &Pool<Sqlite>, changes: serde_json::Value, now: &str) -> NotificationOutcome {
    apply_on(pool, &request(changes), now, None).await.unwrap()
}

async fn events(pool: &Pool<Sqlite>) -> String {
    text(pool, "SELECT ifnull(group_concat(event || ':' || ifnull(reason, ''), ','), '') FROM (SELECT * FROM notification_events ORDER BY id)")
        .await
        .unwrap()
}

#[tokio::test]
async fn parses_every_change_kind() {
    let parsed = request(json!([
        create("n1", "k1"),
        content("REACTIVATE", "k1", "m"),
        content("UPDATE_CONTENT", "k1", "m"),
        resolve("k1", "PAID"),
        { "op": "MARK_READ", "id": "n1" },
        { "op": "MARK_ALL_READ" }
    ]));
    assert_eq!(parsed.changes.len(), 6);
    assert!(matches!(parsed.changes[5], NotificationChange::MarkAllRead));
}

#[tokio::test]
async fn refuses_when_migration_060_is_missing() {
    let pool = pool_with(false).await;
    let error = apply_on(&pool, &request(json!([create("n1", "k1")])), NOW, None).await.unwrap_err().to_string();
    assert!(error.contains("Notifications are not set up"), "{error}");
}

#[tokio::test]
async fn creates_once_per_dedup_key_however_often_it_is_sent() {
    let pool = pool().await;

    let first = run(&pool, json!([create("n1", "k1")]), NOW).await;
    assert_eq!(first.created, vec!["n1".to_string()]);

    // Same plan again (repeated check), and a racing plan with a new id.
    let again = run(&pool, json!([create("n1", "k1"), create("n2", "k1")]), LATER).await;
    assert!(again.created.is_empty());

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications").await, 1);
    assert_eq!(events(&pool).await, "CREATED:");
    assert_eq!(text(&pool, "SELECT first_triggered_at FROM notifications").await.unwrap(), NOW);
    assert_eq!(text(&pool, "SELECT read_at FROM notifications").await, None);
}

#[tokio::test]
async fn resolving_keeps_the_row_and_records_why() {
    let pool = pool().await;
    run(&pool, json!([create("n1", "k1")]), NOW).await;

    let out = run(&pool, json!([resolve("k1", "PAID")]), LATER).await;
    assert_eq!(out.resolved, 1);

    let again = run(&pool, json!([resolve("k1", "PAID")]), LATER).await;
    assert_eq!(again.resolved, 0, "an already resolved row is not resolved twice");

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications").await, 1);
    assert_eq!(text(&pool, "SELECT resolution_reason FROM notifications").await.unwrap(), "PAID");
    assert_eq!(events(&pool).await, "CREATED:,RESOLVED:PAID");
}

#[tokio::test]
async fn reactivating_reuses_the_row_unread_again_and_counts_activations() {
    let pool = pool().await;
    run(&pool, json!([create("n1", "k1"), { "op": "MARK_READ", "id": "n1" }]), NOW).await;
    run(&pool, json!([resolve("k1", "PAID")]), NOW).await;

    let out = run(&pool, json!([content("REACTIVATE", "k1", "Unpaid again")]), LATER).await;
    assert_eq!(out.reactivated, vec!["n1".to_string()]);

    // Reactivating an active row is a no-op (repeated check).
    let again = run(&pool, json!([content("REACTIVATE", "k1", "Unpaid again")]), LATER).await;
    assert!(again.reactivated.is_empty());

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications").await, 1);
    assert_eq!(count(&pool, "SELECT activation_count FROM notifications").await, 2);
    assert_eq!(text(&pool, "SELECT read_at FROM notifications").await, None);
    assert_eq!(text(&pool, "SELECT resolved_at FROM notifications").await, None);
    assert_eq!(text(&pool, "SELECT message FROM notifications").await.unwrap(), "Unpaid again");
    assert_eq!(text(&pool, "SELECT last_triggered_at FROM notifications").await.unwrap(), LATER);
    assert_eq!(text(&pool, "SELECT first_triggered_at FROM notifications").await.unwrap(), NOW);
    assert_eq!(events(&pool).await, "CREATED:,READ:,RESOLVED:PAID,REACTIVATED:");
}

#[tokio::test]
async fn updates_content_only_when_it_differs_and_never_touches_read_state() {
    let pool = pool().await;
    run(&pool, json!([create("n1", "k1"), { "op": "MARK_READ", "id": "n1" }]), NOW).await;
    let updated_at = text(&pool, "SELECT updated_at FROM notifications").await;

    let same = run(&pool, json!([content("UPDATE_CONTENT", "k1", "Due 2027-01-15")]), LATER).await;
    assert_eq!(same.updated, 0, "identical content writes nothing");
    assert_eq!(text(&pool, "SELECT updated_at FROM notifications").await, updated_at);

    let changed = run(&pool, json!([content("UPDATE_CONTENT", "k1", "Remaining 8,000")]), LATER).await;
    assert_eq!(changed.updated, 1);
    assert!(text(&pool, "SELECT read_at FROM notifications").await.is_some(), "still read");

    run(&pool, json!([resolve("k1", "PAID")]), LATER).await;
    let resolved = run(&pool, json!([content("UPDATE_CONTENT", "k1", "Other")]), LATER).await;
    assert_eq!(resolved.updated, 0, "a resolved row's content is history");
}

#[tokio::test]
async fn mark_read_and_mark_all_read_touch_only_unread_rows() {
    let pool = pool().await;
    run(&pool, json!([create("n1", "k1"), create("n2", "k2"), create("n3", "k3")]), NOW).await;

    let one = run(&pool, json!([{ "op": "MARK_READ", "id": "n1" }, { "op": "MARK_READ", "id": "n1" }]), NOW).await;
    assert_eq!(one.read, 1);

    let all = run(&pool, json!([{ "op": "MARK_ALL_READ" }]), LATER).await;
    assert_eq!(all.read, 2);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications WHERE read_at IS NULL").await, 0);
    assert_eq!(text(&pool, "SELECT read_at FROM notifications WHERE id = 'n1'").await.unwrap(), NOW, "earlier read kept");

    let nothing = run(&pool, json!([{ "op": "MARK_ALL_READ" }]), LATER).await;
    assert_eq!(nothing.read, 0);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notification_events WHERE event = 'READ'").await, 3);
}

#[tokio::test]
async fn a_failed_batch_leaves_nothing_behind() {
    let pool = pool().await;
    run(&pool, json!([create("n1", "k1")]), NOW).await;

    let error = apply_on(&pool, &request(json!([resolve("k1", "PAID"), create("n2", "k2")])), LATER, Some("after_change_1"))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("injected failure"));

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications").await, 1);
    assert_eq!(text(&pool, "SELECT resolved_at FROM notifications").await, None);
    assert_eq!(events(&pool).await, "CREATED:");
}

#[tokio::test]
async fn refuses_invalid_rows_and_writes_nothing() {
    let pool = pool().await;

    for bad in [
        json!([create("n1", "k1"), resolve("k1", " ")]),
        json!([create("", "k1")]),
        json!([create("n1", "")]),
        json!([{ "op": "CREATE", "id": "n1", "source": "X", "kind": "K", "dedupKey": "k", "severity": "LOUD", "title": "t", "message": "m" }]),
        json!([{ "op": "CREATE", "id": "n1", "source": "X", "kind": "K", "dedupKey": "k", "severity": "INFO", "title": "t", "message": "m", "conditionDate": "2027-02-30" }]),
        json!([{ "op": "CREATE", "id": "n1", "source": "X", "kind": "K", "dedupKey": "k", "severity": "INFO", "title": "t", "message": "m", "payload": "{not json" }]),
    ] {
        assert!(apply_on(&pool, &request(bad.clone()), NOW, None).await.is_err(), "{bad}");
    }

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notifications").await, 0);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM notification_events").await, 0);
}

#[tokio::test]
async fn never_names_a_financial_table() {
    let source = include_str!("notifications.rs");
    for table in ["transactions", "recurring_expense", "accounts", "budgets", "loans"] {
        assert!(!source.contains(&format!("INTO {table}")), "{table}");
        assert!(!source.contains(&format!("UPDATE {table}")), "{table}");
        assert!(!source.contains(&format!("FROM {table}")), "{table}");
    }
}
