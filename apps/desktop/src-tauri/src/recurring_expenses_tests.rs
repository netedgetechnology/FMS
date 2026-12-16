//! Tests for recurring_expenses.rs (Recurring Expenses Phase 2). Every test
//! builds its own in-memory scratch database - no app or live data is
//! touched. The recurring-expense tables come from migration 059 itself.

use super::*;
use sqlx::sqlite::SqlitePoolOptions;

const MIGRATION_059: &str = include_str!("../../src/core/database/migrations/059_recurring_expenses.ts");
const TODAY: &str = "2027-01-05";

fn migration_statements() -> Vec<String> {
    let start = MIGRATION_059.find("sql: `").unwrap() + "sql: `".len();
    let end = start + MIGRATION_059[start..].find('`').unwrap();
    MIGRATION_059[start..end].split(';').map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

/// The parts of the app schema the command reads, with the same columns
/// and foreign keys as the real migrations.
const BASE_SCHEMA: &[&str] = &[
    "CREATE TABLE currencies (id TEXT PRIMARY KEY, code TEXT, deleted_at TEXT)",
    "CREATE TABLE business_entities (id TEXT PRIMARY KEY, name TEXT, deleted_at TEXT)",
    r#"CREATE TABLE categories (
        id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL, category_type TEXT NOT NULL,
        finance_scope TEXT NOT NULL DEFAULT 'PERSONAL', business_entity_id TEXT, is_active INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT, FOREIGN KEY (parent_id) REFERENCES categories(id), FOREIGN KEY (business_entity_id) REFERENCES business_entities(id))"#,
    "CREATE TABLE accounts (id TEXT PRIMARY KEY, currency_id TEXT NOT NULL, deleted_at TEXT, FOREIGN KEY (currency_id) REFERENCES currencies(id))",
    r#"CREATE TABLE transactions (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, category_id TEXT, payee TEXT NOT NULL, type TEXT NOT NULL,
        amount REAL NOT NULL, transaction_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'CLEARED',
        refund_of_transaction_id TEXT REFERENCES transactions(id), notes TEXT,
        created_at TEXT NOT NULL DEFAULT '2027-01-01 00:00:00', updated_at TEXT NOT NULL DEFAULT '2027-01-01 00:00:00',
        deleted_at TEXT, FOREIGN KEY (account_id) REFERENCES accounts(id))"#,
    "CREATE TABLE loans (id TEXT PRIMARY KEY, deleted_at TEXT)",
    "CREATE TABLE loan_payment_schedule (id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, transaction_id TEXT, FOREIGN KEY (loan_id) REFERENCES loans(id), FOREIGN KEY (transaction_id) REFERENCES transactions(id))",
    "CREATE TABLE loan_schedule_payments (id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, schedule_id TEXT NOT NULL, transaction_id TEXT NOT NULL, FOREIGN KEY (transaction_id) REFERENCES transactions(id))",
    "CREATE TABLE overdraft_transaction_links (id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, transaction_id TEXT NOT NULL UNIQUE, FOREIGN KEY (transaction_id) REFERENCES transactions(id))",
    "CREATE TABLE loan_disbursements (id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, transaction_id TEXT, FOREIGN KEY (transaction_id) REFERENCES transactions(id))",
    "CREATE TABLE loan_initial_expenses (id TEXT PRIMARY KEY, loan_id TEXT NOT NULL, transaction_id TEXT, FOREIGN KEY (transaction_id) REFERENCES transactions(id))",
    r#"CREATE TABLE audit_log (
        id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT, action TEXT NOT NULL,
        old_values TEXT, new_values TEXT, metadata TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"#,
];

const SEED: &[&str] = &[
    "INSERT INTO currencies (id, code) VALUES ('INR', 'INR'), ('USD', 'USD')",
    "INSERT INTO business_entities (id, name) VALUES ('ent-a', 'Entity A')",
    "INSERT INTO business_entities (id, name, deleted_at) VALUES ('ent-gone', 'Gone', '2026-01-01')",
    "INSERT INTO categories (id, name, category_type, finance_scope) VALUES ('cat-ins', 'Insurance', 'EXPENSE', 'BOTH')",
    "INSERT INTO accounts (id, currency_id) VALUES ('acc-inr', 'INR'), ('acc-usd', 'USD')",
    "INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES \
        ('t-10k', 'acc-inr', 'Insurer', 'expense', 10000, '2027-01-08'), \
        ('t-15k', 'acc-inr', 'Insurer', 'expense', 15000, '2027-01-12'), \
        ('t-other', 'acc-inr', 'Insurer', 'expense', 5000, '2027-01-13'), \
        ('t-usd', 'acc-usd', 'Insurer', 'expense', 300, '2027-01-08'), \
        ('t-income', 'acc-inr', 'Employer', 'income', 25000, '2027-01-08'), \
        ('t-transfer', 'acc-inr', 'Self', 'transfer', 25000, '2027-01-08'), \
        ('t-emi', 'acc-inr', 'Bank', 'expense', 25000, '2027-01-08'), \
        ('t-emi-schedule', 'acc-inr', 'Bank', 'expense', 25000, '2027-01-08'), \
        ('t-od', 'acc-inr', 'Bank', 'expense', 25000, '2027-01-08'), \
        ('t-disb', 'acc-inr', 'Bank', 'expense', 25000, '2027-01-08'), \
        ('t-loan-exp', 'acc-inr', 'Bank', 'expense', 25000, '2027-01-08')",
    "INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date, deleted_at) VALUES \
        ('t-deleted', 'acc-inr', 'Insurer', 'expense', 25000, '2027-01-08', '2027-01-09')",
    "INSERT INTO loans (id) VALUES ('loan-1')",
    "INSERT INTO loan_schedule_payments (id, loan_id, schedule_id, transaction_id) VALUES ('lsp-1', 'loan-1', 'sch-1', 't-emi')",
    "INSERT INTO loan_payment_schedule (id, loan_id, transaction_id) VALUES ('sch-2', 'loan-1', 't-emi-schedule')",
    "INSERT INTO overdraft_transaction_links (id, loan_id, transaction_id) VALUES ('od-1', 'loan-1', 't-od')",
    "INSERT INTO loan_disbursements (id, loan_id, transaction_id) VALUES ('disb-1', 'loan-1', 't-disb')",
    "INSERT INTO loan_initial_expenses (id, loan_id, transaction_id) VALUES ('lie-1', 'loan-1', 't-loan-exp')",
];

