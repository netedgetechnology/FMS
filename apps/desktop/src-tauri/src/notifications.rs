//! Notifications (Recurring Expenses Phase 5): every write to the
//! notification tables (migration 060) runs here, in ONE database
//! transaction - a batch of changes and their history events are all
//! saved, or none of them.
//!
//! The app plans the changes (modules/recurring-expenses/services/
//! recurringReminders.ts decides which conditions apply now, from the live
//! occurrence and transaction state) and sends them as a batch. Every
//! change is GUARDED here so that applying a plan twice - a repeated
//! check, two checks racing, or a restart in the middle - changes nothing
//! the second time:
//!
//!   - CREATE inserts only when no row has that dedup_key (UNIQUE): never
//!     a duplicate;
//!   - REACTIVATE touches only a RESOLVED row (unread again);
//!   - UPDATE_CONTENT touches only an ACTIVE row whose content differs -
//!     an unchanged check writes nothing;
//!   - RESOLVE touches only an ACTIVE row; the row is kept as history;
//!   - MARK_READ / MARK_ALL_READ touch only unread rows.
//!
//! Each effective CREATE / REACTIVATE / RESOLVE / READ appends a
//! notification_events row (history). Nothing here reads or writes any
//! financial table: notifications describe conditions only.

use serde::{Deserialize, Serialize};
use sqlx::{Pool, Sqlite, Transaction};
use tauri::{AppHandle, Manager};
use tauri_plugin_sql::{DbInstances, DbPool};

const DB_KEY: &str = "sqlite:financeos.db";
pub const REFUSED: &str = "NOTIFICATIONS_REFUSED: ";
const MAX_CHANGES: usize = 5_000;

// --- request ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewNotification {
    pub id: String,
    pub source: String,
    pub kind: String,
    pub dedup_key: String,
    pub severity: String,
    pub title: String,
    pub message: String,
    pub entity_type: Option<String>,
    pub entity_id: Option<String>,
    pub group_id: Option<String>,
    pub link_path: Option<String>,
    pub condition_date: Option<String>,
    /// JSON text.
    pub payload: Option<String>,
}

