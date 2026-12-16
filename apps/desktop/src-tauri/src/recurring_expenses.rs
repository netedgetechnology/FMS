//! Recurring Expenses (Phase 2): every write to the recurring-expense
//! tables (migration 059) runs here, in ONE database transaction - the
//! rows and their audit_log entry are all saved, or none of them.
//!
//! A pool connection per call cannot hold a transaction across separate
//! `execute()` calls (see loan_create.rs), hence this command.
//!
//! The app plans each change (modules/recurring-expenses/services/
//! RecurringExpenseService.ts, using the tested Phase 1 recurrence module)
//! and sends the exact rows to write. This command re-checks the
//! structural rules itself, inside the transaction:
//!
//!   - the tables exist (migration 059) and the expense is live;
//!   - ownership: PERSONAL has no entity, BUSINESS a live one; the
//!     currency, category, sub-category and payment account are live;
//!     a newly chosen category is a top-level, active Expense category
//!     that fits the ownership, a sub-category belongs to it, and the
//!     payment account is in the expense's currency (a value saved
//!     earlier and left unchanged is kept as it is);
//!   - new cycles: each date is recomputed here from the schedule (the
//!     same calendar rules as the Phase 1 module), each amount is the
//!     expense's, and only cycles up to today + the reminder lead time,
//!     plus the next one, may be created;
//!   - a new amount reaches only UPCOMING open cycles (unpaid, no live
//!     link, from the first one due today or later); a new currency
//!     needs an explicit choice for the unpaid cycles (all of them, or
//!     only the upcoming ones) - cycles with a linked payment always keep
//!     the currency their payments are in;
//!   - new cycles: contiguous sequences after every recorded one, strictly
//!     increasing scheduled dates after the last kept cycle, none after the
//!     end date, in the expense's currency - so a cycle can never be
//!     created twice; a generation plan made from an out-of-date view is
//!     answered `stale` and writes nothing;
//!   - history is never rewritten: a schedule change supersedes only open
//!     cycles (no live link) from the chosen one on - superseded rows are
//!     kept - and refuses while a cycle in that range has a live payment;
//!     scheduled_due_date is never changed (only due_date, one cycle at a
//!     time);
//!   - linking: only a live Expense transaction, booked in the cycle's
//!     currency, not already recorded against a loan (EMI payment / EMI
//!     schedule / overdraft / disbursement / loan expense), and not linked
//!     anywhere else; unlinking keeps the link row (unlinked_at);
//!   - `transactions` is only ever READ here - no statement writes to it.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Pool, Row, Sqlite, Transaction};
use tauri::{AppHandle, Manager};
use tauri_plugin_sql::{DbInstances, DbPool};

const DB_KEY: &str = "sqlite:financeos.db";
pub const REFUSED: &str = "RECURRING_EXPENSE_REFUSED: ";
const AUDIT_ENTITY: &str = "RECURRING_EXPENSE";