async fn pool_with(migrate: bool) -> Pool<Sqlite> {
    let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
    sqlx::query("PRAGMA foreign_keys = ON").execute(&pool).await.unwrap();
    for statement in BASE_SCHEMA.iter().chain(SEED.iter()) {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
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

/// Every column of every transaction, as one string - to prove nothing changes.
async fn transactions_snapshot(pool: &Pool<Sqlite>) -> String {
    text(
        pool,
        "SELECT group_concat(id || '|' || account_id || '|' || ifnull(category_id,'') || '|' || payee || '|' || type || '|' || \
         amount || '|' || transaction_date || '|' || status || '|' || ifnull(refund_of_transaction_id,'') || '|' || \
         ifnull(notes,'') || '|' || created_at || '|' || updated_at || '|' || ifnull(deleted_at,''), ';') \
         FROM (SELECT * FROM transactions ORDER BY id)",
    )
    .await
    .unwrap()
}

async fn table_counts(pool: &Pool<Sqlite>) -> (i64, i64, i64, i64) {
    (
        count(pool, "SELECT COUNT(*) FROM recurring_expenses").await,
        count(pool, "SELECT COUNT(*) FROM recurring_expense_occurrences").await,
        count(pool, "SELECT COUNT(*) FROM recurring_expense_payment_links").await,
        count(pool, "SELECT COUNT(*) FROM audit_log").await,
    )
}

fn fields() -> ExpenseFields {
    ExpenseFields {
        name: "Medical Insurance".into(),
        description: None,
        category_id: Some("cat-ins".into()),
        subcategory_id: None,
        expected_amount: 25000.0,
        currency_id: "INR".into(),
        finance_type: "PERSONAL".into(),
        business_entity_id: None,
        payment_account_id: Some("acc-inr".into()),
        notes: None,
        reminder_enabled: true,
        reminder_days_before: Some(7),
    }
}

fn schedule(frequency: &str, unit: &str, value: i64, anchor: &str, sequence: i64) -> ScheduleFields {
    ScheduleFields {
        frequency: frequency.into(),
        interval_unit: unit.into(),
        interval_value: value,
        schedule_anchor_date: anchor.into(),
        schedule_anchor_sequence: sequence,
        schedule_anchor_day: None,
        end_date: None,
    }
}

fn occ(id: &str, sequence: i64, date: &str) -> NewOccurrence {
    NewOccurrence { id: id.into(), sequence, scheduled_due_date: date.into(), expected_amount: 25000.0, currency_id: "INR".into() }
}

fn create_yearly() -> RecurringExpenseRequest {
    RecurringExpenseRequest::CreateExpense(CreateExpense {
        expense_id: "re-1".into(),
        fields: fields(),
        first_due_date: "2027-01-15".into(),
        schedule: schedule("YEARLY", "YEAR", 1, "2027-01-15", 1),
        occurrences: vec![occ("occ-1", 1, "2027-01-15")],
    })
}

/// A monthly expense with three recorded cycles (10 Jan, 10 Feb, 10 Mar) -
/// exactly what the planner creates on TODAY with a 60-day reminder window
/// (through 6 Mar, plus the next cycle).
fn create_monthly() -> RecurringExpenseRequest {
    RecurringExpenseRequest::CreateExpense(CreateExpense {
        expense_id: "re-m".into(),
        fields: ExpenseFields { reminder_days_before: Some(60), ..fields() },
        first_due_date: "2027-01-10".into(),
        schedule: schedule("MONTHLY", "MONTH", 1, "2027-01-10", 1),
        occurrences: vec![occ("m-1", 1, "2027-01-10"), occ("m-2", 2, "2027-02-10"), occ("m-3", 3, "2027-03-10")],
    })
}

async fn run(pool: &Pool<Sqlite>, request: RecurringExpenseRequest) -> Result<ChangeOutcome, String> {
    apply_on(pool, &request, TODAY, None).await.map_err(|e| e.to_string())
}

async fn run_on(pool: &Pool<Sqlite>, request: RecurringExpenseRequest, today: &str) -> Result<ChangeOutcome, String> {
    apply_on(pool, &request, today, None).await.map_err(|e| e.to_string())
}

async fn run_failing(pool: &Pool<Sqlite>, request: RecurringExpenseRequest, step: &str) -> String {
    apply_on(pool, &request, TODAY, Some(step)).await.unwrap_err().to_string()
}

fn link(link_id: &str, occurrence_id: &str, transaction_id: &str) -> RecurringExpenseRequest {
    RecurringExpenseRequest::LinkTransaction(LinkTransaction {
        link_id: link_id.into(),
        occurrence_id: occurrence_id.into(),
        transaction_id: transaction_id.into(),
    })
}

fn unlink(link_id: &str) -> RecurringExpenseRequest {
    RecurringExpenseRequest::UnlinkTransaction(UnlinkTransaction { link_id: link_id.into() })
}

fn assert_refused(result: Result<ChangeOutcome, String>, message: &str) {
    let error = result.expect_err("expected a refusal");
    assert!(error.contains(REFUSED), "not a refusal: {error}");
    assert!(error.contains(message), "expected {message:?} in {error:?}");
}

// --- schema and request shape ---

#[tokio::test]
async fn foreign_keys_are_enforced_on_the_migrated_tables() {
    let pool = pool().await;
    assert_eq!(count(&pool, "PRAGMA foreign_keys").await, 1);
    run(&pool, create_yearly()).await.unwrap();

    let bogus = sqlx::query(
        "INSERT INTO recurring_expense_payment_links (id, recurring_expense_id, occurrence_id, transaction_id) VALUES ('x', 're-1', 'occ-1', 'no-such')",
    )
    .execute(&pool)
    .await;
    assert!(bogus.unwrap_err().to_string().contains("FOREIGN KEY"));
}

#[tokio::test]
async fn refuses_when_migration_059_is_missing() {
    let pool = pool_with(false).await;
    assert_refused(run(&pool, create_yearly()).await, "not set up");
}

#[test]
fn deserializes_the_typescript_request_shapes() {
    let parse = |value: serde_json::Value| serde_json::from_value::<RecurringExpenseRequest>(value).unwrap();

    let create = parse(json!({
        "kind": "CREATE_EXPENSE", "expenseId": "re-1", "firstDueDate": "2027-01-15",
        "fields": { "name": "X", "description": null, "categoryId": null, "subcategoryId": null, "expectedAmount": 25000,
                    "currencyId": "INR", "financeType": "PERSONAL", "businessEntityId": null, "paymentAccountId": null,
                    "notes": null, "reminderEnabled": true, "reminderDaysBefore": 7 },
        "schedule": { "frequency": "YEARLY", "intervalUnit": "YEAR", "intervalValue": 1, "scheduleAnchorDate": "2027-01-15",
                      "scheduleAnchorSequence": 1, "scheduleAnchorDay": null, "endDate": null },
        "occurrences": [{ "id": "o1", "sequence": 1, "scheduledDueDate": "2027-01-15", "expectedAmount": 25000, "currencyId": "INR" }]
    }));
    assert!(matches!(create, RecurringExpenseRequest::CreateExpense(ref op) if op.fields.expected_amount == 25000.0 && op.occurrences.len() == 1));

    assert!(matches!(parse(json!({ "kind": "GENERATE_OCCURRENCES", "expenseId": "re-1", "expectedLastSequence": null, "occurrences": [] })),
        RecurringExpenseRequest::GenerateOccurrences(ref op) if op.expected_last_sequence.is_none()));
    assert!(matches!(parse(json!({ "kind": "LINK_TRANSACTION", "linkId": "l", "occurrenceId": "o", "transactionId": "t" })),
        RecurringExpenseRequest::LinkTransaction(_)));
    assert!(matches!(parse(json!({ "kind": "UNLINK_TRANSACTION", "linkId": "l" })), RecurringExpenseRequest::UnlinkTransaction(_)));
    assert!(matches!(parse(json!({ "kind": "PAUSE", "expenseId": "e", "pausedAt": "2027-01-01" })), RecurringExpenseRequest::Pause(_)));
    assert!(matches!(parse(json!({ "kind": "COMPLETE", "expenseId": "e" })), RecurringExpenseRequest::Complete(_)));
    assert!(matches!(parse(json!({ "kind": "DISCONTINUE", "expenseId": "e" })), RecurringExpenseRequest::Discontinue(_)));
    assert!(matches!(parse(json!({ "kind": "DELETE_EXPENSE", "expenseId": "e" })), RecurringExpenseRequest::DeleteExpense(_)));
    assert!(matches!(parse(json!({ "kind": "SKIP_OCCURRENCE", "occurrenceId": "o" })), RecurringExpenseRequest::SkipOccurrence(_)));
    assert!(matches!(parse(json!({ "kind": "UNSKIP_OCCURRENCE", "occurrenceId": "o" })), RecurringExpenseRequest::UnskipOccurrence(_)));
    assert!(matches!(parse(json!({ "kind": "UPDATE_OCCURRENCE", "occurrenceId": "o", "dueDate": "2027-01-20", "expectedAmount": null, "updateNotes": false, "notes": null })),
        RecurringExpenseRequest::UpdateOccurrence(ref op) if op.due_date.as_deref() == Some("2027-01-20")));
    assert!(matches!(parse(json!({ "kind": "UPDATE_EXPENSE", "expenseId": "e", "applyToOpenFromSequence": 2,
        "fields": { "name": "X", "description": null, "categoryId": null, "subcategoryId": null, "expectedAmount": 1,
                    "currencyId": "INR", "financeType": "PERSONAL", "businessEntityId": null, "paymentAccountId": null,
                    "notes": null, "reminderEnabled": false, "reminderDaysBefore": null } })),
        RecurringExpenseRequest::UpdateExpense(ref op) if op.apply_to_open_from_sequence == Some(2)));
    let schedule_json = json!({ "frequency": "QUARTERLY", "intervalUnit": "MONTH", "intervalValue": 3, "scheduleAnchorDate": "2027-03-20",
                                "scheduleAnchorSequence": 4, "scheduleAnchorDay": 31, "endDate": "2030-01-01" });
    assert!(matches!(parse(json!({ "kind": "CHANGE_SCHEDULE", "expenseId": "e", "fromSequence": 2, "expectedAmount": 30000,
        "schedule": schedule_json.clone(), "occurrences": [] })),
        RecurringExpenseRequest::ChangeSchedule(ref op) if op.schedule.schedule_anchor_day == Some(31)));
    assert!(matches!(parse(json!({ "kind": "RESUME", "expenseId": "e", "schedule": schedule_json, "occurrences": [] })),
        RecurringExpenseRequest::Resume(_)));
}

#[test]
fn serializes_the_outcome_in_camel_case() {
    let value = serde_json::to_value(ChangeOutcome { inserted_occurrences: 2, superseded_occurrences: 1, stale: false }).unwrap();
    assert_eq!(value, json!({ "insertedOccurrences": 2, "supersededOccurrences": 1, "stale": false }));
}

// --- create ---

#[tokio::test]
async fn creates_the_expense_its_cycles_and_one_audit_entry() {
    let pool = pool().await;
    let before = transactions_snapshot(&pool).await;

    let outcome = run(&pool, create_yearly()).await.unwrap();

    assert_eq!(outcome.inserted_occurrences, 1);
    assert_eq!(table_counts(&pool).await, (1, 1, 0, 1));
    assert_eq!(text(&pool, "SELECT status FROM recurring_expenses").await.as_deref(), Some("ACTIVE"));
    assert_eq!(
        text(&pool, "SELECT scheduled_due_date || '/' || due_date FROM recurring_expense_occurrences").await.as_deref(),
        Some("2027-01-15/2027-01-15")
    );
    assert_eq!(text(&pool, "SELECT action || ':' || entity_type FROM audit_log").await.as_deref(), Some("CREATE:RECURRING_EXPENSE"));
    assert_eq!(transactions_snapshot(&pool).await, before);
}

#[tokio::test]
async fn refuses_invalid_creates_and_writes_nothing() {
    let cases: Vec<(&str, Box<dyn Fn(&mut CreateExpense)>)> = vec![
        ("needs a Business Entity", Box::new(|op| op.fields.finance_type = "BUSINESS".into())),
        ("can't have a Business Entity", Box::new(|op| op.fields.business_entity_id = Some("ent-a".into()))),
        ("Business Entity no longer exists", Box::new(|op| {
            op.fields.finance_type = "BUSINESS".into();
            op.fields.business_entity_id = Some("ent-gone".into());
        })),
        ("Personal or Business", Box::new(|op| op.fields.finance_type = "SHARED".into())),
        ("currency that exists", Box::new(|op| op.fields.currency_id = "XXX".into())),
        ("greater than zero", Box::new(|op| op.fields.expected_amount = 0.0)),
        ("Enter a name", Box::new(|op| op.fields.name = "  ".into())),
        ("category no longer exists", Box::new(|op| op.fields.category_id = Some("no-such".into()))),
        ("payment account no longer exists", Box::new(|op| op.fields.payment_account_id = Some("no-such".into()))),
        ("Choose when to be reminded", Box::new(|op| op.fields.reminder_days_before = None)),
        ("frequency and interval don't match", Box::new(|op| op.schedule.interval_value = 2)),
        ("starts at its first due date", Box::new(|op| op.schedule.schedule_anchor_date = "2027-01-16".into())),
        ("out of order", Box::new(|op| op.occurrences = vec![occ("o", 2, "2027-01-15")])),
        ("must fall on the schedule's due date", Box::new(|op| op.occurrences = vec![occ("o", 1, "2027-01-16")])),
        ("after the recorded ones, in date order", Box::new(|op| {
            op.occurrences = vec![occ("o1", 1, "2027-01-15"), occ("o2", 2, "2027-01-15")];
        })),
        ("after the end date", Box::new(|op| {
            op.schedule.end_date = Some("2027-06-30".into());
            op.occurrences = vec![occ("o1", 1, "2027-01-15"), occ("o2", 2, "2028-01-15")];
        })),
        ("expense's currency", Box::new(|op| op.occurrences[0].currency_id = "USD".into())),
    ];

    for (message, mutate) in cases {
        let pool = pool().await;
        let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
        mutate(&mut op);
        assert_refused(run(&pool, RecurringExpenseRequest::CreateExpense(op)).await, message);
        assert_eq!(table_counts(&pool).await, (0, 0, 0, 0), "{message}");
    }
}

#[tokio::test]
async fn accepts_a_business_expense_with_a_live_entity() {
    let pool = pool().await;
    let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
    op.fields.finance_type = "BUSINESS".into();
    op.fields.business_entity_id = Some("ent-a".into());
    run(&pool, RecurringExpenseRequest::CreateExpense(op)).await.unwrap();
    assert_eq!(text(&pool, "SELECT business_entity_id FROM recurring_expenses").await.as_deref(), Some("ent-a"));
}

#[tokio::test]
async fn a_failed_create_leaves_nothing_behind() {
    for step in ["after_expense", "after_occurrences", "before_commit"] {
        let pool = pool().await;
        let error = run_failing(&pool, create_yearly(), step).await;
        assert!(error.contains("injected failure"), "{error}");
        assert_eq!(table_counts(&pool).await, (0, 0, 0, 0), "{step}");
    }
}

// --- linking ---

#[tokio::test]
async fn links_existing_transactions_without_changing_them() {
    let pool = pool().await;
    run(&pool, create_yearly()).await.unwrap();
    let before = transactions_snapshot(&pool).await;

    run(&pool, link("l-1", "occ-1", "t-10k")).await.unwrap();
    run(&pool, link("l-2", "occ-1", "t-15k")).await.unwrap();

    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_payment_links WHERE unlinked_at IS NULL").await, 2);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM audit_log WHERE action = 'LINK'").await, 2);
    assert_eq!(transactions_snapshot(&pool).await, before, "linking must never change a transaction");
}

