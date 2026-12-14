//! Budgets Phase B1: every budget write that touches version history runs
//! here, in ONE database transaction - all of it is saved or none of it.
//!
//! A pool connection per call cannot hold a transaction across separate
//! `execute()` calls (see loan_create.rs), hence this command.
//!
//! The app plans a change (modules/budgets/services/budgetChangePlanner.ts)
//! from a snapshot of the budget and sends the exact rows to write. This
//! command re-checks everything structural itself, inside the transaction:
//!
//!   - the history tables exist (migration 057);
//!   - the budget is live and unchanged since the snapshot (row, copy
//!     columns, last change seq and live version ids) - a stale plan is
//!     refused;
//!   - a budget with no history first gets its MIGRATED baseline (its
//!     current values from its start month);
//!   - drift: a change made outside version history (copy columns differ
//!     from the latest live version, or the row from the latest change's
//!     snapshot) must be resolved by a DRIFT_* change first, and a DRIFT_*
//!     change needs drift - nothing is ever reconciled silently;
//!   - the start date never changes; category / entity / currency /
//!     period type change only through IDENTITY_CORRECTION (or an UNDO /
//!     drift discard restoring a recorded state);
//!   - an EDIT applies from the start of one of the budget's anchored
//!     periods: the current one (B1) or a later one (Phase B2) - before the
//!     budget starts, its first or a later one. Every version it adds or
//!     replaces starts on or after that period, so earlier periods are
//!     never touched; PERIOD_CORRECTION only for a Custom budget or one not
//!     yet started;
//!   - normal end-date shortening never removes a completed period or the
//!     current one (Correct All History, identity corrections, undo and
//!     drift resolution are the explicit, user-confirmed exceptions);
//!   - an UNDO targets an undoable change of this budget, at most once;
//!   - a budget ended for a successor ends the day before the successor
//!     starts, on one of its own period boundaries;
//!   - versions are never edited: only marked superseded, by this change;
//!   - afterwards, for every budget touched: at least one live version,
//!     the earliest from the start month, every live version on a period
//!     boundary (a Custom budget has exactly one), none after the coverage
//!     end, copy columns equal to the latest live version and the row equal
//!     to the change's snapshot (no drift is left behind).
//!
//! Domain validation that needs the rest of the app's data (category
//! assignability, the category-hierarchy duplicate check) stays in
//! BudgetService before this command is called.

use serde::{Deserialize, Serialize};
use sqlx::{Pool, Row, Sqlite, Transaction};
use tauri::{AppHandle, Manager};
use tauri_plugin_sql::{DbInstances, DbPool};

const DB_KEY: &str = "sqlite:financeos.db";
pub const REFUSED: &str = "BUDGET_CHANGE_REFUSED: ";
const VALUE_EPSILON: f64 = 1e-9;

const CHANGE_KINDS: &[&str] = &[
    "CREATE",
    "EDIT",
    "PERIOD_CORRECTION",
    "CORRECT_ALL",
    "END_DATE",
    "IDENTITY_CORRECTION",
    "RENAME",
    "STATUS",
    "ENDED_FOR_SUCCESSOR",
    "UNDO",
    "DRIFT_APPLIED",
    "DRIFT_CORRECTED",
    "DRIFT_DISCARDED",
];

/// Kinds whose end-date change must keep every completed period and the
/// current one.
const END_FLOOR_KINDS: &[&str] = &["EDIT", "PERIOD_CORRECTION", "END_DATE", "RENAME", "STATUS", "DRIFT_APPLIED"];

/// Kinds an UNDO may reverse.
const UNDOABLE_KINDS: &[&str] = &[
    "EDIT",
    "PERIOD_CORRECTION",
    "CORRECT_ALL",
    "END_DATE",
    "IDENTITY_CORRECTION",
    "RENAME",
    "STATUS",
    "ENDED_FOR_SUCCESSOR",
    "DRIFT_APPLIED",
    "DRIFT_CORRECTED",
];

/// The budget's fixed ("row") fields - also the change snapshot.
#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BudgetRow {
    pub name: String,
    #[serde(default)]
    pub category_id: Option<String>,
    #[serde(default)]
    pub business_entity_id: Option<String>,
    pub currency_id: String,
    pub period_type: String,
    pub start_date: String,
    #[serde(default)]
    pub end_date: Option<String>,
    pub is_active: bool,
}

impl BudgetRow {
    fn normalized(&self) -> BudgetRow {
        let text = |value: &Option<String>| value.as_ref().filter(|v| !v.is_empty()).cloned();
        BudgetRow {
            name: self.name.clone(),
            category_id: text(&self.category_id),
            business_entity_id: text(&self.business_entity_id),
            currency_id: self.currency_id.clone(),
            period_type: self.period_type.clone(),
            start_date: self.start_date.clone(),
            end_date: text(&self.end_date),
            is_active: self.is_active,
        }
    }