// --- request ---

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseFields {
    pub name: String,
    pub description: Option<String>,
    pub category_id: Option<String>,
    pub subcategory_id: Option<String>,
    pub expected_amount: f64,
    pub currency_id: String,
    pub finance_type: String,
    pub business_entity_id: Option<String>,
    pub payment_account_id: Option<String>,
    pub notes: Option<String>,
    pub reminder_enabled: bool,
    pub reminder_days_before: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleFields {
    pub frequency: String,
    pub interval_unit: String,
    pub interval_value: i64,
    pub schedule_anchor_date: String,
    pub schedule_anchor_sequence: i64,
    pub schedule_anchor_day: Option<i64>,
    pub end_date: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewOccurrence {
    pub id: String,
    pub sequence: i64,
    pub scheduled_due_date: String,
    pub expected_amount: f64,
    pub currency_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateExpense {
    pub expense_id: String,
    pub fields: ExpenseFields,
    pub first_due_date: String,
    pub schedule: ScheduleFields,
    pub occurrences: Vec<NewOccurrence>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateExpense {
    pub expense_id: String,
    pub fields: ExpenseFields,
    pub apply_to_open_from_sequence: Option<i64>,
    /// Required when the currency changes while unpaid cycles with no
    /// linked payment exist: "ALL_OPEN" moves every one of them to the new
    /// currency (at the new amount), "UPCOMING_ONLY" only the upcoming ones
    /// - overdue ones then stay owed in the old currency.
    #[serde(default)]
    pub currency_change: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateOccurrences {
    pub expense_id: String,
    pub expected_last_sequence: Option<i64>,
    pub occurrences: Vec<NewOccurrence>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSchedule {
    pub expense_id: String,
    pub from_sequence: i64,
    pub schedule: ScheduleFields,
    pub expected_amount: Option<f64>,
    pub occurrences: Vec<NewOccurrence>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pause {
    pub expense_id: String,
    pub paused_at: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resume {
    pub expense_id: String,
    pub schedule: ScheduleFields,
    pub occurrences: Vec<NewOccurrence>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseRef {
    pub expense_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOccurrence {
    pub occurrence_id: String,
    pub due_date: Option<String>,
    pub expected_amount: Option<f64>,
    #[serde(default)]
    pub update_notes: bool,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceRef {
    pub occurrence_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkTransaction {
    pub link_id: String,
    pub occurrence_id: String,
    pub transaction_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlinkTransaction {
    pub link_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RecurringExpenseRequest {
    CreateExpense(CreateExpense),
    UpdateExpense(UpdateExpense),
    GenerateOccurrences(GenerateOccurrences),
    ChangeSchedule(ChangeSchedule),
    Pause(Pause),
    Resume(Resume),
    Complete(ExpenseRef),
    Discontinue(ExpenseRef),
    DeleteExpense(ExpenseRef),
    UpdateOccurrence(UpdateOccurrence),
    SkipOccurrence(OccurrenceRef),
    UnskipOccurrence(OccurrenceRef),
    LinkTransaction(LinkTransaction),
    UnlinkTransaction(UnlinkTransaction),
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeOutcome {
    pub inserted_occurrences: i64,
    pub superseded_occurrences: i64,
    pub stale: bool,
}

// --- small helpers ---

fn refused(message: impl Into<String>) -> sqlx::Error {
    sqlx::Error::Protocol(format!("{REFUSED}{}", message.into()))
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

const MAX_NAME_LENGTH: usize = 120;
const MAX_AMOUNT: f64 = 1_000_000_000_000.0;
/// The most cycles one plan creates: the Phase 1 limit (500) plus the next one.
const MAX_NEW_CYCLES: usize = 501;
const MIN_YEAR: i64 = 1000;
const MAX_YEAR: i64 = 9999;

fn is_iso_date(value: &str) -> bool {
    value.len() == 10
        && chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map(|date| date.format("%Y-%m-%d").to_string() == value)
            .unwrap_or(false)
}

fn is_positive_amount(value: f64) -> bool {
    value.is_finite() && value > 0.0
}

fn present(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

fn last_day_of_month(date: &str) -> u32 {
    use chrono::Datelike;
    let parsed = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").expect("checked date");
    let (year, month) = if parsed.month() == 12 { (parsed.year() + 1, 1) } else { (parsed.year(), parsed.month() + 1) };
    chrono::NaiveDate::from_ymd_opt(year, month, 1).and_then(|d| d.pred_opt()).map(|d| d.day()).expect("valid month")
}

fn parse_date(value: &str) -> Option<chrono::NaiveDate> {
    chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()
}

fn in_range(date: chrono::NaiveDate) -> Option<String> {
    use chrono::Datelike;
    let year = i64::from(date.year());
    (MIN_YEAR..=MAX_YEAR).contains(&year).then(|| date.format("%Y-%m-%d").to_string())
}

fn days_in_month(year: i32, month: u32) -> u32 {
    use chrono::Datelike;
    let (next_year, next_month) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
    chrono::NaiveDate::from_ymd_opt(next_year, next_month, 1).and_then(|d| d.pred_opt()).map(|d| d.day()).unwrap_or(28)
}

/// `date` moved by `days`; None outside years 1000-9999 (as recurrence.ts addDays).
fn add_days(date: &str, days: i64) -> Option<String> {
    let parsed = parse_date(date)?;
    in_range(parsed.checked_add_signed(chrono::Duration::try_days(days)?)?)
}

/// `months` calendar months on, on `day` clamped to the month's last day
/// (as recurrence.ts addMonthsClamped); None outside years 1000-9999.
fn add_months_clamped(date: &str, months: i64, day: u32) -> Option<String> {
    use chrono::Datelike;
    let parsed = parse_date(date)?;
    let index = i64::from(parsed.year()).checked_mul(12)?.checked_add(i64::from(parsed.month()) - 1)?.checked_add(months)?;
    let year = index.div_euclid(12);
    let month = (index.rem_euclid(12) + 1) as u32;
    if !(MIN_YEAR..=MAX_YEAR).contains(&year) {
        return None;
    }
    let year = year as i32;
    in_range(chrono::NaiveDate::from_ymd_opt(year, month, day.min(days_in_month(year, month)))?)
}

/// The recurrence of a schedule, as recurrence.ts reads it.
struct ScheduleView<'a> {
    unit: &'a str,
    value: i64,
    anchor_date: &'a str,
    anchor_sequence: i64,
    anchor_day: Option<i64>,
}

impl<'a> ScheduleView<'a> {
    fn of_fields(s: &'a ScheduleFields) -> Self {
        ScheduleView {
            unit: &s.interval_unit,
            value: s.interval_value,
            anchor_date: &s.schedule_anchor_date,
            anchor_sequence: s.schedule_anchor_sequence,
            anchor_day: s.schedule_anchor_day,
        }
    }

    fn of_expense(e: &'a ExpenseState) -> Self {
        ScheduleView {
            unit: &e.interval_unit,
            value: e.interval_value,
            anchor_date: &e.anchor_date,
            anchor_sequence: e.anchor_sequence,
            anchor_day: e.anchor_day,
        }
    }

    /// The scheduled date of cycle `sequence` (recurrence.ts dateAtStep),
    /// ignoring the end date; None before the anchor or beyond year 9999.
    fn date_of(&self, sequence: i64) -> Option<String> {
        let steps = sequence.checked_sub(self.anchor_sequence)?;
        if steps < 0 {
            return None;
        }
        let amount = steps.checked_mul(self.value)?;
        let day = || -> Option<u32> {
            match self.anchor_day {
                Some(day) => u32::try_from(day).ok(),
                None => self.anchor_date.get(8..10)?.parse().ok(),
            }
        };
        match self.unit {
            "DAY" => add_days(self.anchor_date, amount),
            "WEEK" => add_days(self.anchor_date, amount.checked_mul(7)?),
            "MONTH" => add_months_clamped(self.anchor_date, amount, day()?),
            "YEAR" => add_months_clamped(self.anchor_date, amount.checked_mul(12)?, day()?),
            _ => None,
        }
    }
}

/// How far ahead cycles are created: the reminder lead time when reminders
/// are on (RecurringExpenseService.generationLeadDays), else 0.
fn lead_days(reminder_enabled: bool, reminder_days_before: Option<i64>) -> i64 {
    if reminder_enabled { reminder_days_before.unwrap_or(0) } else { 0 }
}

/// today + lead days: cycles due on or before it may be created (plus the next one).
fn horizon(today: &str, lead: i64) -> String {
    add_days(today, lead).unwrap_or_else(|| format!("{MAX_YEAR}-12-31"))
}

fn interval_ok(frequency: &str, unit: &str, value: i64) -> bool {
    match frequency {
        "MONTHLY" => unit == "MONTH" && value == 1,
        "QUARTERLY" => unit == "MONTH" && value == 3,
        "HALF_YEARLY" => unit == "MONTH" && value == 6,
        "YEARLY" => unit == "YEAR" && value == 1,
        "CUSTOM" => match unit {
            "DAY" => (1..=18_250).contains(&value),
            "WEEK" => (1..=2_600).contains(&value),
            "MONTH" => (1..=600).contains(&value),
            "YEAR" => (1..=50).contains(&value),
            _ => false,
        },
        _ => false,
    }
}

// --- loading ---

#[derive(Debug, Clone)]
struct ExpenseState {
    status: String,
    currency_id: String,
    expected_amount: f64,
    frequency: String,
    interval_unit: String,
    interval_value: i64,
    anchor_date: String,
    anchor_sequence: i64,
    anchor_day: Option<i64>,
    end_date: Option<String>,
    paused_at: Option<String>,
    reminder_enabled: bool,
    reminder_days_before: Option<i64>,
    deleted: bool,
}

impl ExpenseState {
    fn schedule_json(&self) -> Value {
        json!({
            "frequency": self.frequency,
            "intervalUnit": self.interval_unit,
            "intervalValue": self.interval_value,
            "scheduleAnchorDate": self.anchor_date,
            "scheduleAnchorSequence": self.anchor_sequence,
            "scheduleAnchorDay": self.anchor_day,
            "endDate": self.end_date,
        })
    }
}

async fn tables_exist(tx: &mut Transaction<'_, Sqlite>) -> Result<bool, sqlx::Error> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN \
         ('recurring_expenses', 'recurring_expense_occurrences', 'recurring_expense_payment_links')",
    )
    .fetch_one(&mut **tx)
    .await?;
    Ok(count == 3)
}

async fn load_expense(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<Option<ExpenseState>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT status, currency_id, CAST(expected_amount AS REAL) AS expected_amount, frequency, interval_unit, \
         interval_value, schedule_anchor_date, schedule_anchor_sequence, schedule_anchor_day, end_date, paused_at, \
         reminder_enabled, reminder_days_before, deleted_at \
         FROM recurring_expenses WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;

    Ok(row.map(|r| ExpenseState {
        status: r.get("status"),
        currency_id: r.get("currency_id"),
        expected_amount: r.get("expected_amount"),
        frequency: r.get("frequency"),
        interval_unit: r.get("interval_unit"),
        interval_value: r.get("interval_value"),
        anchor_date: r.get("schedule_anchor_date"),
        anchor_sequence: r.get("schedule_anchor_sequence"),
        anchor_day: r.get("schedule_anchor_day"),
        end_date: r.get("end_date"),
        paused_at: r.get("paused_at"),
        reminder_enabled: r.get::<i64, _>("reminder_enabled") != 0,
        reminder_days_before: r.get("reminder_days_before"),
        deleted: r.get::<Option<String>, _>("deleted_at").is_some(),
    }))
}

async fn live_expense(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<ExpenseState, sqlx::Error> {
    match load_expense(tx, id).await? {
        Some(expense) if !expense.deleted => Ok(expense),
        _ => Err(refused("This recurring expense no longer exists.")),
    }
}

async fn expense_fields_json(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<Value, sqlx::Error> {
    let r = sqlx::query(
        "SELECT name, description, category_id, subcategory_id, CAST(expected_amount AS REAL) AS expected_amount, currency_id, \
         finance_type, business_entity_id, payment_account_id, notes, reminder_enabled, reminder_days_before \
         FROM recurring_expenses WHERE id = ?",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;

    Ok(json!({
        "name": r.get::<String, _>("name"),
        "description": r.get::<Option<String>, _>("description"),
        "categoryId": r.get::<Option<String>, _>("category_id"),
        "subcategoryId": r.get::<Option<String>, _>("subcategory_id"),
        "expectedAmount": r.get::<f64, _>("expected_amount"),
        "currencyId": r.get::<String, _>("currency_id"),
        "financeType": r.get::<String, _>("finance_type"),
        "businessEntityId": r.get::<Option<String>, _>("business_entity_id"),
        "paymentAccountId": r.get::<Option<String>, _>("payment_account_id"),
        "notes": r.get::<Option<String>, _>("notes"),
        "reminderEnabled": r.get::<i64, _>("reminder_enabled") != 0,
        "reminderDaysBefore": r.get::<Option<i64>, _>("reminder_days_before"),
    }))
}

#[derive(Debug, Clone)]
struct OccurrenceState {
    expense_id: String,
    sequence: i64,
    due_date: String,
    expected_amount: f64,
    currency_id: String,
    resolution: Option<String>,
    notes: Option<String>,
}

async fn load_occurrence(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<OccurrenceState, sqlx::Error> {
    let row = sqlx::query(
        "SELECT recurring_expense_id, sequence, due_date, CAST(expected_amount AS REAL) AS expected_amount, currency_id, \
         resolution, notes FROM recurring_expense_occurrences WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(r) = row else {
        return Err(refused("This cycle no longer exists."));
    };

    Ok(OccurrenceState {
        expense_id: r.get("recurring_expense_id"),
        sequence: r.get("sequence"),
        due_date: r.get("due_date"),
        expected_amount: r.get("expected_amount"),
        currency_id: r.get("currency_id"),
        resolution: r.get("resolution"),
        notes: r.get("notes"),
    })
}

/// The highest sequence recorded for an expense (superseded rows included).
async fn max_sequence(tx: &mut Transaction<'_, Sqlite>, expense_id: &str) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar("SELECT MAX(sequence) FROM recurring_expense_occurrences WHERE recurring_expense_id = ?")
        .bind(expense_id)
        .fetch_one(&mut **tx)
        .await
}

/// The latest SCHEDULED date among the kept (not superseded) cycles below `before_sequence`.
async fn last_kept_scheduled_date(
    tx: &mut Transaction<'_, Sqlite>,
    expense_id: &str,
    before_sequence: i64,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT MAX(scheduled_due_date) FROM recurring_expense_occurrences \
         WHERE recurring_expense_id = ? AND sequence < ? AND (resolution IS NULL OR resolution <> 'SUPERSEDED')",
    )
    .bind(expense_id)
    .bind(before_sequence)
    .fetch_one(&mut **tx)
    .await
}

/// The lowest sequence from `from_sequence` on that has a live payment link.
async fn first_live_linked_from(
    tx: &mut Transaction<'_, Sqlite>,
    expense_id: &str,
    from_sequence: i64,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT MIN(o.sequence) FROM recurring_expense_occurrences o \
         JOIN recurring_expense_payment_links l ON l.occurrence_id = o.id AND l.unlinked_at IS NULL \
         WHERE o.recurring_expense_id = ? AND o.sequence >= ?",
    )
    .bind(expense_id)
    .bind(from_sequence)
    .fetch_one(&mut **tx)
    .await
}

/// The highest recorded cycle (superseded included): (sequence, scheduled date).
async fn last_recorded(tx: &mut Transaction<'_, Sqlite>, expense_id: &str) -> Result<Option<(i64, String)>, sqlx::Error> {
    let row = sqlx::query(
        "SELECT sequence, scheduled_due_date FROM recurring_expense_occurrences WHERE recurring_expense_id = ? \
         ORDER BY sequence DESC LIMIT 1",
    )
    .bind(expense_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|r| (r.get("sequence"), r.get("scheduled_due_date"))))
}

const OPEN_UNLINKED: &str = "resolution IS NULL AND NOT EXISTS (SELECT 1 FROM recurring_expense_payment_links l \
     WHERE l.occurrence_id = recurring_expense_occurrences.id AND l.unlinked_at IS NULL)";

/// The first UPCOMING cycle: open, no live link, due today or later - the
/// same rule as the app's planScheduleChange / upcomingOpenCycles.
async fn first_upcoming_sequence(tx: &mut Transaction<'_, Sqlite>, expense_id: &str, today: &str) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(&format!(
        "SELECT MIN(sequence) FROM recurring_expense_occurrences WHERE recurring_expense_id = ? AND due_date >= ? AND {OPEN_UNLINKED}"
    ))
    .bind(expense_id)
    .bind(today)
    .fetch_one(&mut **tx)
    .await
}

async fn open_unlinked_count(tx: &mut Transaction<'_, Sqlite>, expense_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM recurring_expense_occurrences WHERE recurring_expense_id = ? AND {OPEN_UNLINKED}"
    ))
    .bind(expense_id)
    .fetch_one(&mut **tx)
    .await
}

/// The definition as saved - values kept unchanged are not re-judged.
#[derive(Debug, Clone)]
struct StoredDefinition {
    category_id: Option<String>,
    subcategory_id: Option<String>,
    finance_type: String,
    business_entity_id: Option<String>,
    payment_account_id: Option<String>,
    currency_id: String,
}

async fn stored_definition(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<StoredDefinition, sqlx::Error> {
    let r = sqlx::query(
        "SELECT category_id, subcategory_id, finance_type, business_entity_id, payment_account_id, currency_id \
         FROM recurring_expenses WHERE id = ?",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(StoredDefinition {
        category_id: r.get("category_id"),
        subcategory_id: r.get("subcategory_id"),
        finance_type: r.get("finance_type"),
        business_entity_id: r.get("business_entity_id"),
        payment_account_id: r.get("payment_account_id"),
        currency_id: r.get("currency_id"),
    })
}

/// Why a category can't be chosen for this ownership, or None - the same
/// rule as the form's categoryFits (active Expense category, finance scope
/// covers the ownership, an entity-specific category only for its entity)
/// plus its place: top-level for a category, under `parent` for a sub-category.
async fn category_problem(
    tx: &mut Transaction<'_, Sqlite>,
    id: &str,
    finance_type: &str,
    entity: Option<&str>,
    parent: Option<&str>,
) -> Result<Option<&'static str>, sqlx::Error> {
    let r = sqlx::query(
        "SELECT parent_id, category_type, finance_scope, business_entity_id, is_active FROM categories WHERE id = ? AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(r) = r else {
        return Ok(Some("no longer exists"));
    };
    let parent_id: Option<String> = r.get("parent_id");
    if parent_id.as_deref() != parent {
        return Ok(Some(if parent.is_some() { "doesn't belong to the chosen category" } else { "is a sub-category, not a category" }));
    }
    if r.get::<String, _>("category_type") != "EXPENSE" {
        return Ok(Some("is not an Expense category"));
    }
    if r.get::<i64, _>("is_active") == 0 {
        return Ok(Some("is inactive"));
    }
    let scope: String = r.get("finance_scope");
    let fits_scope = scope == "BOTH" || scope == finance_type;
    if !fits_scope {
        return Ok(Some(if finance_type == "BUSINESS" { "is not available for Business" } else { "is not available for Personal" }));
    }
    if finance_type == "BUSINESS" {
        let owner: Option<String> = r.get("business_entity_id");
        if let (Some(owner), Some(entity)) = (owner.as_deref(), entity) {
            if owner != entity {
                return Ok(Some("belongs to another Business Entity"));
            }
        }
    }
    Ok(None)
}

async fn live_link_count_for_occurrence(tx: &mut Transaction<'_, Sqlite>, occurrence_id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT COUNT(*) FROM recurring_expense_payment_links WHERE occurrence_id = ? AND unlinked_at IS NULL")
        .bind(occurrence_id)
        .fetch_one(&mut **tx)
        .await
}

async fn exists_live(tx: &mut Transaction<'_, Sqlite>, table: &str, id: &str) -> Result<bool, sqlx::Error> {
    // `table` is always one of this module's literals, never user input.
    let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE id = ? AND deleted_at IS NULL"))
        .bind(id)
        .fetch_one(&mut **tx)
        .await?;
    Ok(count > 0)
}

// --- validation ---

async fn check_fields(
    tx: &mut Transaction<'_, Sqlite>,
    fields: &ExpenseFields,
    stored: Option<&StoredDefinition>,
) -> Result<(), sqlx::Error> {
    if fields.name.trim().is_empty() {
        return Err(refused("Enter a name."));
    }
    if fields.name.trim().chars().count() > MAX_NAME_LENGTH {
        return Err(refused(format!("Keep the name under {MAX_NAME_LENGTH} characters.")));
    }
    if !is_positive_amount(fields.expected_amount) {
        return Err(refused("The expected amount must be greater than zero."));
    }
    if fields.expected_amount >= MAX_AMOUNT {
        return Err(refused("The amount is too large."));
    }
    if !exists_live(tx, "currencies", &fields.currency_id).await? {
        return Err(refused("Choose a currency that exists."));
    }

    match fields.finance_type.as_str() {
        "PERSONAL" => {
            if present(&fields.business_entity_id).is_some() {
                return Err(refused("A Personal expense can't have a Business Entity."));
            }
        }
        "BUSINESS" => match present(&fields.business_entity_id) {
            None => return Err(refused("A Business expense needs a Business Entity.")),
            Some(entity) => {
                if !exists_live(tx, "business_entities", entity).await? {
                    return Err(refused("The Business Entity no longer exists."));
                }
            }
        },
        _ => return Err(refused("Choose Personal or Business.")),
    }

    if let Some(category) = present(&fields.category_id) {
        if !exists_live(tx, "categories", category).await? {
            return Err(refused("The category no longer exists."));
        }
    }
    if let Some(subcategory) = present(&fields.subcategory_id) {
        if present(&fields.category_id).is_none() {
            return Err(refused("Choose a category before a sub-category."));
        }
        if !exists_live(tx, "categories", subcategory).await? {
            return Err(refused("The sub-category no longer exists."));
        }
    }
    if let Some(account) = present(&fields.payment_account_id) {
        if !exists_live(tx, "accounts", account).await? {
            return Err(refused("The payment account no longer exists."));
        }
    }

    // Ownership compatibility - judged for a newly chosen value, or when the
    // ownership itself changes; a value saved earlier and kept as it is
    // (e.g. a category deactivated since) is left alone.
    let entity = present(&fields.business_entity_id);
    let same_ownership = stored.is_some_and(|s| s.finance_type == fields.finance_type && s.business_entity_id.as_deref() == entity);
    let category = present(&fields.category_id);
    let subcategory = present(&fields.subcategory_id);
    let kept_category = same_ownership && stored.is_some_and(|s| s.category_id.as_deref() == category);
    let kept_subcategory = kept_category && stored.is_some_and(|s| s.subcategory_id.as_deref() == subcategory);

    if let Some(category) = category {
        if !kept_category {
            if let Some(problem) = category_problem(tx, category, &fields.finance_type, entity, None).await? {
                return Err(refused(format!("The category {problem}.")));
            }
        }
        if let Some(subcategory) = subcategory {
            if !kept_subcategory {
                if let Some(problem) = category_problem(tx, subcategory, &fields.finance_type, entity, Some(category)).await? {
                    return Err(refused(format!("The sub-category {problem}.")));
                }
            }
        }
    }

    if let Some(account) = present(&fields.payment_account_id) {
        let kept = stored.is_some_and(|s| s.payment_account_id.as_deref() == Some(account) && s.currency_id == fields.currency_id);
        if !kept {
            let currency: Option<String> = sqlx::query_scalar("SELECT currency_id FROM accounts WHERE id = ?")
                .bind(account)
                .fetch_one(&mut **tx)
                .await?;
            if currency.as_deref() != Some(fields.currency_id.as_str()) {
                return Err(refused("The payment account is in another currency."));
            }
        }
    }

    match (fields.reminder_enabled, fields.reminder_days_before) {
        (true, None) => return Err(refused("Choose when to be reminded.")),
        (_, Some(days)) if !(1..=365).contains(&days) => {
            return Err(refused("Remind between 1 and 365 days before the due date."))
        }
        _ => {}
    }

    Ok(())
}

fn check_schedule(schedule: &ScheduleFields) -> Result<(), sqlx::Error> {
    if !interval_ok(&schedule.frequency, &schedule.interval_unit, schedule.interval_value) {
        return Err(refused("The frequency and interval don't match."));
    }
    if !is_iso_date(&schedule.schedule_anchor_date) {
        return Err(refused("The due date is not a valid date."));
    }
    if schedule.schedule_anchor_sequence < 1 {
        return Err(refused("The cycle number must be at least 1."));
    }
    if let Some(day) = schedule.schedule_anchor_day {
        if !matches!(schedule.interval_unit.as_str(), "MONTH" | "YEAR") || !(1..=31).contains(&day) {
            return Err(refused("A day of month applies only to monthly or yearly intervals."));
        }
        let anchor_day: u32 = schedule.schedule_anchor_date[8..10].parse().unwrap_or(0);
        if anchor_day != (day as u32).min(last_day_of_month(&schedule.schedule_anchor_date)) {
            return Err(refused("The due date does not fall on the schedule's day of month."));
        }
    }
    if let Some(end) = &schedule.end_date {
        if !is_iso_date(end) {
            return Err(refused("The end date is not a valid date."));
        }
        if end.as_str() < schedule.schedule_anchor_date.as_str() {
            return Err(refused("The end date can't be before the first due date."));
        }
    }
    Ok(())
}

/// New cycles: contiguous from `start_sequence`, the first on `first_date`
/// when given, strictly increasing dates after `after_date`, none after the
/// end date, positive amounts, in `currency_id`.
#[allow(clippy::too_many_arguments)]
fn check_new_occurrences(
    occurrences: &[NewOccurrence],
    start_sequence: i64,
    first_date: Option<&str>,
    after_date: Option<&str>,
    end_date: Option<&str>,
    currency_id: &str,
    schedule: &ScheduleView,
    amount: f64,
    horizon: &str,
) -> Result<(), sqlx::Error> {
    let mut previous: Option<&str> = after_date;

    if occurrences.len() > MAX_NEW_CYCLES {
        return Err(refused(format!("At most {MAX_NEW_CYCLES} cycles can be created at once.")));
    }

    for (index, occurrence) in occurrences.iter().enumerate() {
        if occurrence.sequence != start_sequence + index as i64 {
            return Err(refused("The new cycles are out of order. Refresh and try again."));
        }
        if !is_iso_date(&occurrence.scheduled_due_date) {
            return Err(refused("A new cycle has an invalid due date."));
        }
        if index == 0 {
            if let Some(first) = first_date {
                if occurrence.scheduled_due_date != first {
                    return Err(refused("The first new cycle must fall on the schedule's due date."));
                }
            }
        }
        if let Some(prev) = previous {
            if occurrence.scheduled_due_date.as_str() <= prev {
                return Err(refused("The new cycles must come after the recorded ones, in date order."));
            }
        }
        if let Some(end) = end_date {
            if occurrence.scheduled_due_date.as_str() > end {
                return Err(refused("A new cycle falls after the end date."));
            }
        }
        if !is_positive_amount(occurrence.expected_amount) {
            return Err(refused("A new cycle needs an amount greater than zero."));
        }
        if schedule.date_of(occurrence.sequence).as_deref() != Some(occurrence.scheduled_due_date.as_str()) {
            return Err(refused("A new cycle's date doesn't follow the schedule. Refresh and try again."));
        }
        if occurrence.expected_amount != amount {
            return Err(refused("A new cycle must have the expense's expected amount."));
        }
        if occurrence.currency_id != currency_id {
            return Err(refused("A new cycle must be in the expense's currency."));
        }
        previous = Some(&occurrence.scheduled_due_date);
    }

    // Only cycles due by today + the reminder lead time, plus the next one.
    if let Some((_, all_but_last)) = occurrences.split_last() {
        if all_but_last.iter().any(|occurrence| occurrence.scheduled_due_date.as_str() > horizon) {
            return Err(refused("Cycles are created only up to the reminder window, plus the next one."));
        }
    }

    Ok(())
}

// --- writing ---

async fn insert_occurrences(
    tx: &mut Transaction<'_, Sqlite>,
    expense_id: &str,
    occurrences: &[NewOccurrence],
) -> Result<i64, sqlx::Error> {
    for occurrence in occurrences {
        sqlx::query(
            "INSERT INTO recurring_expense_occurrences \
             (id, recurring_expense_id, sequence, scheduled_due_date, due_date, expected_amount, currency_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&occurrence.id)
        .bind(expense_id)
        .bind(occurrence.sequence)
        .bind(&occurrence.scheduled_due_date)
        .bind(&occurrence.scheduled_due_date)
        .bind(occurrence.expected_amount)
        .bind(&occurrence.currency_id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(occurrences.len() as i64)
}

fn json_or_null(value: Value) -> Option<String> {
    if value.is_null() {
        None
    } else {
        Some(value.to_string())
    }
}

async fn audit(
    tx: &mut Transaction<'_, Sqlite>,
    expense_id: &str,
    action: &str,
    old_values: Value,
    new_values: Value,
    metadata: Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO audit_log (id, entity_type, entity_id, action, old_values, new_values, metadata) \
         VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?, ?)",
    )
    .bind(AUDIT_ENTITY)
    .bind(expense_id)
    .bind(action)
    .bind(json_or_null(old_values))
    .bind(json_or_null(new_values))
    .bind(json_or_null(metadata))
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn sequences(occurrences: &[NewOccurrence]) -> Value {
    json!(occurrences.iter().map(|o| json!({ "id": o.id, "sequence": o.sequence, "scheduledDueDate": o.scheduled_due_date })).collect::<Vec<_>>())
}

async fn write_schedule(
    tx: &mut Transaction<'_, Sqlite>,
    expense_id: &str,
    schedule: &ScheduleFields,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE recurring_expenses SET frequency = ?, interval_unit = ?, interval_value = ?, schedule_anchor_date = ?, \
         schedule_anchor_sequence = ?, schedule_anchor_day = ?, end_date = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
    .bind(&schedule.frequency)
    .bind(&schedule.interval_unit)
    .bind(schedule.interval_value)
    .bind(&schedule.schedule_anchor_date)
    .bind(schedule.schedule_anchor_sequence)
    .bind(schedule.schedule_anchor_day)
    .bind(&schedule.end_date)
    .bind(expense_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

// --- operations ---

async fn create_expense(
    tx: &mut Transaction<'_, Sqlite>,
    op: &CreateExpense,
    today: &str,
    fail_at: Option<&str>,
) -> Result<ChangeOutcome, sqlx::Error> {
    if load_expense(tx, &op.expense_id).await?.is_some() {
        return Err(refused("This recurring expense already exists."));
    }
    check_fields(tx, &op.fields, None).await?;
    check_schedule(&op.schedule)?;
    if !is_iso_date(&op.first_due_date)
        || op.schedule.schedule_anchor_date != op.first_due_date
        || op.schedule.schedule_anchor_sequence != 1
    {
        return Err(refused("A new schedule starts at its first due date."));
    }
    check_new_occurrences(
        &op.occurrences,
        1,
        Some(&op.first_due_date),
        None,
        op.schedule.end_date.as_deref(),
        &op.fields.currency_id,
        &ScheduleView::of_fields(&op.schedule),
        op.fields.expected_amount,
        &horizon(today, lead_days(op.fields.reminder_enabled, op.fields.reminder_days_before)),
    )?;

    let f = &op.fields;
    let s = &op.schedule;
    sqlx::query(
        "INSERT INTO recurring_expenses (id, name, description, category_id, subcategory_id, expected_amount, currency_id, \
         finance_type, business_entity_id, payment_account_id, notes, frequency, interval_unit, interval_value, first_due_date, \
         schedule_anchor_date, schedule_anchor_sequence, schedule_anchor_day, end_date, status, reminder_enabled, reminder_days_before) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)",
    )
    .bind(&op.expense_id)
    .bind(f.name.trim())
    .bind(present(&f.description))
    .bind(present(&f.category_id))
    .bind(present(&f.subcategory_id))
    .bind(f.expected_amount)
    .bind(&f.currency_id)
    .bind(&f.finance_type)
    .bind(present(&f.business_entity_id))
    .bind(present(&f.payment_account_id))
    .bind(present(&f.notes))
    .bind(&s.frequency)
    .bind(&s.interval_unit)
    .bind(s.interval_value)
    .bind(&op.first_due_date)
    .bind(&s.schedule_anchor_date)
    .bind(s.schedule_anchor_sequence)
    .bind(s.schedule_anchor_day)
    .bind(&s.end_date)
    .bind(i64::from(f.reminder_enabled))
    .bind(f.reminder_days_before)
    .execute(&mut **tx)
    .await?;

    fail_point(fail_at, "after_expense")?;
    let inserted = insert_occurrences(tx, &op.expense_id, &op.occurrences).await?;
    fail_point(fail_at, "after_occurrences")?;

    audit(
        tx,
        &op.expense_id,
        "CREATE",
        Value::Null,
        json!({ "fields": f, "schedule": s, "firstDueDate": op.first_due_date }),
        json!({ "occurrences": sequences(&op.occurrences) }),
    )
    .await?;

    Ok(ChangeOutcome { inserted_occurrences: inserted, ..Default::default() })
}

async fn update_expense(tx: &mut Transaction<'_, Sqlite>, op: &UpdateExpense, today: &str) -> Result<ChangeOutcome, sqlx::Error> {
    live_expense(tx, &op.expense_id).await?;
    let stored = stored_definition(tx, &op.expense_id).await?;
    check_fields(tx, &op.fields, Some(&stored)).await?;
    let before = expense_fields_json(tx, &op.expense_id).await?;

    let currency_changed = op.fields.currency_id != stored.currency_id;
    let first_upcoming = first_upcoming_sequence(tx, &op.expense_id, today).await?;

    if let Some(from) = op.apply_to_open_from_sequence {
        if currency_changed {
            return Err(refused("A new currency is applied through its own choice for the unpaid cycles. Refresh and try again."));
        }
        match first_upcoming {
            None => return Err(refused("There are no upcoming unpaid cycles to update. Refresh and try again.")),
            Some(first) if from < first => {
                return Err(refused("Only upcoming unpaid cycles can take a new amount - overdue and paid cycles keep theirs."))
            }
            _ => {}
        }
    }

    // Which unpaid cycles (open, no live link) move to a new currency.
    let currency_from: Option<i64> = if currency_changed {
        let open = open_unlinked_count(tx, &op.expense_id).await?;
        match op.currency_change.as_deref() {
            None if open > 0 => {
                return Err(refused(format!(
                    "Choose what happens to the {open} unpaid cycle{} of this expense before changing its currency.",
                    if open == 1 { "" } else { "s" }
                )))
            }
            None => None,
            Some("ALL_OPEN") => Some(1),
            // No upcoming cycle: nothing moves (overdue ones stay as owed).
            Some("UPCOMING_ONLY") => Some(first_upcoming.unwrap_or(i64::MAX)),
            Some(_) => return Err(refused("Unknown choice for the unpaid cycles.")),
        }
    } else {
        if op.currency_change.is_some() {
            return Err(refused("The currency hasn't changed. Refresh and try again."));
        }
        None
    };

    let f = &op.fields;
    sqlx::query(
        "UPDATE recurring_expenses SET name = ?, description = ?, category_id = ?, subcategory_id = ?, expected_amount = ?, \
         currency_id = ?, finance_type = ?, business_entity_id = ?, payment_account_id = ?, notes = ?, reminder_enabled = ?, \
         reminder_days_before = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
    .bind(f.name.trim())
    .bind(present(&f.description))
    .bind(present(&f.category_id))
    .bind(present(&f.subcategory_id))
    .bind(f.expected_amount)
    .bind(&f.currency_id)
    .bind(&f.finance_type)
    .bind(present(&f.business_entity_id))
    .bind(present(&f.payment_account_id))
    .bind(present(&f.notes))
    .bind(i64::from(f.reminder_enabled))
    .bind(f.reminder_days_before)
    .bind(&op.expense_id)
    .execute(&mut **tx)
    .await?;

    let mut updated_cycles = 0;
    if let Some(from) = op.apply_to_open_from_sequence.or(currency_from) {
        // Open cycles only: not resolved and no live payment. Paid, linked,
        // skipped and superseded cycles keep their recorded amount and
        // currency - an old amount is never re-read in a new currency: a
        // moved cycle takes the new amount with the new currency.
        updated_cycles = sqlx::query(&format!(
            "UPDATE recurring_expense_occurrences SET expected_amount = ?, currency_id = ?, updated_at = CURRENT_TIMESTAMP \
             WHERE recurring_expense_id = ? AND sequence >= ? AND {OPEN_UNLINKED}"
        ))
        .bind(f.expected_amount)
        .bind(&f.currency_id)
        .bind(&op.expense_id)
        .bind(from)
        .execute(&mut **tx)
        .await?
        .rows_affected() as i64;
    }

    let after = expense_fields_json(tx, &op.expense_id).await?;
    audit(
        tx,
        &op.expense_id,
        "UPDATE",
        before,
        after,
        json!({
            "applyToOpenFromSequence": op.apply_to_open_from_sequence,
            "currencyChange": op.currency_change,
            "updatedOpenCycles": updated_cycles,
        }),
    )
    .await?;

    Ok(ChangeOutcome::default())
}

async fn generate(tx: &mut Transaction<'_, Sqlite>, op: &GenerateOccurrences, today: &str) -> Result<ChangeOutcome, sqlx::Error> {
    let stale = ChangeOutcome { stale: true, ..Default::default() };

    let Some(expense) = load_expense(tx, &op.expense_id).await? else {
        return Ok(stale);
    };
    if expense.deleted || expense.status != "ACTIVE" {
        return Ok(stale);
    }
    let last = max_sequence(tx, &op.expense_id).await?;
    if last != op.expected_last_sequence {
        return Ok(stale);
    }
    if op.occurrences.is_empty() {
        return Ok(ChangeOutcome::default());
    }

    let start = (last.unwrap_or(0) + 1).max(expense.anchor_sequence);
    let after = last_kept_scheduled_date(tx, &op.expense_id, start).await?;
    let first = if start == expense.anchor_sequence { Some(expense.anchor_date.as_str()) } else { None };
    let horizon = horizon(today, lead_days(expense.reminder_enabled, expense.reminder_days_before));
    // As the planner: a cycle of this schedule already past the horizon
    // means nothing is due to be created yet.
    if let Some((sequence, date)) = last_recorded(tx, &op.expense_id).await? {
        if sequence >= expense.anchor_sequence && date > horizon {
            return Err(refused("No new cycle is due to be created yet. Refresh and try again."));
        }
    }
    check_new_occurrences(
        &op.occurrences,
        start,
        first,
        after.as_deref(),
        expense.end_date.as_deref(),
        &expense.currency_id,
        &ScheduleView::of_expense(&expense),
        expense.expected_amount,
        &horizon,
    )?;

    let inserted = insert_occurrences(tx, &op.expense_id, &op.occurrences).await?;
    audit(tx, &op.expense_id, "GENERATE", Value::Null, Value::Null, json!({ "occurrences": sequences(&op.occurrences) })).await?;

    Ok(ChangeOutcome { inserted_occurrences: inserted, ..Default::default() })
}

async fn change_schedule(
    tx: &mut Transaction<'_, Sqlite>,
    op: &ChangeSchedule,
    today: &str,
    fail_at: Option<&str>,
) -> Result<ChangeOutcome, sqlx::Error> {
    let expense = live_expense(tx, &op.expense_id).await?;
    if expense.status != "ACTIVE" {
        return Err(refused("Only an active expense can be rescheduled. Resume it first."));
    }
    check_schedule(&op.schedule)?;
    if let Some(amount) = op.expected_amount {
        if !is_positive_amount(amount) {
            return Err(refused("The expected amount must be greater than zero."));
        }
        if amount >= MAX_AMOUNT {
            return Err(refused("The amount is too large."));
        }
    }
    if op.from_sequence < 1 {
        return Err(refused("Choose the cycle to reschedule from."));
    }
    if let Some(linked) = first_live_linked_from(tx, &op.expense_id, op.from_sequence).await? {
        return Err(refused(format!(
            "Cycle {linked} has a linked payment. Unlink it first, or reschedule from a later cycle."
        )));
    }

    let last = max_sequence(tx, &op.expense_id).await?.unwrap_or(0);
    if op.from_sequence > last + 1 {
        return Err(refused("Choose a recorded cycle, or the next one, to reschedule from. Refresh and try again."));
    }
    if op.schedule.schedule_anchor_sequence != last + 1 {
        return Err(refused("The new schedule must continue after the recorded cycles. Refresh and try again."));
    }
    if let Some(kept) = last_kept_scheduled_date(tx, &op.expense_id, op.from_sequence).await? {
        if op.schedule.schedule_anchor_date.as_str() <= kept.as_str() {
            return Err(refused(format!("The new due date must be after {kept}, the last cycle that is kept.")));
        }
    }

    check_new_occurrences(
        &op.occurrences,
        op.schedule.schedule_anchor_sequence,
        Some(&op.schedule.schedule_anchor_date),
        None,
        op.schedule.end_date.as_deref(),
        &expense.currency_id,
        &ScheduleView::of_fields(&op.schedule),
        op.expected_amount.unwrap_or(expense.expected_amount),
        &horizon(today, lead_days(expense.reminder_enabled, expense.reminder_days_before)),
    )?;

    let superseded = sqlx::query(
        "UPDATE recurring_expense_occurrences SET resolution = 'SUPERSEDED', resolved_at = CURRENT_TIMESTAMP, \
         updated_at = CURRENT_TIMESTAMP WHERE recurring_expense_id = ? AND sequence >= ? \
         AND (resolution IS NULL OR resolution = 'SKIPPED')",
    )
    .bind(&op.expense_id)
    .bind(op.from_sequence)
    .execute(&mut **tx)
    .await?
    .rows_affected() as i64;

    fail_point(fail_at, "after_supersede")?;

    write_schedule(tx, &op.expense_id, &op.schedule).await?;
    if let Some(amount) = op.expected_amount {
        sqlx::query("UPDATE recurring_expenses SET expected_amount = ? WHERE id = ?")
            .bind(amount)
            .bind(&op.expense_id)
            .execute(&mut **tx)
            .await?;
    }

    let inserted = insert_occurrences(tx, &op.expense_id, &op.occurrences).await?;
    fail_point(fail_at, "after_occurrences")?;

    audit(
        tx,
        &op.expense_id,
        "CHANGE_SCHEDULE",
        json!({ "schedule": expense.schedule_json(), "expectedAmount": expense.expected_amount }),
        json!({ "schedule": op.schedule, "expectedAmount": op.expected_amount.unwrap_or(expense.expected_amount) }),
        json!({ "fromSequence": op.from_sequence, "supersededCycles": superseded, "occurrences": sequences(&op.occurrences) }),
    )
    .await?;

    Ok(ChangeOutcome { inserted_occurrences: inserted, superseded_occurrences: superseded, stale: false })
}

async fn pause(tx: &mut Transaction<'_, Sqlite>, op: &Pause) -> Result<ChangeOutcome, sqlx::Error> {
    let expense = live_expense(tx, &op.expense_id).await?;
    if expense.status != "ACTIVE" {
        return Err(refused("Only an active expense can be paused."));
    }
    if !is_iso_date(&op.paused_at) {
        return Err(refused("The pause date is not a valid date."));
    }
    sqlx::query("UPDATE recurring_expenses SET status = 'PAUSED', paused_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(&op.paused_at)
        .bind(&op.expense_id)
        .execute(&mut **tx)
        .await?;
    audit(tx, &op.expense_id, "PAUSE", json!({ "status": expense.status }), json!({ "status": "PAUSED", "pausedAt": op.paused_at }), Value::Null).await?;
    Ok(ChangeOutcome::default())
}

async fn resume(tx: &mut Transaction<'_, Sqlite>, op: &Resume, today: &str) -> Result<ChangeOutcome, sqlx::Error> {
    let expense = live_expense(tx, &op.expense_id).await?;
    match expense.status.as_str() {
        "PAUSED" => {}
        "ACTIVE" => return Err(refused("This expense is already active.")),
        _ => return Err(refused("This expense has ended and can't be resumed.")),
    }
    check_schedule(&op.schedule)?;
    let s = &op.schedule;
    if s.frequency != expense.frequency || s.interval_unit != expense.interval_unit || s.interval_value != expense.interval_value || s.end_date != expense.end_date {
        return Err(refused("Resuming keeps the recurrence and end date. Change the schedule separately."));
    }
    let last = max_sequence(tx, &op.expense_id).await?.unwrap_or(0);
    if s.schedule_anchor_sequence != (last + 1).max(expense.anchor_sequence) {
        return Err(refused("The resumed schedule must continue after the recorded cycles. Refresh and try again."));
    }
    if let Some(kept) = last_kept_scheduled_date(tx, &op.expense_id, s.schedule_anchor_sequence).await? {
        if s.schedule_anchor_date.as_str() <= kept.as_str() {
            return Err(refused(format!("The next due date must be after {kept}, the last recorded cycle.")));
        }
    }

    sqlx::query("UPDATE recurring_expenses SET status = 'ACTIVE', paused_at = NULL WHERE id = ?")
        .bind(&op.expense_id)
        .execute(&mut **tx)
        .await?;
    write_schedule(tx, &op.expense_id, s).await?;

    check_new_occurrences(
        &op.occurrences,
        s.schedule_anchor_sequence,
        Some(&s.schedule_anchor_date),
        None,
        s.end_date.as_deref(),
        &expense.currency_id,
        &ScheduleView::of_fields(s),
        expense.expected_amount,
        &horizon(today, lead_days(expense.reminder_enabled, expense.reminder_days_before)),
    )?;
    let inserted = insert_occurrences(tx, &op.expense_id, &op.occurrences).await?;

    audit(
        tx,
        &op.expense_id,
        "RESUME",
        json!({ "status": expense.status, "pausedAt": expense.paused_at, "schedule": expense.schedule_json() }),
        json!({ "status": "ACTIVE", "schedule": s }),
        json!({ "occurrences": sequences(&op.occurrences) }),
    )
    .await?;

    Ok(ChangeOutcome { inserted_occurrences: inserted, ..Default::default() })
}

async fn finish(tx: &mut Transaction<'_, Sqlite>, op: &ExpenseRef, status: &str, today: &str) -> Result<ChangeOutcome, sqlx::Error> {
    let expense = live_expense(tx, &op.expense_id).await?;
    if !matches!(expense.status.as_str(), "ACTIVE" | "PAUSED") {
        return Err(refused("This expense has already ended."));
    }

    // Future open cycles no longer apply. Past cycles - paid or overdue -
    // stay exactly as they are.
    let superseded = sqlx::query(
        "UPDATE recurring_expense_occurrences SET resolution = 'SUPERSEDED', resolved_at = CURRENT_TIMESTAMP, \
         updated_at = CURRENT_TIMESTAMP WHERE recurring_expense_id = ? AND resolution IS NULL AND due_date > ? \
         AND NOT EXISTS (SELECT 1 FROM recurring_expense_payment_links l \
                         WHERE l.occurrence_id = recurring_expense_occurrences.id AND l.unlinked_at IS NULL)",
    )
    .bind(&op.expense_id)
    .bind(today)
    .execute(&mut **tx)
    .await?
    .rows_affected() as i64;

    sqlx::query("UPDATE recurring_expenses SET status = ?, paused_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(status)
        .bind(&op.expense_id)
        .execute(&mut **tx)
        .await?;

    audit(
        tx,
        &op.expense_id,
        status,
        json!({ "status": expense.status }),
        json!({ "status": status }),
        json!({ "supersededFutureCycles": superseded, "today": today }),
    )
    .await?;

    Ok(ChangeOutcome { superseded_occurrences: superseded, ..Default::default() })
}

async fn delete_expense(tx: &mut Transaction<'_, Sqlite>, op: &ExpenseRef) -> Result<ChangeOutcome, sqlx::Error> {
    live_expense(tx, &op.expense_id).await?;
    let live_links: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM recurring_expense_payment_links WHERE recurring_expense_id = ? AND unlinked_at IS NULL",
    )
    .bind(&op.expense_id)
    .fetch_one(&mut **tx)
    .await?;
    if live_links > 0 {
        return Err(refused("This expense has linked payments. Unlink them first, or Discontinue it instead."));
    }
    sqlx::query("UPDATE recurring_expenses SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
        .bind(&op.expense_id)
        .execute(&mut **tx)
        .await?;
    audit(tx, &op.expense_id, "DELETE", Value::Null, Value::Null, Value::Null).await?;
    Ok(ChangeOutcome::default())
}

async fn update_occurrence(tx: &mut Transaction<'_, Sqlite>, op: &UpdateOccurrence) -> Result<ChangeOutcome, sqlx::Error> {
    let occurrence = load_occurrence(tx, &op.occurrence_id).await?;
    live_expense(tx, &occurrence.expense_id).await?;
    if occurrence.resolution.as_deref() == Some("SUPERSEDED") {
        return Err(refused("This cycle was replaced by a schedule change."));
    }
    if op.due_date.is_none() && op.expected_amount.is_none() && !op.update_notes {
        return Err(refused("Nothing to change."));
    }
    if let Some(due) = &op.due_date {
        if !is_iso_date(due) {
            return Err(refused("Enter a valid due date."));
        }
    }
    if let Some(amount) = op.expected_amount {
        if !is_positive_amount(amount) {
            return Err(refused("The expected amount must be greater than zero."));
        }
    }

    let due_date = op.due_date.clone().unwrap_or_else(|| occurrence.due_date.clone());
    let amount = op.expected_amount.unwrap_or(occurrence.expected_amount);
    let notes = if op.update_notes { present(&op.notes).map(String::from) } else { occurrence.notes.clone() };

    // scheduled_due_date is deliberately not in this statement.
    sqlx::query(
        "UPDATE recurring_expense_occurrences SET due_date = ?, expected_amount = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    )
    .bind(&due_date)
    .bind(amount)
    .bind(&notes)
    .bind(&op.occurrence_id)
    .execute(&mut **tx)
    .await?;

    audit(
        tx,
        &occurrence.expense_id,
        "UPDATE_OCCURRENCE",
        json!({ "dueDate": occurrence.due_date, "expectedAmount": occurrence.expected_amount, "notes": occurrence.notes }),
        json!({ "dueDate": due_date, "expectedAmount": amount, "notes": notes }),
        json!({ "occurrenceId": op.occurrence_id, "sequence": occurrence.sequence }),
    )
    .await?;

    Ok(ChangeOutcome::default())
}

async fn set_skipped(tx: &mut Transaction<'_, Sqlite>, op: &OccurrenceRef, skip: bool) -> Result<ChangeOutcome, sqlx::Error> {
    let occurrence = load_occurrence(tx, &op.occurrence_id).await?;
    live_expense(tx, &occurrence.expense_id).await?;

    if skip {
        if occurrence.resolution.is_some() {
            return Err(refused("Only an open cycle can be skipped."));
        }
        if live_link_count_for_occurrence(tx, &op.occurrence_id).await? > 0 {
            return Err(refused("This cycle has a linked payment. Unlink it before skipping."));
        }
        sqlx::query(
            "UPDATE recurring_expense_occurrences SET resolution = 'SKIPPED', resolved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
        .bind(&op.occurrence_id)
        .execute(&mut **tx)
        .await?;
    } else {
        if occurrence.resolution.as_deref() != Some("SKIPPED") {
            return Err(refused("This cycle is not skipped."));
        }
        sqlx::query(
            "UPDATE recurring_expense_occurrences SET resolution = NULL, resolved_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
        .bind(&op.occurrence_id)
        .execute(&mut **tx)
        .await?;
    }

    audit(
        tx,
        &occurrence.expense_id,
        if skip { "SKIP" } else { "UNSKIP" },
        json!({ "resolution": occurrence.resolution }),
        json!({ "resolution": if skip { Some("SKIPPED") } else { None } }),
        json!({ "occurrenceId": op.occurrence_id, "sequence": occurrence.sequence }),
    )
    .await?;

    Ok(ChangeOutcome::default())
}

/// What else, if anything, already records this transaction as a loan movement.
async fn loan_association(tx: &mut Transaction<'_, Sqlite>, transaction_id: &str) -> Result<Option<&'static str>, sqlx::Error> {
    let checks: [(&str, &str); 5] = [
        ("loan_schedule_payments", "a loan EMI payment"),
        ("loan_payment_schedule", "a loan EMI payment"),
        ("overdraft_transaction_links", "an overdraft transaction"),
        ("loan_disbursements", "a loan disbursement"),
        ("loan_initial_expenses", "a loan expense"),
    ];
    for (table, label) in checks {
        let count: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE transaction_id = ?"))
            .bind(transaction_id)
            .fetch_one(&mut **tx)
            .await?;
        if count > 0 {
            return Ok(Some(label));
        }
    }
    Ok(None)
}

async fn link_transaction(tx: &mut Transaction<'_, Sqlite>, op: &LinkTransaction, fail_at: Option<&str>) -> Result<ChangeOutcome, sqlx::Error> {
    let occurrence = load_occurrence(tx, &op.occurrence_id).await?;
    live_expense(tx, &occurrence.expense_id).await?;
    match occurrence.resolution.as_deref() {
        Some("SUPERSEDED") => return Err(refused("This cycle was replaced by a schedule change.")),
        Some("SKIPPED") => return Err(refused("This cycle is skipped. Unskip it before linking a payment.")),
        _ => {}
    }

    let row = sqlx::query(
        "SELECT t.type, t.deleted_at, a.currency_id AS account_currency_id FROM transactions t \
         LEFT JOIN accounts a ON a.id = t.account_id WHERE t.id = ?",
    )
    .bind(&op.transaction_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Err(refused("The transaction no longer exists."));
    };
    if row.get::<Option<String>, _>("deleted_at").is_some() {
        return Err(refused("The transaction has been deleted."));
    }
    if row.get::<String, _>("type") != "expense" {
        return Err(refused("Only Expense transactions can pay a recurring expense."));
    }
    let account_currency: Option<String> = row.get("account_currency_id");
    if account_currency.as_deref() != Some(occurrence.currency_id.as_str()) {
        return Err(refused(format!(
            "The transaction is in {} but this cycle is in {}. Currencies are never converted.",
            account_currency.unwrap_or_else(|| "an unknown currency".to_string()),
            occurrence.currency_id
        )));
    }
    if let Some(kind) = loan_association(tx, &op.transaction_id).await? {
        return Err(refused(format!(
            "This transaction is already recorded as {kind} and can't also pay a recurring expense."
        )));
    }
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT occurrence_id FROM recurring_expense_payment_links WHERE transaction_id = ? AND unlinked_at IS NULL",
    )
    .bind(&op.transaction_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(linked_to) = existing {
        return Err(refused(if linked_to == op.occurrence_id {
            "This transaction is already linked to this cycle."
        } else {
            "This transaction already pays another recurring expense cycle. Unlink it there first."
        }));
    }

    sqlx::query(
        "INSERT INTO recurring_expense_payment_links (id, recurring_expense_id, occurrence_id, transaction_id) VALUES (?, ?, ?, ?)",
    )
    .bind(&op.link_id)
    .bind(&occurrence.expense_id)
    .bind(&op.occurrence_id)
    .bind(&op.transaction_id)
    .execute(&mut **tx)
    .await?;

    fail_point(fail_at, "after_link")?;

    audit(
        tx,
        &occurrence.expense_id,
        "LINK",
        Value::Null,
        Value::Null,
        json!({ "linkId": op.link_id, "occurrenceId": op.occurrence_id, "sequence": occurrence.sequence, "transactionId": op.transaction_id }),
    )
    .await?;

    Ok(ChangeOutcome::default())
}

async fn unlink_transaction(tx: &mut Transaction<'_, Sqlite>, op: &UnlinkTransaction, fail_at: Option<&str>) -> Result<ChangeOutcome, sqlx::Error> {
    let row = sqlx::query(
        "SELECT recurring_expense_id, occurrence_id, transaction_id, unlinked_at FROM recurring_expense_payment_links WHERE id = ?",
    )
    .bind(&op.link_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Err(refused("This payment link no longer exists."));
    };
    if row.get::<Option<String>, _>("unlinked_at").is_some() {
        return Err(refused("This payment is already unlinked."));
    }
    let expense_id: String = row.get("recurring_expense_id");

    sqlx::query(
        "UPDATE recurring_expense_payment_links SET unlinked_at = CURRENT_TIMESTAMP, unlink_reason = 'USER' WHERE id = ? AND unlinked_at IS NULL",
    )
    .bind(&op.link_id)
    .execute(&mut **tx)
    .await?;

    fail_point(fail_at, "after_unlink")?;

    audit(
        tx,
        &expense_id,
        "UNLINK",
        Value::Null,
        Value::Null,
        json!({
            "linkId": op.link_id,
            "occurrenceId": row.get::<String, _>("occurrence_id"),
            "transactionId": row.get::<String, _>("transaction_id"),
        }),
    )
    .await?;

    Ok(ChangeOutcome::default())
}

async fn apply(
    tx: &mut Transaction<'_, Sqlite>,
    request: &RecurringExpenseRequest,
    today: &str,
    fail_at: Option<&str>,
) -> Result<ChangeOutcome, sqlx::Error> {
    if !tables_exist(tx).await? {
        return Err(refused("Recurring Expenses are not set up in this database yet."));
    }

    let outcome = match request {
        RecurringExpenseRequest::CreateExpense(op) => create_expense(tx, op, today, fail_at).await?,
        RecurringExpenseRequest::UpdateExpense(op) => update_expense(tx, op, today).await?,
        RecurringExpenseRequest::GenerateOccurrences(op) => generate(tx, op, today).await?,
        RecurringExpenseRequest::ChangeSchedule(op) => change_schedule(tx, op, today, fail_at).await?,
        RecurringExpenseRequest::Pause(op) => pause(tx, op).await?,
        RecurringExpenseRequest::Resume(op) => resume(tx, op, today).await?,
        RecurringExpenseRequest::Complete(op) => finish(tx, op, "COMPLETED", today).await?,
        RecurringExpenseRequest::Discontinue(op) => finish(tx, op, "DISCONTINUED", today).await?,
        RecurringExpenseRequest::DeleteExpense(op) => delete_expense(tx, op).await?,
        RecurringExpenseRequest::UpdateOccurrence(op) => update_occurrence(tx, op).await?,
        RecurringExpenseRequest::SkipOccurrence(op) => set_skipped(tx, op, true).await?,
        RecurringExpenseRequest::UnskipOccurrence(op) => set_skipped(tx, op, false).await?,
        RecurringExpenseRequest::LinkTransaction(op) => link_transaction(tx, op, fail_at).await?,
        RecurringExpenseRequest::UnlinkTransaction(op) => unlink_transaction(tx, op, fail_at).await?,
    };

    fail_point(fail_at, "before_commit")?;
    Ok(outcome)
}

pub(crate) async fn apply_on(
    pool: &Pool<Sqlite>,
    request: &RecurringExpenseRequest,
    today: &str,
    fail_at: Option<&str>,
) -> Result<ChangeOutcome, sqlx::Error> {
    let mut tx = pool.begin().await?;

    match apply(&mut tx, request, today, fail_at).await {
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
pub async fn apply_recurring_expense_change_atomic(
    app: AppHandle,
    request: RecurringExpenseRequest,
) -> Result<ChangeOutcome, String> {
    let pool = sqlite_pool(&app).await?;

    apply_on(&pool, &request, &local_today(), None).await.map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "recurring_expenses_tests.rs"]
mod tests;