#[tokio::test]
async fn refuses_every_ineligible_link_and_writes_nothing() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-1", "m-1", "t-10k")).await.unwrap();
    run(&pool, RecurringExpenseRequest::SkipOccurrence(OccurrenceRef { occurrence_id: "m-3".into() })).await.unwrap();

    let cases = [
        ("m-1", "t-10k", "already linked to this cycle"),
        ("m-2", "t-10k", "already pays another recurring expense cycle"),
        ("m-2", "t-usd", "is in USD but this cycle is in INR"),
        ("m-2", "t-income", "Only Expense transactions"),
        ("m-2", "t-transfer", "Only Expense transactions"),
        ("m-2", "t-deleted", "has been deleted"),
        ("m-2", "no-such", "no longer exists"),
        ("m-2", "t-emi", "a loan EMI payment"),
        ("m-2", "t-emi-schedule", "a loan EMI payment"),
        ("m-2", "t-od", "an overdraft transaction"),
        ("m-2", "t-disb", "a loan disbursement"),
        ("m-2", "t-loan-exp", "a loan expense"),
        ("m-3", "t-15k", "is skipped"),
        ("no-such", "t-15k", "This cycle no longer exists"),
    ];

    let before = table_counts(&pool).await;
    let snapshot = transactions_snapshot(&pool).await;

    for (index, (occurrence, transaction, message)) in cases.iter().enumerate() {
        assert_refused(run(&pool, link(&format!("x-{index}"), occurrence, transaction)).await, message);
    }

    assert_eq!(table_counts(&pool).await, before);
    assert_eq!(transactions_snapshot(&pool).await, snapshot);
}