    fn same_as(&self, other: &BudgetRow) -> bool {
        self.normalized() == other.normalized()
    }

    fn same_identity(&self, other: &BudgetRow) -> bool {
        let a = self.normalized();
        let b = other.normalized();
        a.category_id == b.category_id
            && a.business_entity_id == b.business_entity_id
            && a.currency_id == b.currency_id
            && a.period_type == b.period_type
    }

    /// A snapshot as stored in after_json (written by this module or by
    /// migration 057, whose isActive may also be 0 / 1).
    fn from_json(text: &str) -> Option<BudgetRow> {
        let value: serde_json::Value = serde_json::from_str(text).ok()?;
        let field = |name: &str| -> Option<String> {
            match value.get(name) {
                Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(serde_json::Value::Number(n)) => Some(n.to_string()),
                _ => None,
            }
        };
        let is_active = match value.get("isActive") {
            Some(serde_json::Value::Bool(b)) => *b,
            Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
            _ => false,
        };
        Some(BudgetRow {
            name: field("name").unwrap_or_default(),
            category_id: field("categoryId"),
            business_entity_id: field("businessEntityId"),
            currency_id: field("currencyId").unwrap_or_default(),
            period_type: field("periodType").unwrap_or_default(),
            start_date: field("startDate").unwrap_or_default(),
            end_date: field("endDate"),
            is_active,
        })
    }