/// The content of an existing row, by dedup_key.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationContent {
    pub dedup_key: String,
    pub kind: String,
    pub severity: String,
    pub title: String,
    pub message: String,
    pub link_path: Option<String>,
    pub condition_date: Option<String>,
    pub payload: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveNotification {
    pub dedup_key: String,
    pub reason: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkRead {
    pub id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NotificationChange {
    Create(NewNotification),
    Reactivate(NotificationContent),
    UpdateContent(NotificationContent),
    Resolve(ResolveNotification),
    MarkRead(MarkRead),
    MarkAllRead,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRequest {
    pub changes: Vec<NotificationChange>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationOutcome {
    /// Ids of rows actually created by this batch.
    pub created: Vec<String>,
    /// Ids of rows actually reactivated by this batch.
    pub reactivated: Vec<String>,
    pub updated: u32,
    pub resolved: u32,
    pub read: u32,
}

// --- helpers ---

fn refused(message: impl Into<String>) -> sqlx::Error {
    sqlx::Error::Protocol(format!("{REFUSED}{}", message.into()))
}

fn utc_now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Test-only failure injection: production passes `None`.
fn fail_point(fail_at: Option<&str>, step: &str) -> Result<(), sqlx::Error> {
    if fail_at == Some(step) {
        return Err(sqlx::Error::Protocol(format!("injected failure at {step}")));
    }
    Ok(())
}

fn required(value: &str, what: &str) -> Result<(), sqlx::Error> {
    if value.trim().is_empty() {
        return Err(refused(format!("A notification needs a {what}.")));
    }
    Ok(())
}

async fn tables_exist(tx: &mut Transaction<'_, Sqlite>) -> Result<bool, sqlx::Error> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('notifications', 'notification_events')",
    )
    .fetch_one(&mut **tx)
    .await?;
    Ok(count == 2)
}

async fn event(
    tx: &mut Transaction<'_, Sqlite>,
    notification_id: &str,
    kind: &str,
    reason: Option<&str>,
    now: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO notification_events (notification_id, event, reason, occurred_at) VALUES (?, ?, ?, ?)")
        .bind(notification_id)
        .bind(kind)
        .bind(reason)
        .bind(now)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn id_for_key(tx: &mut Transaction<'_, Sqlite>, dedup_key: &str) -> Result<String, sqlx::Error> {
    sqlx::query_scalar("SELECT id FROM notifications WHERE dedup_key = ?")
        .bind(dedup_key)
        .fetch_one(&mut **tx)
        .await
}

// --- changes ---

async fn create(tx: &mut Transaction<'_, Sqlite>, n: &NewNotification, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    required(&n.id, "id")?;
    required(&n.dedup_key, "dedup key")?;

    let result = sqlx::query(
        "INSERT INTO notifications (id, source, kind, dedup_key, severity, title, message, entity_type, entity_id, group_id, \
         link_path, condition_date, payload, activation_count, first_triggered_at, last_triggered_at, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(dedup_key) DO NOTHING",
    )
    .bind(&n.id)
    .bind(&n.source)
    .bind(&n.kind)
    .bind(&n.dedup_key)
    .bind(&n.severity)
    .bind(&n.title)
    .bind(&n.message)
    .bind(&n.entity_type)
    .bind(&n.entity_id)
    .bind(&n.group_id)
    .bind(&n.link_path)
    .bind(&n.condition_date)
    .bind(&n.payload)
    .bind(now)
    .bind(now)
    .bind(now)
    .bind(now)
    .execute(&mut **tx)
    .await?;

    if result.rows_affected() == 1 {
        event(tx, &n.id, "CREATED", None, now).await?;
        out.created.push(n.id.clone());
    }
    Ok(())
}

async fn reactivate(tx: &mut Transaction<'_, Sqlite>, c: &NotificationContent, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    let result = sqlx::query(
        "UPDATE notifications SET kind = ?, severity = ?, title = ?, message = ?, link_path = ?, condition_date = ?, payload = ?, \
         resolved_at = NULL, resolution_reason = NULL, read_at = NULL, activation_count = activation_count + 1, \
         last_triggered_at = ?, updated_at = ? WHERE dedup_key = ? AND resolved_at IS NOT NULL",
    )
    .bind(&c.kind)
    .bind(&c.severity)
    .bind(&c.title)
    .bind(&c.message)
    .bind(&c.link_path)
    .bind(&c.condition_date)
    .bind(&c.payload)
    .bind(now)
    .bind(now)
    .bind(&c.dedup_key)
    .execute(&mut **tx)
    .await?;

    if result.rows_affected() == 1 {
        let id = id_for_key(tx, &c.dedup_key).await?;
        event(tx, &id, "REACTIVATED", None, now).await?;
        out.reactivated.push(id);
    }
    Ok(())
}

async fn update_content(tx: &mut Transaction<'_, Sqlite>, c: &NotificationContent, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    let result = sqlx::query(
        "UPDATE notifications SET severity = ?, title = ?, message = ?, link_path = ?, condition_date = ?, payload = ?, updated_at = ? \
         WHERE dedup_key = ? AND resolved_at IS NULL AND (severity IS NOT ? OR title IS NOT ? OR message IS NOT ? \
         OR link_path IS NOT ? OR condition_date IS NOT ? OR payload IS NOT ?)",
    )
    .bind(&c.severity)
    .bind(&c.title)
    .bind(&c.message)
    .bind(&c.link_path)
    .bind(&c.condition_date)
    .bind(&c.payload)
    .bind(now)
    .bind(&c.dedup_key)
    .bind(&c.severity)
    .bind(&c.title)
    .bind(&c.message)
    .bind(&c.link_path)
    .bind(&c.condition_date)
    .bind(&c.payload)
    .execute(&mut **tx)
    .await?;

    out.updated += result.rows_affected() as u32;
    Ok(())
}

async fn resolve(tx: &mut Transaction<'_, Sqlite>, r: &ResolveNotification, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    required(&r.reason, "resolution reason")?;

    let result = sqlx::query(
        "UPDATE notifications SET resolved_at = ?, resolution_reason = ?, updated_at = ? WHERE dedup_key = ? AND resolved_at IS NULL",
    )
    .bind(now)
    .bind(&r.reason)
    .bind(now)
    .bind(&r.dedup_key)
    .execute(&mut **tx)
    .await?;

    if result.rows_affected() == 1 {
        let id = id_for_key(tx, &r.dedup_key).await?;
        event(tx, &id, "RESOLVED", Some(&r.reason), now).await?;
        out.resolved += 1;
    }
    Ok(())
}

async fn mark_read(tx: &mut Transaction<'_, Sqlite>, m: &MarkRead, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    let result = sqlx::query("UPDATE notifications SET read_at = ?, updated_at = ? WHERE id = ? AND read_at IS NULL")
        .bind(now)
        .bind(now)
        .bind(&m.id)
        .execute(&mut **tx)
        .await?;

    if result.rows_affected() == 1 {
        event(tx, &m.id, "READ", None, now).await?;
        out.read += 1;
    }
    Ok(())
}

async fn mark_all_read(tx: &mut Transaction<'_, Sqlite>, now: &str, out: &mut NotificationOutcome) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO notification_events (notification_id, event, reason, occurred_at) \
         SELECT id, 'READ', 'ALL', ? FROM notifications WHERE read_at IS NULL ORDER BY id",
    )
    .bind(now)
    .execute(&mut **tx)
    .await?;

    let result = sqlx::query("UPDATE notifications SET read_at = ?, updated_at = ? WHERE read_at IS NULL")
        .bind(now)
        .bind(now)
        .execute(&mut **tx)
        .await?;

    out.read += result.rows_affected() as u32;
    Ok(())
}

pub(crate) async fn apply(
    tx: &mut Transaction<'_, Sqlite>,
    request: &NotificationRequest,
    now: &str,
    fail_at: Option<&str>,
) -> Result<NotificationOutcome, sqlx::Error> {
    if !tables_exist(tx).await? {
        return Err(refused("Notifications are not set up in this database yet."));
    }
    if request.changes.len() > MAX_CHANGES {
        return Err(refused(format!("At most {MAX_CHANGES} notification changes at once.")));
    }

    let mut out = NotificationOutcome::default();

    for (index, change) in request.changes.iter().enumerate() {
        match change {
            NotificationChange::Create(n) => create(tx, n, now, &mut out).await?,
            NotificationChange::Reactivate(c) => reactivate(tx, c, now, &mut out).await?,
            NotificationChange::UpdateContent(c) => update_content(tx, c, now, &mut out).await?,
            NotificationChange::Resolve(r) => resolve(tx, r, now, &mut out).await?,
            NotificationChange::MarkRead(m) => mark_read(tx, m, now, &mut out).await?,
            NotificationChange::MarkAllRead => mark_all_read(tx, now, &mut out).await?,
        }
        fail_point(fail_at, &format!("after_change_{index}"))?;
    }

    fail_point(fail_at, "before_commit")?;
    Ok(out)
}

pub(crate) async fn apply_on(
    pool: &Pool<Sqlite>,
    request: &NotificationRequest,
    now: &str,
    fail_at: Option<&str>,
) -> Result<NotificationOutcome, sqlx::Error> {
    let mut tx = pool.begin().await?;

    match apply(&mut tx, request, now, fail_at).await {
        Ok(outcome) => {
            tx.commit().await?;
            Ok(outcome)
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(error)
        }
    }
}

async fn sqlite_pool(app: &AppHandle) -> Result<Pool<Sqlite>, String> {
    let instances = app.state::<DbInstances>();
    let lock = instances.0.read().await;

    match lock.get(DB_KEY) {
        Some(DbPool::Sqlite(pool)) => Ok(pool.clone()),
        _ => Err("FinWea's database is not connected yet.".to_string()),
    }
}

#[tauri::command]
pub async fn apply_notification_changes_atomic(
    app: AppHandle,
    request: NotificationRequest,
) -> Result<NotificationOutcome, String> {
    let pool = sqlite_pool(&app).await?;

    apply_on(&pool, &request, &utc_now(), None).await.map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "notifications_tests.rs"]
mod tests;