#[tokio::test]
async fn refuses_a_link_to_a_superseded_cycle() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, RecurringExpenseRequest::ChangeSchedule(ChangeSchedule {
        expense_id: "re-m".into(),
        from_sequence: 2,
        schedule: schedule("MONTHLY", "MONTH", 1, "2027-02-20", 4),
        expected_amount: None,
        occurrences: vec![occ("m-4", 4, "2027-02-20")],
    })).await.unwrap();

    assert_refused(run(&pool, link("x", "m-2", "t-15k")).await, "replaced by a schedule change");
}

#[tokio::test]
async fn a_failed_link_or_unlink_leaves_nothing_behind() {
    let pool = pool().await;
    run(&pool, create_yearly()).await.unwrap();
    let before = table_counts(&pool).await;

    assert!(run_failing(&pool, link("l-1", "occ-1", "t-10k"), "after_link").await.contains("injected"));
    assert!(run_failing(&pool, link("l-1", "occ-1", "t-10k"), "before_commit").await.contains("injected"));
    assert_eq!(table_counts(&pool).await, before);

    run(&pool, link("l-1", "occ-1", "t-10k")).await.unwrap();
    let linked = table_counts(&pool).await;
    assert!(run_failing(&pool, unlink("l-1"), "after_unlink").await.contains("injected"));
    assert_eq!(table_counts(&pool).await, linked);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_payment_links WHERE unlinked_at IS NULL").await, 1);
}

#[tokio::test]
async fn unlinking_keeps_the_link_as_history_and_frees_the_transaction() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    let before = transactions_snapshot(&pool).await;

    run(&pool, link("l-1", "m-1", "t-10k")).await.unwrap();
    run(&pool, unlink("l-1")).await.unwrap();

    assert_eq!(
        text(&pool, "SELECT unlink_reason FROM recurring_expense_payment_links WHERE id = 'l-1' AND unlinked_at IS NOT NULL").await.as_deref(),
        Some("USER")
    );
    assert_refused(run(&pool, unlink("l-1")).await, "already unlinked");
    assert_refused(run(&pool, unlink("no-such")).await, "no longer exists");

    // The same transaction can now pay another cycle; the old row stays.
    run(&pool, link("l-2", "m-2", "t-10k")).await.unwrap();
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_payment_links").await, 2);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM audit_log WHERE action = 'UNLINK'").await, 1);
    assert_eq!(transactions_snapshot(&pool).await, before, "unlinking must never change a transaction");
}

// --- generation ---

fn generate(expected_last: Option<i64>, occurrences: Vec<NewOccurrence>) -> RecurringExpenseRequest {
    RecurringExpenseRequest::GenerateOccurrences(GenerateOccurrences { expense_id: "re-1".into(), expected_last_sequence: expected_last, occurrences })
}

#[tokio::test]
async fn generation_is_idempotent_and_answers_stale_plans_without_writing() {
    let pool = pool().await;
    run(&pool, create_yearly()).await.unwrap();

    // A year on, the next yearly cycle is due to be created.
    let plan = || generate(Some(1), vec![occ("occ-2", 2, "2028-01-15")]);
    assert_eq!(run_on(&pool, plan(), "2027-01-14").await.unwrap(), ChangeOutcome { inserted_occurrences: 1, ..Default::default() });

    // The same plan again (a second pass, a restart) is stale - nothing written.
    let before = table_counts(&pool).await;
    assert_eq!(run_on(&pool, plan(), "2027-01-14").await.unwrap(), ChangeOutcome { stale: true, ..Default::default() });
    assert_eq!(run_on(&pool, generate(None, vec![occ("o", 1, "2027-01-15")]), "2027-01-14").await.unwrap().stale, true);
    assert_eq!(table_counts(&pool).await, before);
    assert_eq!(count(&pool, "SELECT COUNT(DISTINCT sequence) FROM recurring_expense_occurrences").await, 2);
}

#[tokio::test]
async fn generation_refuses_gaps_and_dates_out_of_order() {
    let pool = pool().await;
    run(&pool, create_yearly()).await.unwrap();

    assert_refused(run_on(&pool, generate(Some(1), vec![occ("o", 3, "2029-01-15")]), "2027-01-14").await, "out of order");
    assert_refused(run_on(&pool, generate(Some(1), vec![occ("o", 2, "2027-01-15")]), "2027-01-14").await, "in date order");
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_occurrences").await, 1);
}

// --- schedule changes keep history ---