    fn to_json(&self) -> String {
        serde_json::to_string(&self.normalized()).unwrap_or_else(|_| "{}".to_string())
    }
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedState {
    pub row: BudgetRow,
    pub amount: f64,
    pub alert_threshold: f64,
    pub include_child_categories: bool,
    pub last_seq: i64,
    pub live_version_ids: Vec<String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NewVersion {
    pub id: String,
    pub effective_from: String,
    pub amount: f64,
    pub alert_threshold: f64,
    pub include_child_categories: bool,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChangeInput {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub effective_from: Option<String>,
    #[serde(default)]
    pub undoes_change_id: Option<String>,
    #[serde(default)]
    pub related_budget_id: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Baseline {
    pub change_id: String,
    pub version_id: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Successor {
    pub budget_id: String,
    pub row: BudgetRow,
    pub change_id: String,
    pub version: NewVersion,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BudgetChangeRequest {
    pub budget_id: String,
    #[serde(default)]
    pub create: bool,
    #[serde(default)]
    pub expected: Option<ExpectedState>,
    #[serde(default)]
    pub baseline: Option<Baseline>,
    pub change: ChangeInput,
    pub row_after: BudgetRow,
    #[serde(default)]
    pub supersede_version_ids: Vec<String>,
    #[serde(default)]
    pub insert_versions: Vec<NewVersion>,
    #[serde(default)]
    pub successor: Option<Successor>,
}

fn refused(message: impl Into<String>) -> sqlx::Error {
    sqlx::Error::Protocol(format!("{REFUSED}{}", message.into()))
}

fn same_value(a: f64, b: f64) -> bool {
    (a - b).abs() <= VALUE_EPSILON
}

fn local_today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// Test-only failure injection: production passes `None`.
fn fail_point(fail_at: Option<&str>, step: &str) -> Result<(), sqlx::Error> {
    if fail_at == Some(step) {
        return Err(sqlx::Error::Protocol(format!("injected failure at {step}")));
    }
    Ok(())
}

// --- periods (mirrors services/budgetVersions.ts) ---

fn day(value: &str) -> &str {
    value.get(..10).unwrap_or(value)
}

fn is_iso_date(value: &str) -> bool {
    chrono::NaiveDate::parse_from_str(day(value), "%Y-%m-%d").is_ok() && value.len() >= 10
}

fn month_index(date: &str) -> i64 {
    let year: i64 = date.get(0..4).and_then(|s| s.parse().ok()).unwrap_or(0);
    let month: i64 = date.get(5..7).and_then(|s| s.parse().ok()).unwrap_or(1);
    year * 12 + (month - 1)
}

fn month_start(index: i64) -> String {
    let year = index.div_euclid(12);
    let month = index.rem_euclid(12) + 1;
    format!("{year:04}-{month:02}-01")
}

fn month_end(index: i64) -> String {
    let next = chrono::NaiveDate::parse_from_str(&month_start(index + 1), "%Y-%m-%d").expect("valid month");
    (next - chrono::Duration::days(1)).format("%Y-%m-%d").to_string()
}

fn day_before(date: &str) -> String {
    match chrono::NaiveDate::parse_from_str(day(date), "%Y-%m-%d") {
        Ok(d) => (d - chrono::Duration::days(1)).format("%Y-%m-%d").to_string(),
        Err(_) => date.to_string(),
    }
}

fn period_length(period_type: &str) -> Option<i64> {
    match period_type.trim().to_uppercase().as_str() {
        "MONTHLY" => Some(1),
        "QUARTERLY" => Some(3),
        "YEARLY" => Some(12),
        _ => None,
    }
}

fn start_month(row: &BudgetRow) -> String {
    month_start(month_index(day(&row.start_date)))
}

fn normalize_end(row: &BudgetRow, end: &str) -> String {
    match period_length(&row.period_type) {
        None => day(end).to_string(),
        Some(length) => {
            let anchor = month_index(day(&row.start_date));
            let index = ((month_index(day(end)) - anchor).div_euclid(length)).max(0);
            month_end(anchor + (index + 1) * length - 1)
        }
    }
}

fn coverage_end(row: &BudgetRow) -> Option<String> {
    row.end_date.as_deref().filter(|e| !e.is_empty()).map(|end| normalize_end(row, end))
}

#[derive(Debug, PartialEq)]
enum LifeStatus {
    NotStarted,
    InProgress { start: String, end: Option<String> },
    Ended,
}

fn life_status(row: &BudgetRow, today: &str) -> LifeStatus {
    let today = day(today);
    match period_length(&row.period_type) {
        None => {
            let start = day(&row.start_date).to_string();
            let end = row.end_date.as_deref().filter(|e| !e.is_empty()).map(|e| day(e).to_string());
            if today < start.as_str() {
                LifeStatus::NotStarted
            } else if end.as_deref().map_or(false, |e| today > e) {
                LifeStatus::Ended
            } else {
                LifeStatus::InProgress { start, end }
            }
        }
        Some(length) => {
            let anchor = month_index(day(&row.start_date));
            let index = (month_index(today) - anchor).div_euclid(length);
            let last = coverage_end(row).map(|end| (month_index(&end) - anchor).div_euclid(length));
            if index < 0 {
                LifeStatus::NotStarted
            } else if last.map_or(false, |l| index > l) {
                LifeStatus::Ended
            } else {
                LifeStatus::InProgress {
                    start: month_start(anchor + index * length),
                    end: Some(month_end(anchor + (index + 1) * length - 1)),
                }
            }
        }
    }
}

fn is_period_boundary(row: &BudgetRow, date: &str) -> bool {
    if !date.ends_with("-01") || date.len() != 10 {
        return false;
    }
    let offset = month_index(date) - month_index(day(&row.start_date));
    match period_length(&row.period_type) {
        None => offset == 0,
        Some(length) => offset >= 0 && offset % length == 0,
    }
}

// --- database reads ---

struct LoadedBudget {
    row: BudgetRow,
    amount: f64,
    alert_threshold: f64,
    include_child_categories: bool,
    deleted: bool,
}

struct LiveVersion {
    id: String,
    effective_from: String,
    amount: f64,
    alert_threshold: f64,
    include_child_categories: bool,
}

async fn history_tables_exist(tx: &mut Transaction<'_, Sqlite>) -> Result<bool, sqlx::Error> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('budget_changes', 'budget_versions')",
    )
    .fetch_one(&mut **tx)
    .await?;
    Ok(count == 2)
}

async fn load_budget(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<Option<LoadedBudget>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT name, category_id, business_entity_id, currency_id, period_type, start_date, end_date, is_active, \
         CAST(amount AS REAL) AS amount, CAST(alert_threshold AS REAL) AS alert_threshold, include_child_categories, deleted_at \
         FROM budgets WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;

    Ok(row.map(|r| LoadedBudget {
        row: BudgetRow {
            name: r.get("name"),
            category_id: r.get("category_id"),
            business_entity_id: r.get("business_entity_id"),
            currency_id: r.get("currency_id"),
            period_type: r.get("period_type"),
            start_date: r.get("start_date"),
            end_date: r.get("end_date"),
            is_active: r.get::<i64, _>("is_active") != 0,
        }
        .normalized(),
        amount: r.get("amount"),
        alert_threshold: r.get("alert_threshold"),
        include_child_categories: r.get::<i64, _>("include_child_categories") != 0,
        deleted: r.get::<Option<String>, _>("deleted_at").is_some(),
    }))
}

async fn last_seq(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<i64, sqlx::Error> {
    let seq: Option<i64> = sqlx::query_scalar("SELECT MAX(seq) FROM budget_changes WHERE budget_id = ?")
        .bind(budget_id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(seq.unwrap_or(0))
}

async fn live_versions(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<Vec<LiveVersion>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id, effective_from, CAST(amount AS REAL) AS amount, CAST(alert_threshold AS REAL) AS alert_threshold, include_child_categories \
         FROM budget_versions WHERE budget_id = ? AND superseded_at IS NULL ORDER BY effective_from",
    )
    .bind(budget_id)
    .fetch_all(&mut **tx)
    .await?;

    Ok(rows
        .iter()
        .map(|r| LiveVersion {
            id: r.get("id"),
            effective_from: r.get("effective_from"),
            amount: r.get("amount"),
            alert_threshold: r.get("alert_threshold"),
            include_child_categories: r.get::<i64, _>("include_child_categories") != 0,
        })
        .collect())
}

async fn version_count(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM budget_versions WHERE budget_id = ?")
        .bind(budget_id)
        .fetch_one(&mut **tx)
        .await
}

async fn latest_snapshot(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<Option<BudgetRow>, sqlx::Error> {
    let text: Option<String> =
        sqlx::query_scalar("SELECT after_json FROM budget_changes WHERE budget_id = ? ORDER BY seq DESC LIMIT 1")
            .bind(budget_id)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(text.and_then(|t| BudgetRow::from_json(&t)))
}

/// Is a change made outside version history present?
async fn has_drift(tx: &mut Transaction<'_, Sqlite>, budget_id: &str, loaded: &LoadedBudget) -> Result<bool, sqlx::Error> {
    let live = live_versions(tx, budget_id).await?;
    let Some(latest) = live.last() else {
        return Ok(false);
    };
    let values_differ = !same_value(latest.amount, loaded.amount)
        || !same_value(latest.alert_threshold, loaded.alert_threshold)
        || latest.include_child_categories != loaded.include_child_categories;
    let row_differs = match latest_snapshot(tx, budget_id).await? {
        Some(snapshot) => !snapshot.same_as(&loaded.row),
        None => false,
    };
    Ok(values_differ || row_differs)
}

// --- database writes ---

async fn insert_change(
    tx: &mut Transaction<'_, Sqlite>,
    budget_id: &str,
    seq: i64,
    change: &ChangeInput,
    kind: &str,
    before: Option<&BudgetRow>,
    after: &BudgetRow,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO budget_changes (id, budget_id, seq, kind, effective_from, undoes_change_id, related_budget_id, before_json, after_json, reason, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    )
    .bind(&change.id)
    .bind(budget_id)
    .bind(seq)
    .bind(kind)
    .bind(&change.effective_from)
    .bind(&change.undoes_change_id)
    .bind(&change.related_budget_id)
    .bind(before.map(BudgetRow::to_json))
    .bind(after.to_json())
    .bind(&change.reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn insert_version(
    tx: &mut Transaction<'_, Sqlite>,
    budget_id: &str,
    change_id: &str,
    version: &NewVersion,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&version.id)
    .bind(budget_id)
    .bind(&version.effective_from)
    .bind(version.amount)
    .bind(version.alert_threshold)
    .bind(i64::from(version.include_child_categories))
    .bind(change_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn insert_budget_row(tx: &mut Transaction<'_, Sqlite>, id: &str, row: &BudgetRow, version: &NewVersion) -> Result<(), sqlx::Error> {
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM budgets WHERE id = ?")
        .bind(id)
        .fetch_one(&mut **tx)
        .await?;
    if exists > 0 {
        return Err(refused("A budget with this id already exists."));
    }
    let row = row.normalized();
    sqlx::query(
        "INSERT INTO budgets (id, name, category_id, business_entity_id, amount, period_type, start_date, end_date, currency_id, alert_threshold, is_active, include_child_categories, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    )
    .bind(id)
    .bind(row.name.trim())
    .bind(&row.category_id)
    .bind(&row.business_entity_id)
    .bind(version.amount)
    .bind(&row.period_type)
    .bind(&row.start_date)
    .bind(&row.end_date)
    .bind(&row.currency_id)
    .bind(version.alert_threshold)
    .bind(i64::from(row.is_active))
    .bind(i64::from(version.include_child_categories))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn write_budget_row(tx: &mut Transaction<'_, Sqlite>, id: &str, row: &BudgetRow) -> Result<(), sqlx::Error> {
    let row = row.normalized();
    sqlx::query(
        "UPDATE budgets SET name = ?, category_id = ?, business_entity_id = ?, currency_id = ?, period_type = ?, start_date = ?, end_date = ?, is_active = ?, \
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(&row.name)
    .bind(&row.category_id)
    .bind(&row.business_entity_id)
    .bind(&row.currency_id)
    .bind(&row.period_type)
    .bind(&row.start_date)
    .bind(&row.end_date)
    .bind(i64::from(row.is_active))
    .bind(id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Copy columns := the latest live version.
async fn sync_copy_columns(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE budgets SET \
           amount = (SELECT amount FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1), \
           alert_threshold = (SELECT alert_threshold FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1), \
           include_child_categories = (SELECT include_child_categories FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL ORDER BY effective_from DESC LIMIT 1) \
         WHERE id = ? AND EXISTS (SELECT 1 FROM budget_versions WHERE budget_id = budgets.id AND superseded_at IS NULL)",
    )
    .bind(budget_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn check_row(row: &BudgetRow) -> Result<(), sqlx::Error> {
    if row.name.trim().is_empty() {
        return Err(refused("A budget needs a name."));
    }
    if row.currency_id.trim().is_empty() {
        return Err(refused("A budget needs a currency."));
    }
    if !["MONTHLY", "QUARTERLY", "YEARLY", "CUSTOM"].contains(&row.period_type.as_str()) {
        return Err(refused(format!("Unknown budget period \"{}\".", row.period_type)));
    }
    if !is_iso_date(&row.start_date) {
        return Err(refused("The budget start date is not a valid date."));
    }
    if let Some(end) = row.end_date.as_deref().filter(|e| !e.is_empty()) {
        if !is_iso_date(end) || day(end) < day(&row.start_date) {
            return Err(refused("The budget end date must be a valid date on or after the start date."));
        }
    }
    if row.period_type == "CUSTOM" && row.end_date.as_deref().map_or(true, str::is_empty) {
        return Err(refused("A custom budget needs an end date."));
    }
    Ok(())
}

fn check_version(version: &NewVersion) -> Result<(), sqlx::Error> {
    if !(version.amount >= 0.0) || !version.amount.is_finite() {
        return Err(refused("A budget amount cannot be negative."));
    }
    if !(0.0..=100.0).contains(&version.alert_threshold) {
        return Err(refused("An alert threshold must be between 0% and 100%."));
    }
    Ok(())
}

/// The rules every touched budget must satisfy before commit.
async fn check_invariants(tx: &mut Transaction<'_, Sqlite>, budget_id: &str) -> Result<(), sqlx::Error> {
    let loaded = load_budget(tx, budget_id)
        .await?
        .ok_or_else(|| refused("The budget disappeared during the change."))?;
    let live = live_versions(tx, budget_id).await?;

    let first = live.first().ok_or_else(|| refused("A budget must keep at least one live version."))?;
    if first.effective_from != start_month(&loaded.row) {
        return Err(refused("The budget's first version must start in its start month."));
    }
    if loaded.row.period_type == "CUSTOM" && live.len() != 1 {
        return Err(refused("A custom budget has one period, so it keeps exactly one version."));
    }
    for version in &live {
        if !is_period_boundary(&loaded.row, &version.effective_from) {
            return Err(refused(format!(
                "A version from {} does not start on one of this budget's {} periods.",
                version.effective_from,
                loaded.row.period_type.to_lowercase()
            )));
        }
    }
    if let Some(end) = coverage_end(&loaded.row) {
        if live.iter().any(|v| v.effective_from > end) {
            return Err(refused("A live version would start after the budget ends."));
        }
    }
    if has_drift(tx, budget_id, &loaded).await? {
        return Err(refused("The change would leave the budget out of step with its history."));
    }
    Ok(())
}

pub(crate) async fn apply_on(
    pool: &Pool<Sqlite>,
    request: &BudgetChangeRequest,
    today: &str,
    fail_at: Option<&str>,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;

    let outcome = apply(&mut tx, request, today, fail_at).await;

    match outcome {
        Ok(()) => {
            tx.commit().await?;
            Ok(())
        }
        Err(error) => {
            let _ = tx.rollback().await;
            Err(error)
        }
    }
}

async fn apply(
    tx: &mut Transaction<'_, Sqlite>,
    request: &BudgetChangeRequest,
    today: &str,
    fail_at: Option<&str>,
) -> Result<(), sqlx::Error> {
    if !history_tables_exist(tx).await? {
        return Err(refused("Budget history needs a database update (migration 057) that has not been applied."));
    }

    let kind = request.change.kind.as_str();
    if !CHANGE_KINDS.contains(&kind) {
        return Err(refused(format!("Unknown budget change \"{kind}\".")));
    }
    let row_after = request.row_after.normalized();
    check_row(&row_after)?;
    for version in &request.insert_versions {
        check_version(version)?;
    }

    if request.create {
        return apply_create(tx, request, &row_after, fail_at).await;
    }
    if kind == "CREATE" {
        return Err(refused("A CREATE change must create its budget."));
    }

    let budget_id = request.budget_id.as_str();
    let expected = request.expected.as_ref().ok_or_else(|| refused("The change carries no snapshot of the budget."))?;
    let loaded = match load_budget(tx, budget_id).await? {
        Some(budget) if !budget.deleted => budget,
        _ => return Err(refused("This budget no longer exists.")),
    };

    // --- stale plan ---
    let seq_before = last_seq(tx, budget_id).await?;
    if !loaded.row.same_as(&expected.row)
        || !same_value(loaded.amount, expected.amount)
        || !same_value(loaded.alert_threshold, expected.alert_threshold)
        || loaded.include_child_categories != expected.include_child_categories
        || seq_before != expected.last_seq
    {
        return Err(refused("This budget was changed since it was opened. Reload it and try again."));
    }

    // --- baseline for a budget without history ---
    let mut seq = seq_before;
    if let Some(baseline) = &request.baseline {
        if seq_before != 0 || version_count(tx, budget_id).await? != 0 {
            return Err(refused("This budget already has history - reload it and try again."));
        }
        if !is_iso_date(&loaded.row.start_date) {
            return Err(refused("This budget's start date is not a valid date, so its history cannot start."));
        }
        let change = ChangeInput {
            id: baseline.change_id.clone(),
            kind: "MIGRATED".to_string(),
            effective_from: None,
            undoes_change_id: None,
            related_budget_id: None,
            reason: Some("Values recorded when the budget was first changed with history".to_string()),
        };
        insert_change(tx, budget_id, 1, &change, "MIGRATED", None, &loaded.row).await?;
        insert_version(
            tx,
            budget_id,
            &baseline.change_id,
            &NewVersion {
                id: baseline.version_id.clone(),
                effective_from: start_month(&loaded.row),
                amount: loaded.amount,
                alert_threshold: loaded.alert_threshold,
                include_child_categories: loaded.include_child_categories,
            },
        )
        .await?;
        seq = 1;
        fail_point(fail_at, "after_baseline")?;
    }

    let live = live_versions(tx, budget_id).await?;
    if live.is_empty() {
        return Err(refused("This budget has no history yet - reload it and try again."));
    }
    let mut live_ids: Vec<&str> = live.iter().map(|v| v.id.as_str()).collect();
    let mut expected_ids: Vec<&str> = expected.live_version_ids.iter().map(String::as_str).collect();
    live_ids.sort_unstable();
    expected_ids.sort_unstable();
    if live_ids != expected_ids {
        return Err(refused("This budget's history was changed since it was opened. Reload it and try again."));
    }

    // --- drift: never reconciled silently ---
    let drift = has_drift(tx, budget_id, &loaded).await?;
    let drift_kind = kind.starts_with("DRIFT_");
    if drift && !drift_kind {
        return Err(refused("This budget was changed outside its version history. Resolve that change first."));
    }
    if drift_kind && !drift {
        return Err(refused("This budget has no change outside its history to resolve."));
    }
    if matches!(kind, "DRIFT_APPLIED" | "DRIFT_CORRECTED") && !row_after.same_as(&loaded.row) {
        return Err(refused("Accepting an outside change keeps the budget's details as they are."));
    }
    if kind == "DRIFT_DISCARDED" {
        let snapshot = latest_snapshot(tx, budget_id).await?;
        if snapshot.map_or(true, |s| !s.same_as(&row_after)) {
            return Err(refused("Discarding an outside change restores the budget's recorded details exactly."));
        }
        if !request.insert_versions.is_empty() || !request.supersede_version_ids.is_empty() {
            return Err(refused("Discarding an outside change does not change any version."));
        }
    }

    // --- fixed fields ---
    if day(&row_after.start_date) != day(&loaded.row.start_date) || row_after.start_date != loaded.row.start_date {
        return Err(refused("A budget's start date is fixed."));
    }
    let identity_changed = !row_after.same_identity(&loaded.row);
    if identity_changed && !matches!(kind, "IDENTITY_CORRECTION" | "UNDO" | "DRIFT_DISCARDED") {
        return Err(refused(
            "Category, business entity, currency and period type change only through an identity correction or a successor budget.",
        ));
    }

    // --- undo ---
    if kind == "UNDO" {
        let target_id = request.change.undoes_change_id.as_deref().ok_or_else(|| refused("An undo must name the change it reverses."))?;
        let target = sqlx::query("SELECT kind, related_budget_id FROM budget_changes WHERE id = ? AND budget_id = ?")
            .bind(target_id)
            .bind(budget_id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or_else(|| refused("The change to undo is not part of this budget's history."))?;
        let target_kind: String = target.get("kind");
        if !UNDOABLE_KINDS.contains(&target_kind.as_str()) {
            return Err(refused("That change cannot be undone."));
        }
        let undone: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM budget_changes WHERE undoes_change_id = ?")
            .bind(target_id)
            .fetch_one(&mut **tx)
            .await?;
        if undone > 0 {
            return Err(refused("That change has already been undone."));
        }
        if target_kind == "ENDED_FOR_SUCCESSOR" {
            if let Some(successor) = target.get::<Option<String>, _>("related_budget_id") {
                let live: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM budgets WHERE id = ? AND deleted_at IS NULL")
                    .bind(&successor)
                    .fetch_one(&mut **tx)
                    .await?;
                if live > 0 {
                    return Err(refused("Delete the successor budget before undoing the change that ended this one."));
                }
            }
        }
    } else if request.change.undoes_change_id.is_some() {
        return Err(refused("Only an undo may name a change it reverses."));
    }

    // --- kind rules ---
    let status = life_status(&loaded.row, today);
    match kind {
        "EDIT" => {
            // The earliest period an edit may apply from: the current one,
            // or the first before the budget starts (Phase B2: or later).
            let floor = match &status {
                LifeStatus::InProgress { start, .. } => start.clone(),
                LifeStatus::NotStarted => start_month(&loaded.row),
                LifeStatus::Ended => {
                    return Err(refused("A change from the current period needs the budget to be in progress."));
                }
            };
            if period_length(&loaded.row.period_type).is_none() {
                return Err(refused("A custom budget is corrected, not versioned."));
            }
            let from = request
                .change
                .effective_from
                .clone()
                .ok_or_else(|| refused("A change must say the period it applies from."))?;
            if !is_period_boundary(&loaded.row, &from) {
                return Err(refused(format!(
                    "A change must apply from the start of one of this budget's {} periods.",
                    loaded.row.period_type.to_lowercase()
                )));
            }
            if from < floor {
                return Err(refused(format!(
                    "This change must apply from the current period ({floor}) or a later one. Use Correct All History to change completed periods."
                )));
            }
            if request.insert_versions.iter().any(|v| v.effective_from < from) {
                return Err(refused("A change can only add versions from the period it applies from onward."));
            }
            if live.iter().any(|v| request.supersede_version_ids.contains(&v.id) && v.effective_from < from) {
                return Err(refused("A change cannot replace a version from before the period it applies from."));
            }
        }
        "PERIOD_CORRECTION" => {
            if period_length(&loaded.row.period_type).is_some() && status != LifeStatus::NotStarted {
                return Err(refused("Only a custom budget, or one that has not started, is corrected in place."));
            }
        }
        _ => {}
    }

    // --- end date ---
    let end_changed = row_after.end_date != loaded.row.end_date;
    if end_changed && !matches!(kind, "UNDO" | "DRIFT_DISCARDED") {
        if let Some(end) = row_after.end_date.as_deref() {
            if period_length(&row_after.period_type).is_some() && normalize_end(&row_after, end) != day(end) {
                return Err(refused("A recurring budget's end date must be the last day of one of its periods."));
            }
        }
    }
    let old_end = coverage_end(&loaded.row);
    let new_end = coverage_end(&row_after);
    let shortened = match (&old_end, &new_end) {
        (_, None) => false,
        (None, Some(_)) => true,
        (Some(old), Some(new)) => new < old,
    };
    if shortened && END_FLOOR_KINDS.contains(&kind) {
        match &status {
            LifeStatus::InProgress { end: current_end, .. } => {
                if let (Some(current_end), Some(new_end)) = (current_end, &new_end) {
                    if new_end < current_end {
                        return Err(refused("A normal change cannot remove the current period or a completed one. Use Correct All History."));
                    }
                }
            }
            LifeStatus::Ended => {
                return Err(refused("Shortening an ended budget removes completed periods. Use Correct All History."));
            }
            LifeStatus::NotStarted => {}
        }
    }

    // --- successor ---
    if kind == "ENDED_FOR_SUCCESSOR" {
        let successor = request.successor.as_ref().ok_or_else(|| refused("Ending a budget for a successor needs the successor."))?;
        if request.change.related_budget_id.as_deref() != Some(successor.budget_id.as_str()) {
            return Err(refused("The ended budget must link to its successor."));
        }
        if period_length(&loaded.row.period_type).is_none() {
            return Err(refused("A custom budget has one period - correct it or create a new budget instead."));
        }
        let LifeStatus::InProgress { start: current_start, .. } = &status else {
            return Err(refused("Only a budget in progress can be ended for a successor."));
        };
        let successor_start = successor.row.start_date.clone();
        if !is_period_boundary(&loaded.row, &successor_start) || successor_start.as_str() < current_start.as_str() {
            return Err(refused("The successor must start at the current or a later period of this budget."));
        }
        let mut ended = loaded.row.clone();
        ended.end_date = Some(day_before(&successor_start));
        if !row_after.same_as(&ended) {
            return Err(refused("Ending a budget for a successor only sets its end date to the day before the successor starts."));
        }
        if let Some(old) = &old_end {
            if successor_start.as_str() > old.as_str() {
                return Err(refused("The successor must start before this budget ends."));
            }
        }
        check_row(&successor.row.normalized())?;
        check_version(&successor.version)?;
        if successor.version.effective_from != start_month(&successor.row) || !successor_start.ends_with("-01") {
            return Err(refused("The successor's first version must start on its first day."));
        }
    } else if request.successor.is_some() {
        return Err(refused("Only ending a budget for a successor creates one."));
    }

    // --- writes ---
    if let Some(successor) = &request.successor {
        insert_budget_row(tx, &successor.budget_id, &successor.row, &successor.version).await?;
    }

    seq += 1;
    insert_change(tx, budget_id, seq, &request.change, kind, Some(&loaded.row), &row_after).await?;
    fail_point(fail_at, "after_change")?;

    for id in &request.supersede_version_ids {
        let result = sqlx::query(
            "UPDATE budget_versions SET superseded_by_change_id = ?, superseded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
             WHERE id = ? AND budget_id = ? AND superseded_at IS NULL",
        )
        .bind(&request.change.id)
        .bind(id)
        .bind(budget_id)
        .execute(&mut **tx)
        .await?;
        if result.rows_affected() != 1 {
            return Err(refused("A version to replace is no longer live - reload and try again."));
        }
    }
    fail_point(fail_at, "after_supersede")?;

    write_budget_row(tx, budget_id, &row_after).await?;
    fail_point(fail_at, "after_row")?;

    for version in &request.insert_versions {
        insert_version(tx, budget_id, &request.change.id, version).await?;
    }
    fail_point(fail_at, "after_versions")?;

    sync_copy_columns(tx, budget_id).await?;

    // Accepting an outside change must keep its values: the latest live
    // version now carries them (the copy columns are re-derived from it,
    // so a mismatch would otherwise vanish silently).
    if matches!(kind, "DRIFT_APPLIED" | "DRIFT_CORRECTED") {
        let latest = live_versions(tx, budget_id).await?;
        let latest = latest.last().ok_or_else(|| refused("A budget must keep at least one live version."))?;
        if !same_value(latest.amount, loaded.amount)
            || !same_value(latest.alert_threshold, loaded.alert_threshold)
            || latest.include_child_categories != loaded.include_child_categories
        {
            return Err(refused("The change would leave the budget out of step with its history."));
        }
    }

    if let Some(successor) = &request.successor {
        let change = ChangeInput {
            id: successor.change_id.clone(),
            kind: "CREATE".to_string(),
            effective_from: None,
            undoes_change_id: None,
            related_budget_id: Some(budget_id.to_string()),
            reason: Some("Successor of an ended budget".to_string()),
        };
        insert_change(tx, &successor.budget_id, 1, &change, "CREATE", None, &successor.row.normalized()).await?;
        insert_version(tx, &successor.budget_id, &successor.change_id, &successor.version).await?;
        sync_copy_columns(tx, &successor.budget_id).await?;
        fail_point(fail_at, "after_successor")?;
        check_invariants(tx, &successor.budget_id).await?;
    }

    check_invariants(tx, budget_id).await?;
    fail_point(fail_at, "before_commit")?;
    Ok(())
}

async fn apply_create(
    tx: &mut Transaction<'_, Sqlite>,
    request: &BudgetChangeRequest,
    row: &BudgetRow,
    fail_at: Option<&str>,
) -> Result<(), sqlx::Error> {
    if request.change.kind != "CREATE"
        || request.expected.is_some()
        || request.baseline.is_some()
        || request.successor.is_some()
        || !request.supersede_version_ids.is_empty()
        || request.insert_versions.len() != 1
    {
        return Err(refused("A new budget is created with exactly its first version."));
    }
    let version = &request.insert_versions[0];
    if version.effective_from != start_month(row) {
        return Err(refused("A new budget's first version must start in its start month."));
    }
    // A new budget keeps its end date exactly as entered (the A1-A4
    // behaviour; check_row has validated it). Only a CHANGED end date on an
    // existing budget must be the last day of one of its periods (apply).

    insert_budget_row(tx, &request.budget_id, row, version).await?;
    fail_point(fail_at, "after_row")?;
    insert_change(tx, &request.budget_id, 1, &request.change, "CREATE", None, row).await?;
    fail_point(fail_at, "after_change")?;
    insert_version(tx, &request.budget_id, &request.change.id, version).await?;
    fail_point(fail_at, "after_versions")?;
    check_invariants(tx, &request.budget_id).await?;
    fail_point(fail_at, "before_commit")?;
    Ok(())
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
pub async fn apply_budget_change_atomic(app: AppHandle, request: BudgetChangeRequest) -> Result<(), String> {
    let pool = sqlite_pool(&app).await?;

    apply_on(&pool, &request, &local_today(), None).await.map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "budget_history_tests.rs"]
mod tests;