#[tokio::test]
async fn a_schedule_change_supersedes_only_open_cycles_and_keeps_history() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-1", "m-1", "t-10k")).await.unwrap();
    let history = text(&pool, "SELECT group_concat(id || scheduled_due_date || due_date || expected_amount, ',') FROM recurring_expense_occurrences").await;

    let outcome = run(&pool, RecurringExpenseRequest::ChangeSchedule(ChangeSchedule {
        expense_id: "re-m".into(),
        from_sequence: 2,
        schedule: schedule("QUARTERLY", "MONTH", 3, "2027-02-20", 4),
        expected_amount: Some(30000.0),
        occurrences: vec![NewOccurrence { expected_amount: 30000.0, ..occ("m-4", 4, "2027-02-20") }],
    })).await.unwrap();

    assert_eq!(outcome, ChangeOutcome { inserted_occurrences: 1, superseded_occurrences: 2, stale: false });
    // Every earlier row - dates and amounts - is exactly as before; only the resolution of 2 and 3 changed.
    assert_eq!(
        text(&pool, "SELECT group_concat(id || scheduled_due_date || due_date || expected_amount, ',') FROM recurring_expense_occurrences WHERE sequence <= 3").await,
        history
    );
    assert_eq!(
        text(&pool, "SELECT group_concat(sequence || ':' || ifnull(resolution, 'OPEN'), ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await.as_deref(),
        Some("1:OPEN,2:SUPERSEDED,3:SUPERSEDED,4:OPEN")
    );
    assert_eq!(
        text(&pool, "SELECT frequency || interval_value || schedule_anchor_date || schedule_anchor_sequence || '/' || expected_amount || '/' || first_due_date FROM recurring_expenses").await.as_deref(),
        Some("QUARTERLY32027-02-204/30000.0/2027-01-10")
    );
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_payment_links WHERE unlinked_at IS NULL").await, 1);
}

#[tokio::test]
async fn a_schedule_change_is_refused_over_payments_and_before_kept_cycles() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-2", "m-2", "t-10k")).await.unwrap();

    let change = |from: i64, anchor: &str, sequence: i64| RecurringExpenseRequest::ChangeSchedule(ChangeSchedule {
        expense_id: "re-m".into(),
        from_sequence: from,
        schedule: schedule("MONTHLY", "MONTH", 1, anchor, sequence),
        expected_amount: None,
        occurrences: vec![occ("m-new", sequence, anchor)],
    });

    let before = table_counts(&pool).await;
    assert_refused(run(&pool, change(2, "2027-02-20", 4)).await, "Cycle 2 has a linked payment");
    assert_refused(run(&pool, change(3, "2027-02-10", 4)).await, "must be after 2027-02-10");
    assert_refused(run(&pool, change(3, "2027-03-20", 3)).await, "continue after the recorded cycles");
    assert_eq!(table_counts(&pool).await, before);
}

#[tokio::test]
async fn a_failed_schedule_change_leaves_everything_as_it_was() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    let rows = || text(&pool, "SELECT group_concat(id || ifnull(resolution, '-'), ',') FROM recurring_expense_occurrences");
    let expense = || text(&pool, "SELECT frequency || schedule_anchor_date || expected_amount FROM recurring_expenses");
    let (before_rows, before_expense, before_counts) = (rows().await, expense().await, table_counts(&pool).await);

    for step in ["after_supersede", "after_occurrences", "before_commit"] {
        let request = RecurringExpenseRequest::ChangeSchedule(ChangeSchedule {
            expense_id: "re-m".into(),
            from_sequence: 2,
            schedule: schedule("YEARLY", "YEAR", 1, "2027-02-20", 4),
            expected_amount: Some(1.0),
            occurrences: vec![NewOccurrence { expected_amount: 1.0, ..occ("m-4", 4, "2027-02-20") }],
        });
        assert!(run_failing(&pool, request, step).await.contains("injected"));
        assert_eq!(rows().await, before_rows, "{step}");
        assert_eq!(expense().await, before_expense, "{step}");
        assert_eq!(table_counts(&pool).await, before_counts, "{step}");
    }
}

// --- one cycle only ---

#[tokio::test]
async fn moving_one_due_date_never_changes_its_scheduled_date_or_other_cycles() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();

    run(&pool, RecurringExpenseRequest::UpdateOccurrence(UpdateOccurrence {
        occurrence_id: "m-2".into(),
        due_date: Some("2027-02-25".into()),
        expected_amount: Some(26000.0),
        update_notes: true,
        notes: Some("Premium rose".into()),
    })).await.unwrap();

    assert_eq!(
        text(&pool, "SELECT group_concat(scheduled_due_date || '>' || due_date || '@' || expected_amount, ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await.as_deref(),
        Some("2027-01-10>2027-01-10@25000.0,2027-02-10>2027-02-25@26000.0,2027-03-10>2027-03-10@25000.0")
    );
    assert_refused(run(&pool, RecurringExpenseRequest::UpdateOccurrence(UpdateOccurrence {
        occurrence_id: "m-2".into(), due_date: Some("2027-02-30".into()), expected_amount: None, update_notes: false, notes: None,
    })).await, "valid due date");
    assert_refused(run(&pool, RecurringExpenseRequest::UpdateOccurrence(UpdateOccurrence {
        occurrence_id: "m-2".into(), due_date: None, expected_amount: None, update_notes: false, notes: None,
    })).await, "Nothing to change");
}

#[tokio::test]
async fn skipping_needs_an_open_unpaid_cycle() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-1", "m-1", "t-10k")).await.unwrap();
    let skip = |id: &str| RecurringExpenseRequest::SkipOccurrence(OccurrenceRef { occurrence_id: id.into() });
    let unskip = |id: &str| RecurringExpenseRequest::UnskipOccurrence(OccurrenceRef { occurrence_id: id.into() });

    assert_refused(run(&pool, skip("m-1")).await, "Unlink it before skipping");
    run(&pool, skip("m-2")).await.unwrap();
    assert_refused(run(&pool, skip("m-2")).await, "Only an open cycle");
    run(&pool, unskip("m-2")).await.unwrap();
    assert_refused(run(&pool, unskip("m-2")).await, "not skipped");
}

// --- definition edits ---

#[tokio::test]
async fn a_new_amount_reaches_only_open_cycles_from_the_chosen_one() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-2", "m-2", "t-10k")).await.unwrap();

    let mut new_fields = fields();
    new_fields.expected_amount = 27000.0;
    new_fields.finance_type = "BUSINESS".into();
    new_fields.business_entity_id = Some("ent-a".into());

    run(&pool, RecurringExpenseRequest::UpdateExpense(UpdateExpense {
        expense_id: "re-m".into(),
        fields: new_fields,
        apply_to_open_from_sequence: Some(2),
        currency_change: None,
    })).await.unwrap();

    assert_eq!(
        text(&pool, "SELECT group_concat(expected_amount, ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await.as_deref(),
        Some("25000.0,25000.0,27000.0"),
        "cycle 1 is before the chosen one and cycle 2 has a payment - both keep their amount"
    );
    assert_eq!(text(&pool, "SELECT finance_type || '/' || business_entity_id FROM recurring_expenses").await.as_deref(), Some("BUSINESS/ent-a"));
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM audit_log WHERE action = 'UPDATE' AND old_values LIKE '%PERSONAL%' AND new_values LIKE '%BUSINESS%'").await, 1);
}

// --- lifecycle ---

#[tokio::test]
async fn pause_resume_and_complete() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();

    run(&pool, RecurringExpenseRequest::Pause(Pause { expense_id: "re-m".into(), paused_at: "2027-03-01".into() })).await.unwrap();
    let paused_generate = RecurringExpenseRequest::GenerateOccurrences(GenerateOccurrences {
        expense_id: "re-m".into(),
        expected_last_sequence: Some(3),
        occurrences: vec![occ("m-4", 4, "2027-04-10")],
    });
    assert!(run(&pool, paused_generate).await.unwrap().stale, "a paused expense generates nothing");
    assert_refused(run(&pool, RecurringExpenseRequest::Pause(Pause { expense_id: "re-m".into(), paused_at: "2027-03-01".into() })).await, "Only an active");

    let resume = |anchor: &str, sequence: i64, frequency: &str, interval: i64| RecurringExpenseRequest::Resume(Resume {
        expense_id: "re-m".into(),
        schedule: schedule(frequency, "MONTH", interval, anchor, sequence),
        occurrences: vec![occ("m-4", sequence, anchor)],
    });
    assert_refused(run(&pool, resume("2027-03-05", 4, "MONTHLY", 1)).await, "must be after 2027-03-10");
    assert_refused(run(&pool, resume("2027-06-10", 3, "MONTHLY", 1)).await, "continue after the recorded cycles");
    assert_refused(run(&pool, resume("2027-06-10", 4, "CUSTOM", 2)).await, "keeps the recurrence");
    run(&pool, resume("2027-06-10", 4, "MONTHLY", 1)).await.unwrap();
    assert_eq!(text(&pool, "SELECT status || ifnull(paused_at, '-') || schedule_anchor_date FROM recurring_expenses").await.as_deref(), Some("ACTIVE-2027-06-10"));

    // Complete on 2027-03-15: past cycles (Jan, Feb, Mar) stay; the future June one is superseded.
    let outcome = apply_on(&pool, &RecurringExpenseRequest::Complete(ExpenseRef { expense_id: "re-m".into() }), "2027-03-15", None).await.unwrap();
    assert_eq!(outcome.superseded_occurrences, 1);
    assert_eq!(
        text(&pool, "SELECT group_concat(ifnull(resolution, 'OPEN'), ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await.as_deref(),
        Some("OPEN,OPEN,OPEN,SUPERSEDED")
    );
    assert_refused(run(&pool, RecurringExpenseRequest::Discontinue(ExpenseRef { expense_id: "re-m".into() })).await, "already ended");
    assert_refused(run(&pool, resume("2027-06-10", 5, "MONTHLY", 1)).await, "has ended and can't be resumed");
}

#[tokio::test]
async fn deleting_is_refused_while_payments_are_linked() {
    let pool = pool().await;
    run(&pool, create_yearly()).await.unwrap();
    run(&pool, link("l-1", "occ-1", "t-10k")).await.unwrap();
    let delete = || RecurringExpenseRequest::DeleteExpense(ExpenseRef { expense_id: "re-1".into() });

    assert_refused(run(&pool, delete()).await, "has linked payments");
    run(&pool, unlink("l-1")).await.unwrap();
    run(&pool, delete()).await.unwrap();

    // Soft delete: the expense, its cycle and the link history all remain.
    assert_eq!(table_counts(&pool).await.0, 1);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expenses WHERE deleted_at IS NOT NULL").await, 1);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_payment_links").await, 1);
    assert_refused(run(&pool, link("l-2", "occ-1", "t-10k")).await, "no longer exists");
}

// --- L2: the command recomputes the schedule and the generation window ---

fn monthly_create(anchor: &str, lead: i64, dates: &[&str]) -> RecurringExpenseRequest {
    RecurringExpenseRequest::CreateExpense(CreateExpense {
        expense_id: "re-x".into(),
        fields: ExpenseFields { reminder_days_before: Some(lead), ..fields() },
        first_due_date: anchor.into(),
        schedule: schedule("MONTHLY", "MONTH", 1, anchor, 1),
        occurrences: dates.iter().enumerate().map(|(i, d)| occ(&format!("x-{}", i + 1), i as i64 + 1, d)).collect(),
    })
}

#[tokio::test]
async fn new_cycle_dates_are_recomputed_from_the_schedule() {
    // Month-end clamping (31st -> 28 Feb -> 31 Mar) and a leap year (29 Feb 2028) are accepted...
    run(&pool().await, monthly_create("2027-01-31", 60, &["2027-01-31", "2027-02-28", "2027-03-31"])).await.unwrap();
    run_on(&pool().await, monthly_create("2028-01-31", 60, &["2028-01-31", "2028-02-29", "2028-03-31"]), "2028-01-05").await.unwrap();

    // ...a drifted or invented date is not.
    for dates in [
        ["2027-01-31", "2027-02-28", "2027-03-28"], // drift after clamping
        ["2027-01-31", "2027-03-01", "2027-03-31"], // rolled over instead of clamped
        ["2027-01-31", "2027-02-27", "2027-03-31"],
    ] {
        let pool = pool().await;
        assert_refused(run(&pool, monthly_create("2027-01-31", 60, &dates)).await, "doesn't follow the schedule");
        assert_eq!(table_counts(&pool).await, (0, 0, 0, 0));
    }

    // Weekly and every-N-days schedules too.
    let pool = pool().await;
    let weekly = RecurringExpenseRequest::CreateExpense(CreateExpense {
        expense_id: "re-w".into(),
        fields: ExpenseFields { reminder_days_before: Some(15), ..fields() },
        first_due_date: "2027-01-06".into(),
        schedule: schedule("CUSTOM", "WEEK", 2, "2027-01-06", 1),
        occurrences: vec![occ("w-1", 1, "2027-01-06"), occ("w-2", 2, "2027-01-20"), occ("w-3", 3, "2027-02-03")],
    });
    run(&pool, weekly).await.unwrap();
}

#[tokio::test]
async fn cycles_are_created_only_up_to_the_reminder_window_plus_the_next_one() {
    // 7-day window on 5 Jan: 10 Jan is due, 10 Feb is "the next one" - 10 Mar is too far ahead.
    let pool = pool().await;
    assert_refused(
        run(&pool, monthly_create("2027-01-10", 7, &["2027-01-10", "2027-02-10", "2027-03-10"])).await,
        "up to the reminder window",
    );
    run(&pool, monthly_create("2027-01-10", 7, &["2027-01-10", "2027-02-10"])).await.unwrap();

    // Generation: nothing is due while the latest cycle is beyond the window...
    let gen = |dates: Vec<NewOccurrence>| RecurringExpenseRequest::GenerateOccurrences(GenerateOccurrences {
        expense_id: "re-x".into(),
        expected_last_sequence: Some(2),
        occurrences: dates,
    });
    assert_refused(run(&pool, gen(vec![occ("x-3", 3, "2027-03-10")])).await, "No new cycle is due");
    // ...and once it is inside, exactly the next cycle may follow it.
    run_on(&pool, gen(vec![occ("x-3", 3, "2027-03-10")]), "2027-02-05").await.unwrap();
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM recurring_expense_occurrences").await, 3);
}

#[tokio::test]
async fn new_cycles_carry_the_expected_amount_and_continue_the_sequence() {
    let pool = pool().await;
    let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
    op.occurrences[0].expected_amount = 24999.0;
    assert_refused(run(&pool, RecurringExpenseRequest::CreateExpense(op)).await, "expense's expected amount");

    run(&pool, create_monthly()).await.unwrap();
    // A schedule change may start from a recorded cycle or the next one - never beyond.
    assert_refused(
        run(&pool, RecurringExpenseRequest::ChangeSchedule(ChangeSchedule {
            expense_id: "re-m".into(),
            from_sequence: 6,
            schedule: schedule("MONTHLY", "MONTH", 1, "2027-04-20", 4),
            expected_amount: None,
            occurrences: vec![occ("m-4", 4, "2027-04-20")],
        })).await,
        "Choose a recorded cycle",
    );
    // A resumed schedule continues exactly after the recorded cycles (no gap in the numbering).
    run(&pool, RecurringExpenseRequest::Pause(Pause { expense_id: "re-m".into(), paused_at: "2027-01-05".into() })).await.unwrap();
    assert_refused(
        run(&pool, RecurringExpenseRequest::Resume(Resume {
            expense_id: "re-m".into(),
            schedule: schedule("MONTHLY", "MONTH", 1, "2027-06-10", 5),
            occurrences: vec![occ("m-5", 5, "2027-06-10")],
        })).await,
        "continue after the recorded cycles",
    );
}

// --- L2: the definition's category, sub-category and account ---

async fn seed_categories(pool: &Pool<Sqlite>) {
    for statement in [
        "INSERT INTO business_entities (id, name) VALUES ('ent-b', 'Entity B')",
        "INSERT INTO categories (id, name, category_type, finance_scope) VALUES ('cat-salary', 'Salary', 'INCOME', 'BOTH')",
        "INSERT INTO categories (id, name, category_type, finance_scope, is_active) VALUES ('cat-old', 'Old', 'EXPENSE', 'BOTH', 0)",
        "INSERT INTO categories (id, name, category_type, finance_scope) VALUES ('cat-home', 'Home', 'EXPENSE', 'PERSONAL')",
        "INSERT INTO categories (id, name, category_type, finance_scope, business_entity_id) VALUES ('cat-b-only', 'B office', 'EXPENSE', 'BUSINESS', 'ent-b')",
        "INSERT INTO categories (id, parent_id, name, category_type, finance_scope) VALUES ('sub-health', 'cat-ins', 'Health', 'EXPENSE', 'BOTH')",
        "INSERT INTO categories (id, parent_id, name, category_type, finance_scope) VALUES ('sub-rent', 'cat-home', 'Rent', 'EXPENSE', 'PERSONAL')",
    ] {
        sqlx::query(statement).execute(pool).await.unwrap();
    }
}

#[tokio::test]
async fn refuses_categories_and_accounts_that_do_not_fit_the_expense() {
    let business = |op: &mut CreateExpense| {
        op.fields.finance_type = "BUSINESS".into();
        op.fields.business_entity_id = Some("ent-a".into());
    };
    let cases: Vec<(&str, Box<dyn Fn(&mut CreateExpense)>)> = vec![
        ("not an Expense category", Box::new(|op| op.fields.category_id = Some("cat-salary".into()))),
        ("category is inactive", Box::new(|op| op.fields.category_id = Some("cat-old".into()))),
        ("is a sub-category, not a category", Box::new(|op| op.fields.category_id = Some("sub-health".into()))),
        ("sub-category doesn't belong to the chosen category", Box::new(|op| op.fields.subcategory_id = Some("sub-rent".into()))),
        ("not available for Business", Box::new(move |op| { business(op); op.fields.category_id = Some("cat-home".into()); })),
        ("belongs to another Business Entity", Box::new(move |op| { business(op); op.fields.category_id = Some("cat-b-only".into()); })),
        ("not available for Personal", Box::new(|op| op.fields.category_id = Some("cat-b-only".into()))),
        ("payment account is in another currency", Box::new(|op| op.fields.payment_account_id = Some("acc-usd".into()))),
        ("under 120 characters", Box::new(|op| op.fields.name = "x".repeat(121))),
        ("too large", Box::new(|op| {
            op.fields.expected_amount = 1e12;
            op.occurrences[0].expected_amount = 1e12;
        })),
    ];

    for (message, mutate) in cases {
        let pool = pool().await;
        seed_categories(&pool).await;
        let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
        mutate(&mut op);
        assert_refused(run(&pool, RecurringExpenseRequest::CreateExpense(op)).await, message);
        assert_eq!(table_counts(&pool).await, (0, 0, 0, 0), "{message}");
    }

    // The valid combinations are accepted: a sub-category under its category,
    // and a Business category kept for the chosen entity.
    let pool = pool().await;
    seed_categories(&pool).await;
    let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
    op.fields.subcategory_id = Some("sub-health".into());
    run(&pool, RecurringExpenseRequest::CreateExpense(op)).await.unwrap();
    let RecurringExpenseRequest::CreateExpense(mut op) = create_yearly() else { unreachable!() };
    op.expense_id = "re-b".into();
    op.occurrences[0].id = "occ-b".into();
    op.fields.finance_type = "BUSINESS".into();
    op.fields.business_entity_id = Some("ent-b".into());
    op.fields.category_id = Some("cat-b-only".into());
    run(&pool, RecurringExpenseRequest::CreateExpense(op)).await.unwrap();
}

#[tokio::test]
async fn a_category_saved_earlier_is_kept_until_the_category_or_ownership_changes() {
    let pool = pool().await;
    seed_categories(&pool).await;
    run(&pool, create_yearly()).await.unwrap();
    // The category is deactivated after the expense was saved.
    sqlx::query("UPDATE categories SET is_active = 0 WHERE id = 'cat-ins'").execute(&pool).await.unwrap();
    let update = |fields: ExpenseFields| RecurringExpenseRequest::UpdateExpense(UpdateExpense {
        expense_id: "re-1".into(),
        fields,
        apply_to_open_from_sequence: None,
        currency_change: None,
    });

    // Editing something else keeps it - a valid existing edit is not broken.
    run(&pool, update(ExpenseFields { notes: Some("Renewal call".into()), ..fields() })).await.unwrap();
    // Changing the ownership re-judges it.
    assert_refused(
        run(&pool, update(ExpenseFields { finance_type: "BUSINESS".into(), business_entity_id: Some("ent-a".into()), ..fields() })).await,
        "category is inactive",
    );
}

// --- L2: a new amount only reaches upcoming cycles ---

#[tokio::test]
async fn a_new_amount_never_reaches_an_overdue_cycle() {
    let pool = pool().await;
    run(&pool, create_monthly()).await.unwrap();
    let update = |from: i64| RecurringExpenseRequest::UpdateExpense(UpdateExpense {
        expense_id: "re-m".into(),
        fields: ExpenseFields { expected_amount: 27000.0, reminder_days_before: Some(60), ..fields() },
        apply_to_open_from_sequence: Some(from),
        currency_change: None,
    });

    // On 11 Jan, cycle 1 (10 Jan) is overdue: the first upcoming one is cycle 2.
    let before = table_counts(&pool).await;
    assert_refused(run_on(&pool, update(1), "2027-01-11").await, "Only upcoming unpaid cycles");
    assert_eq!(table_counts(&pool).await, before);
    run_on(&pool, update(2), "2027-01-11").await.unwrap();
    assert_eq!(
        text(&pool, "SELECT group_concat(expected_amount, ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await.as_deref(),
        Some("25000.0,27000.0,27000.0")
    );
}

// --- M2: a currency change never leaves an unpaid cycle in a currency by accident ---

/// re-m on 12 Mar 2027: cycle 1 fully paid, cycle 2 part-paid (both INR, linked),
/// cycle 3 overdue and unpaid, cycles 4-6 upcoming and unpaid.
async fn currency_fixture() -> Pool<Sqlite> {
    let pool = pool().await;
    sqlx::query("INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES ('t-25k', 'acc-inr', 'Insurer', 'expense', 25000, '2027-01-09')")
        .execute(&pool).await.unwrap();
    run(&pool, create_monthly()).await.unwrap();
    run(&pool, link("l-1", "m-1", "t-25k")).await.unwrap();
    run(&pool, link("l-2", "m-2", "t-10k")).await.unwrap();
    let generate = RecurringExpenseRequest::GenerateOccurrences(GenerateOccurrences {
        expense_id: "re-m".into(),
        expected_last_sequence: Some(3),
        occurrences: vec![occ("m-4", 4, "2027-04-10"), occ("m-5", 5, "2027-05-10"), occ("m-6", 6, "2027-06-10")],
    });
    run_on(&pool, generate, "2027-03-12").await.unwrap();
    pool
}

fn to_usd(currency_change: Option<&str>, apply_from: Option<i64>) -> RecurringExpenseRequest {
    RecurringExpenseRequest::UpdateExpense(UpdateExpense {
        expense_id: "re-m".into(),
        fields: ExpenseFields {
            expected_amount: 300.0,
            currency_id: "USD".into(),
            payment_account_id: Some("acc-usd".into()),
            reminder_days_before: Some(60),
            ..fields()
        },
        apply_to_open_from_sequence: apply_from,
        currency_change: currency_change.map(String::from),
    })
}

async fn cycles(pool: &Pool<Sqlite>) -> Option<String> {
    text(pool, "SELECT group_concat(sequence || ':' || currency_id || '@' || expected_amount, ',') FROM (SELECT * FROM recurring_expense_occurrences ORDER BY sequence)").await
}

async fn links(pool: &Pool<Sqlite>) -> Option<String> {
    text(pool, "SELECT group_concat(id || occurrence_id || transaction_id || linked_at || ifnull(unlinked_at, '-'), ',') FROM (SELECT * FROM recurring_expense_payment_links ORDER BY id)").await
}

#[tokio::test]
async fn a_currency_change_needs_an_explicit_choice_for_the_unpaid_cycles() {
    let pool = currency_fixture().await;
    let (before_cycles, before_counts) = (cycles(&pool).await, table_counts(&pool).await);

    assert_refused(run_on(&pool, to_usd(None, None), "2027-03-12").await, "Choose what happens to the 4 unpaid cycles of this expense before changing its currency");
    assert_refused(run_on(&pool, to_usd(Some("ALL_OPEN"), Some(4)), "2027-03-12").await, "its own choice");
    assert_refused(run_on(&pool, to_usd(Some("SOMETIMES"), None), "2027-03-12").await, "Unknown choice");
    // The account must be in the new currency.
    let RecurringExpenseRequest::UpdateExpense(mut op) = to_usd(Some("ALL_OPEN"), None) else { unreachable!() };
    op.fields.payment_account_id = Some("acc-inr".into());
    assert_refused(run_on(&pool, RecurringExpenseRequest::UpdateExpense(op), "2027-03-12").await, "another currency");
    // A choice without a currency change is refused too.
    let RecurringExpenseRequest::UpdateExpense(mut op) = to_usd(Some("ALL_OPEN"), None) else { unreachable!() };
    op.fields.currency_id = "INR".into();
    op.fields.payment_account_id = Some("acc-inr".into());
    assert_refused(run_on(&pool, RecurringExpenseRequest::UpdateExpense(op), "2027-03-12").await, "hasn't changed");

    assert_eq!(cycles(&pool).await, before_cycles);
    assert_eq!(table_counts(&pool).await, before_counts);
}

#[tokio::test]
async fn upcoming_only_moves_the_upcoming_unpaid_cycles_and_keeps_paid_linked_and_overdue_ones() {
    let pool = currency_fixture().await;
    let (before_links, before_transactions) = (links(&pool).await, transactions_snapshot(&pool).await);

    run_on(&pool, to_usd(Some("UPCOMING_ONLY"), None), "2027-03-12").await.unwrap();

    assert_eq!(
        cycles(&pool).await.as_deref(),
        Some("1:INR@25000.0,2:INR@25000.0,3:INR@25000.0,4:USD@300.0,5:USD@300.0,6:USD@300.0"),
        "paid (1), part-paid (2) and the overdue cycle the user chose to keep (3) stay in INR at their INR amount"
    );
    assert_eq!(links(&pool).await, before_links, "link history is untouched");
    assert_eq!(transactions_snapshot(&pool).await, before_transactions);
    assert_eq!(count(&pool, "SELECT COUNT(*) FROM audit_log WHERE action = 'UPDATE' AND metadata LIKE '%UPCOMING_ONLY%' AND metadata LIKE '%\"updatedOpenCycles\":3%'").await, 1);

    // A moved cycle is paid in its new currency; an INR payment no longer fits it.
    run_on(&pool, link("l-4", "m-4", "t-usd"), "2027-03-12").await.unwrap();
    assert_refused(run_on(&pool, link("l-5", "m-5", "t-other"), "2027-03-12").await, "Currencies are never converted");
    // The kept overdue INR cycle still takes an INR payment.
    run_on(&pool, link("l-3", "m-3", "t-other"), "2027-03-12").await.unwrap();
}

#[tokio::test]
async fn all_open_moves_every_unpaid_cycle_but_never_a_linked_one() {
    let pool = currency_fixture().await;
    let before_links = links(&pool).await;

    run_on(&pool, to_usd(Some("ALL_OPEN"), None), "2027-03-12").await.unwrap();

    assert_eq!(
        cycles(&pool).await.as_deref(),
        Some("1:INR@25000.0,2:INR@25000.0,3:USD@300.0,4:USD@300.0,5:USD@300.0,6:USD@300.0"),
        "an old amount is never re-read in USD: moved cycles take the new amount; linked ones keep INR"
    );
    assert_eq!(links(&pool).await, before_links);
    assert_eq!(text(&pool, "SELECT currency_id || '@' || expected_amount FROM recurring_expenses").await.as_deref(), Some("USD@300.0"));
}

#[tokio::test]
async fn a_currency_change_with_no_unpaid_cycles_needs_no_choice() {
    let pool = pool().await;
    sqlx::query("INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES ('t-25k', 'acc-inr', 'Insurer', 'expense', 25000, '2027-01-09')")
        .execute(&pool).await.unwrap();
    run(&pool, create_yearly()).await.unwrap();
    run(&pool, link("l-1", "occ-1", "t-25k")).await.unwrap();

    let RecurringExpenseRequest::UpdateExpense(mut op) = to_usd(None, None) else { unreachable!() };
    op.expense_id = "re-1".into();
    op.fields.reminder_days_before = Some(7);
    run(&pool, RecurringExpenseRequest::UpdateExpense(op)).await.unwrap();
    assert_eq!(text(&pool, "SELECT currency_id || '@' || expected_amount FROM recurring_expense_occurrences").await.as_deref(), Some("INR@25000.0"));
}

#[tokio::test]
async fn no_statement_in_the_module_writes_to_transactions() {
    let source = include_str!("recurring_expenses.rs");
    let code = source.split("#[cfg(test)]").next().unwrap().to_uppercase();
    for forbidden in ["UPDATE TRANSACTIONS", "INSERT INTO TRANSACTIONS", "DELETE FROM TRANSACTIONS", "REPLACE INTO TRANSACTIONS"] {
        assert!(!code.contains(forbidden), "found {forbidden}");
    }
}
