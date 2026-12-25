use super::{storage::*, *};
use std::{fs, path::PathBuf};

pub(super) struct Fixture {
    pub root: PathBuf,
}
impl Fixture {
    pub fn new() -> Self {
        let root = std::env::temp_dir()
            .join(format!("lumo-sync-test-{}", uuid::Uuid::new_v4()))
            .join("development-memory");
        fs::create_dir_all(&root).unwrap();
        Self { root }
    }
    pub fn op(&self, ws: &str, op: Operation) -> View {
        handle(&self.root, ws, op).unwrap()
    }
    pub fn configure(&self, ws: &str, server: &str, token: Option<&str>, id: &str) -> View {
        self.op(
            ws,
            Operation::Page(Request::Configure {
                enabled: true,
                server: server.into(),
                token: token.map(str::to_string),
                project_id: id.into(),
            }),
        )
    }
    pub fn bind(&self, ws: &str, realm: &str, user: &str) -> (Session, View) {
        let snapshot = self.op(ws, Operation::Capture).snapshot.unwrap();
        let v = self.op(
            ws,
            Operation::Bind {
                snapshot,
                identity: Identity {
                    realm: realm.into(),
                    user_id: user.into(),
                },
            },
        );
        (v.session.clone().unwrap(), v)
    }
    pub fn cards(&self, ws: &str, edit: impl FnOnce(&mut Vec<Card>)) {
        super::super::dev_memory::with_cards(&self.root, ws, |_, cards| {
            edit(cards);
            Ok(((), true, || Ok(())))
        })
        .unwrap();
    }
    pub fn dir(&self, ws: &str) -> PathBuf {
        self.root.join(digest(ws))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.root.parent().unwrap());
    }
}

pub(super) fn card(id: &str, title: &str) -> Card {
    Card {
        id: id.into(),
        category: "project".into(),
        title: title.into(),
        body: "内容".into(),
        revision: 1,
    }
}
pub(super) fn item(id: &str, title: &str, seq: i64, deleted: bool) -> Item {
    Item {
        id: id.into(),
        kind: "card".into(),
        payload: if deleted {
            String::new()
        } else {
            payload(&card(id, title))
        },
        hlc: "1".into(),
        device: "remote".into(),
        deleted,
        seq,
    }
}
const PROJECT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SERVER: &str = "https://cloud.example.com";

#[test]
fn independent_workspaces_can_pair_explicitly_and_invalid_pairing_does_not_mutate_config() {
    let a = Fixture::new();
    let b = Fixture::new();
    let first = a.op("local-a", Operation::Page(Request::Status));
    let second = b.op("local-b", Operation::Page(Request::Status));
    assert_ne!(first.project_id, second.project_id);
    a.configure("local-a", SERVER, Some("token-a"), PROJECT);
    b.configure("local-b", SERVER, Some("token-b"), PROJECT);
    let (sa, _) = a.bind("local-a", "realm", "alice");
    let (sb, _) = b.bind("local-b", "realm", "alice");
    assert_eq!(sa.scope, sb.scope);
    assert_ne!(sa.snapshot.config.device, sb.snapshot.config.device);
    let err = handle(
        &a.root,
        "local-a",
        Operation::Page(Request::Configure {
            enabled: true,
            server: "https://changed.example".into(),
            token: Some("bad".into()),
            project_id: "../bad".into(),
        }),
    );
    assert!(err.is_err());
    assert_eq!(
        a.op("local-a", Operation::Page(Request::Status)).server,
        SERVER
    );
}

#[test]
fn authenticated_scopes_restore_progress_and_conflicts_and_token_refresh_does_not_reset() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("token1"), PROJECT);
    let (original, _) = f.bind("w", "r", "alice");
    f.cards("w", |cards| cards.push(card("conflict", "本地")));
    let first = f.op(
        "w",
        Operation::Apply {
            session: original.clone(),
            items: vec![
                item("conflict", "远端", 89, false),
                item("a", "已收到", 90, false),
            ],
            cursor: 90,
        },
    );
    assert_eq!(first.conflicts.len(), 1);
    f.configure("w", SERVER, Some("token2"), PROJECT);
    assert!(handle(&f.root, "w", Operation::Check(original)).is_err());
    let (_, refreshed) = f.bind("w", "r", "alice");
    assert_eq!(refreshed.cursor, 90);
    assert_eq!(refreshed.conflicts.len(), 1);
    let (_, bob) = f.bind("w", "r", "bob");
    assert_eq!(bob.cursor, 0);
    assert!(bob.conflicts.is_empty());
    let (_, realm) = f.bind("w", "r2", "alice");
    assert_eq!(realm.cursor, 0);
    f.configure("w", "https://other.example.com", None, PROJECT);
    assert!(
        !f.op("w", Operation::Capture).has_token,
        "changing servers cannot forward the old credential"
    );
    let (_, other) = f.bind("w", "r", "alice");
    assert_eq!(other.cursor, 0);
    f.configure("w", SERVER, Some("token3"), PROJECT);
    let (_, restored) = f.bind("w", "r", "alice");
    assert_eq!(restored.cursor, 90);
    assert_eq!(restored.conflicts.len(), 1);
    f.configure("w", SERVER, None, &"b".repeat(64));
    let (_, other_project) = f.bind("w", "r", "alice");
    assert_eq!(other_project.cursor, 0);
    f.configure("w", SERVER, None, PROJECT);
    let (_, restored) = f.bind("w", "r", "alice");
    assert_eq!(restored.cursor, 90);
}

#[test]
fn late_identity_ack_and_pull_are_rejected_after_configuration_changes() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("t1"), PROJECT);
    let snapshot = f.op("w", Operation::Capture).snapshot.unwrap();
    f.configure("w", SERVER, Some("t2"), PROJECT);
    assert!(handle(
        &f.root,
        "w",
        Operation::Bind {
            snapshot,
            identity: Identity {
                realm: "r".into(),
                user_id: "a".into()
            }
        }
    )
    .is_err());
    let (session, _) = f.bind("w", "r", "a");
    f.configure("w", SERVER, None, &"b".repeat(64));
    assert!(handle(
        &f.root,
        "w",
        Operation::Apply {
            session: session.clone(),
            items: vec![item("late", "旧内容", 100, false)],
            cursor: 100
        }
    )
    .is_err());
    assert!(handle(
        &f.root,
        "w",
        Operation::Ack {
            session: session.clone(),
            results: vec![Ack {
                id: "late".into(),
                outcome: "accepted".into(),
                seq: 100,
                current: None,
                payload: "p".into(),
                deleted: false
            }]
        }
    )
    .is_err());
    assert!(super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .is_empty());
    assert!(handle(
        &f.root,
        "w",
        Operation::Reconcile {
            session,
            items: vec![item("late", "旧内容", 1, false)],
            cursor: 1,
        }
    )
    .is_err());
    let (_, state) = f.bind("w", "r", "a");
    assert_eq!(state.cursor, 0);
}

#[test]
fn persistent_overflow_recovers_after_restart_and_newer_tombstones_supersede_queued_items() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("t"), PROJECT);
    let (s, _) = f.bind("w", "r", "a");
    f.cards("w", |cards| {
        cards.extend((0..MAX_CARDS).map(|i| card(&format!("k{i}"), "满")))
    });
    let v = f.op(
        "w",
        Operation::Apply {
            session: s,
            items: vec![
                item("queued", "旧版", 9, false),
                item("gone", "稍后删除", 10, false),
            ],
            cursor: 10,
        },
    );
    assert_eq!(v.deferred, 2);
    f.cards("w", |cards| {
        cards.pop();
    });
    let (restarted, v) = f.bind("w", "r", "a");
    assert_eq!(v.deferred, 2);
    let v = f.op(
        "w",
        Operation::Apply {
            session: restarted.clone(),
            items: vec![
                item("queued", "新版", 11, false),
                item("gone", "", 12, true),
            ],
            cursor: 12,
        },
    );
    assert_eq!(v.deferred, 0);
    let memory = super::super::dev_memory::read(&f.root, "w").unwrap();
    assert_eq!(
        memory
            .library
            .cards
            .iter()
            .find(|c| c.id == "queued")
            .unwrap()
            .title,
        "新版"
    );
    assert!(!memory.library.cards.iter().any(|c| c.id == "gone"));
    // A stale item cannot resurrect the newer tombstone, even if delivered again.
    f.op(
        "w",
        Operation::Apply {
            session: restarted,
            items: vec![item("gone", "陈旧", 10, false)],
            cursor: 12,
        },
    );
    assert!(!super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .iter()
        .any(|c| c.id == "gone"));
}

#[test]
fn persisted_deferred_replays_without_any_new_remote_changes() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("t"), PROJECT);
    let (s, _) = f.bind("w", "r", "a");
    f.cards("w", |cards| {
        cards.extend((0..MAX_CARDS).map(|i| card(&format!("k{i}"), "满")))
    });
    f.op(
        "w",
        Operation::Apply {
            session: s,
            items: vec![item("queued", "待接收", 9, false)],
            cursor: 9,
        },
    );
    f.cards("w", |cards| {
        cards.pop();
    });
    let (restarted, _) = f.bind("w", "r", "a");
    let v = f.op(
        "w",
        Operation::Apply {
            session: restarted,
            items: vec![],
            cursor: 9,
        },
    );
    assert_eq!(v.deferred, 0);
    assert!(super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .iter()
        .any(|c| c.id == "queued"));
}

#[test]
fn deferred_replay_preserves_a_concurrent_local_edit_as_conflict() {
    let mut s = State::default();
    let mut cards: Vec<Card> = (0..MAX_CARDS)
        .map(|i| card(&format!("k{i}"), "满"))
        .collect();
    apply(&mut cards, &mut s, vec![item("q", "远端", 1, false)], 1);
    cards.pop();
    cards.push(card("q", "本地新内容"));
    apply(&mut cards, &mut s, vec![], 1);
    assert!(s.deferred.is_empty());
    assert_eq!(s.conflicts.len(), 1);
    assert_eq!(
        cards.iter().find(|c| c.id == "q").unwrap().title,
        "本地新内容"
    );
}

#[test]
fn unowned_legacy_cursor_and_deletion_do_not_modify_a_verified_accounts_memory() {
    let f = Fixture::new();
    f.cards("w", |_| {});
    let mut legacy = State {
        cursor: 900,
        ..State::default()
    };
    legacy.synced.insert(
        "removed".into(),
        Synced {
            seq: 800,
            hash: "old".into(),
            deleted: false,
        },
    );
    write_json(&f.dir("w").join("sync.json"), &legacy).unwrap();
    let before = fs::read(f.dir("w").join("sync.json")).unwrap();
    let v = f.op("w", Operation::Page(Request::Status));
    assert_eq!(v.project_id, digest("w"));
    f.configure("w", SERVER, Some("t"), &v.project_id);
    let (s, v) = f.bind("w", "r", "a");
    assert_eq!(v.cursor, 0);
    let v = f.op(
        "w",
        Operation::Apply {
            session: s,
            items: vec![item("removed", "云端仍有", 1, false)],
            cursor: 1,
        },
    );
    assert!(v.conflicts.is_empty());
    assert!(super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .iter()
        .any(|card| card.id == "removed"));
    assert_eq!(fs::read(f.dir("w").join("sync.json")).unwrap(), before);
}

#[test]
fn card_write_failure_never_runs_the_state_commit() {
    let f = Fixture::new();
    let committed = std::cell::Cell::new(false);
    let result = super::super::dev_memory::with_cards(&f.root, "w", |dir, cards| {
        cards.push(card("a", "内容"));
        fs::create_dir(dir.join("library.json"))?; // Deterministically fail the subsequent atomic rename.
        Ok(((), true, || {
            committed.set(true);
            Ok(())
        }))
    });
    assert!(result.is_err());
    assert!(!committed.get());
}

#[test]
fn state_write_failure_keeps_old_cursor_and_replaying_saved_cards_is_safe() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("t"), PROJECT);
    let (s, _) = f.bind("w", "r", "a");
    let temporary = f
        .dir("w")
        .join("sync-states-v2")
        .join(format!("{}.syncing", s.scope.key()));
    fs::create_dir(&temporary).unwrap();
    assert!(handle(
        &f.root,
        "w",
        Operation::Apply {
            session: s.clone(),
            items: vec![item("a", "收到", 1, false)],
            cursor: 1
        }
    )
    .is_err());
    assert_eq!(
        super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards
            .len(),
        1
    );
    assert_eq!(f.op("w", Operation::Check(s.clone())).cursor, 0);
    fs::remove_dir(&temporary).unwrap();
    let v = f.op(
        "w",
        Operation::Apply {
            session: s,
            items: vec![item("a", "收到", 1, false)],
            cursor: 1,
        },
    );
    assert_eq!(v.cursor, 1);
    assert!(v.conflicts.is_empty());
}

#[test]
fn workspace_single_flight_is_released_on_failure_or_drop() {
    let id = uuid::Uuid::new_v4().to_string();
    let a = super::runner::InFlight::acquire(&id).unwrap();
    assert!(super::runner::InFlight::acquire(&id).is_err());
    let other = super::runner::InFlight::acquire(&(id.clone() + "other")).unwrap();
    drop(a);
    drop(other);
    assert!(super::runner::InFlight::acquire(&id).is_ok());
}

#[test]
fn full_reconciliation_retains_conflicts_and_deferred_versions_across_restart() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("token"), PROJECT);
    let (session, _) = f.bind("w", "r", "a");
    f.cards("w", |cards| {
        cards.push(card("conflict", "本机当前"));
        cards.extend((1..MAX_CARDS).map(|i| card(&format!("k{i}"), "占用")));
    });
    let original = f.op(
        "w",
        Operation::Apply {
            session: session.clone(),
            items: vec![
                item("conflict", "先前云端", 80, false),
                item("queued", "尚未接收", 81, false),
            ],
            cursor: 81,
        },
    );
    assert_eq!(original.conflicts.len(), 1);
    assert_eq!(original.deferred, 1);
    let aligned = f.op(
        "w",
        Operation::Reconcile {
            session,
            items: vec![item("conflict", "恢复旧版", 1, false)],
            cursor: 1,
        },
    );
    assert_eq!(aligned.cursor, 1);
    assert_eq!(aligned.conflicts.len(), 2);
    assert_eq!(
        aligned.deferred, 0,
        "a missing queued payload becomes a recoverable conflict"
    );
    let (restarted, saved) = f.bind("w", "r", "a");
    let conflict = saved.conflicts.iter().find(|c| c.id == "conflict").unwrap();
    assert_eq!(
        conflict.alternatives,
        vec![item("conflict", "先前云端", 80, false)]
    );
    assert_eq!(conflict.remote, item("conflict", "恢复旧版", 1, false));
    let queued = saved.conflicts.iter().find(|c| c.id == "queued").unwrap();
    assert!(queued.remote_missing);
    assert_eq!(
        queued.alternatives,
        vec![item("queued", "尚未接收", 81, false)]
    );
    assert!(super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .iter()
        .all(|c| c.id != "queued"));
    // A later pull cannot auto-dismiss a recovered alternative even if current local == remote.
    f.op(
        "w",
        Operation::Apply {
            session: restarted.clone(),
            items: vec![item("conflict", "本机当前", 2, false)],
            cursor: 2,
        },
    );
    let preserved = f.op("w", Operation::Check(restarted.clone()));
    assert_eq!(preserved.conflicts.len(), 2);
    assert_eq!(
        preserved
            .conflicts
            .iter()
            .find(|c| c.id == "conflict")
            .unwrap()
            .alternatives
            .len(),
        2
    );
    f.cards("w", |cards| {
        cards.pop();
    });
    f.op(
        "w",
        Operation::Page(Request::Resolve {
            id: "queued".into(),
            choice: "saved:0".into(),
            scope: restarted.scope.key(),
        }),
    );
    let changes = f.op("w", Operation::Prepare(restarted)).changes.unwrap();
    let upload = changes.iter().find(|c| c.id == "queued").unwrap();
    assert_eq!(upload.base_seq, 0);
    assert_eq!(
        upload.payload,
        item("queued", "尚未接收", 81, false).payload
    );
}

#[test]
fn complete_scan_preserves_local_deletion_and_does_not_replace_local_with_old_tombstone() {
    let mut state = State::default();
    let mut cards = vec![];
    apply(
        &mut cards,
        &mut state,
        vec![
            item("deleted", "曾存在", 80, false),
            item("alive", "当前", 81, false),
        ],
        81,
    );
    cards.retain(|c| c.id != "deleted");
    reconciliation::reconcile(
        &mut cards,
        &mut state,
        vec![
            item("deleted", "备份旧版", 1, false),
            item("alive", "", 2, true),
        ],
        2,
    );
    assert_eq!(state.conflicts.len(), 2);
    assert!(state
        .conflicts
        .iter()
        .find(|c| c.id == "deleted")
        .unwrap()
        .local
        .is_none());
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].title, "当前");
}

#[test]
fn complete_scan_rebases_and_replays_an_unchanged_deferred_payload() {
    let mut state = State::default();
    let mut cards: Vec<_> = (0..MAX_CARDS)
        .map(|i| card(&format!("k{i}"), "满"))
        .collect();
    apply(
        &mut cards,
        &mut state,
        vec![item("queued", "待接收", 80, false)],
        80,
    );
    reconciliation::reconcile(
        &mut cards,
        &mut state,
        vec![item("queued", "待接收", 1, false)],
        1,
    );
    assert_eq!(state.deferred["queued"].seq, 1);
    cards.pop();
    apply(&mut cards, &mut state, vec![], 1);
    assert!(state.deferred.is_empty());
    assert!(cards.iter().any(|c| c.id == "queued"));
}

#[test]
fn missing_push_baseline_keeps_a_pending_delete_for_retry() {
    let mut state = State::default();
    ack(
        &[],
        &mut state,
        vec![Ack {
            id: "deleted".into(),
            outcome: "conflict".into(),
            seq: 0,
            current: None,
            payload: String::new(),
            deleted: true,
        }],
    );
    let changes = prepare(&[], &mut state, "device", 1);
    assert_eq!(changes.len(), 1);
    assert!(changes[0].deleted);
    assert_eq!(changes[0].base_seq, 0);
}

#[test]
fn persisted_choices_require_a_new_decision_only_when_cloud_content_changes() {
    for mode in ["incremental", "full", "missing"] {
        let f = Fixture::new();
        f.configure("w", SERVER, Some("token"), PROJECT);
        let (session, _) = f.bind("w", "r", "a");
        f.cards("w", |cards| cards.push(card("a", "本机选择")));
        let reviewed = item("a", "已经确认", 5, false);
        f.op(
            "w",
            Operation::Apply {
                session: session.clone(),
                items: vec![reviewed.clone()],
                cursor: 5,
            },
        );
        f.op(
            "w",
            Operation::Page(Request::Resolve {
                id: "a".into(),
                choice: "local".into(),
                scope: session.scope.key(),
            }),
        );
        let path = f
            .dir("w")
            .join("sync-states-v2")
            .join(format!("{}.json", session.scope.key()));
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(
            saved["state"]["pending_resolutions"]["a"]["selected"],
            payload(&card("a", "本机选择"))
        );
        assert_eq!(
            saved["state"]["pending_resolutions"]["a"]["expected_remote"]["hash"],
            digest(&reviewed.payload)
        );
        let (restarted, _) = f.bind("w", "r", "a");
        let items = vec![item("a", "再次更改", 6, false)];
        let operation = match mode {
            "incremental" => Operation::Apply {
                session: restarted.clone(),
                items,
                cursor: 6,
            },
            "full" => Operation::Reconcile {
                session: restarted.clone(),
                items,
                cursor: 6,
            },
            _ => Operation::Reconcile {
                session: restarted.clone(),
                items: vec![],
                cursor: 0,
            },
        };
        let changed = f.op("w", operation);
        assert_eq!(changed.conflicts.len(), 1, "{mode}");
        assert_eq!(changed.conflicts[0].remote_missing, mode == "missing");
        assert!(f
            .op("w", Operation::Prepare(restarted))
            .changes
            .unwrap()
            .is_empty());
        assert_eq!(
            super::super::dev_memory::read(&f.root, "w")
                .unwrap()
                .library
                .cards[0]
                .title,
            "本机选择"
        );
    }
}

#[test]
fn pending_delete_survives_a_complete_scan_and_same_content_sequence_rollback() {
    let mut state = State::default();
    let mut cards = vec![];
    apply(&mut cards, &mut state, vec![item("a", "初始", 4, false)], 4);
    cards.clear();
    apply(
        &mut cards,
        &mut state,
        vec![item("a", "已确认云端", 5, false)],
        5,
    );
    resolve(&mut cards, &mut state, "a", "local").unwrap();
    let mut restarted: State =
        serde_json::from_slice(&serde_json::to_vec(&state).unwrap()).unwrap();
    reconciliation::reconcile(
        &mut cards,
        &mut restarted,
        vec![item("a", "已确认云端", 1, false)],
        1,
    );
    assert!(cards.is_empty());
    assert!(restarted.conflicts.is_empty());
    let changes = prepare(&cards, &mut restarted, "device", 10);
    assert_eq!(changes.len(), 1);
    assert!(changes[0].deleted);
    assert_eq!(changes[0].base_seq, 1);
    ack(
        &cards,
        &mut restarted,
        vec![Ack {
            id: "a".into(),
            outcome: "accepted".into(),
            seq: 2,
            current: None,
            payload: String::new(),
            deleted: true,
        }],
    );
    assert!(restarted.pending_resolutions.is_empty());
    assert!(prepare(&cards, &mut restarted, "device", 11).is_empty());
}

#[test]
fn a_new_push_conflict_preserves_current_local_and_the_earlier_chosen_version() {
    let mut state = State::default();
    let mut cards = vec![card("a", "用户选择")];
    apply(
        &mut cards,
        &mut state,
        vec![item("a", "已确认云端", 5, false)],
        5,
    );
    resolve(&mut cards, &mut state, "a", "local").unwrap();
    cards[0].title = "随后本机编辑".into();
    ack(
        &cards,
        &mut state,
        vec![Ack {
            id: "a".into(),
            outcome: "conflict".into(),
            seq: 6,
            current: Some(item("a", "云端新编辑", 6, false)),
            payload: payload(&cards[0]),
            deleted: false,
        }],
    );
    assert!(state.pending_resolutions.is_empty());
    assert_eq!(state.conflicts.len(), 1);
    assert_eq!(state.conflicts[0].local, Some(payload(&cards[0])));
    assert_eq!(
        state.conflicts[0].alternatives[0].payload,
        payload(&card("a", "用户选择"))
    );
}

#[test]
fn stale_card_mutations_cannot_write_into_a_new_authenticated_scope() {
    use super::super::dev_memory::{edit_library, read, LibraryEdit};
    let f = Fixture::new();
    f.configure("w", SERVER, Some("alice"), PROJECT);
    let (alice, _) = f.bind("w", "org", "alice");
    f.cards("w", |cards| cards.push(card("shared", "Alice private")));
    let edits = [
        LibraryEdit::Create {
            scope: Some(alice.scope.key()),
            category: "project".into(),
            title: "Alice draft".into(),
            body: "Private".into(),
        },
        LibraryEdit::Update {
            scope: Some(alice.scope.key()),
            id: "shared".into(),
            revision: 1,
            category: "project".into(),
            title: "Alice draft".into(),
            body: "Private".into(),
        },
        LibraryEdit::Remove {
            scope: Some(alice.scope.key()),
            id: "shared".into(),
            revision: 1,
        },
    ];
    f.configure("w", SERVER, Some("bob"), PROJECT);
    let (bob, _) = f.bind("w", "org", "bob");
    f.cards("w", |cards| cards.push(card("shared", "Bob record")));
    for edit in edits {
        assert!(
            edit_library(&f.root, "w", edit).is_err(),
            "stale card editor must not target the newly selected account"
        );
    }
    let memory = read(&f.root, "w").unwrap();
    assert_eq!(memory.library.cards.len(), 1);
    assert_eq!(memory.library.cards[0].title, "Bob record");
    edit_library(
        &f.root,
        "w",
        LibraryEdit::Update {
            scope: Some(bob.scope.key()),
            id: "shared".into(),
            revision: 1,
            category: "project".into(),
            title: "Bob edited".into(),
            body: "New body".into(),
        },
    )
    .unwrap();
    assert_eq!(
        read(&f.root, "w").unwrap().library.cards[0].title,
        "Bob edited"
    );
}

#[test]
fn stale_handoff_selection_cannot_preview_another_accounts_matching_card() {
    use super::super::dev_memory::{selected_handoff, CardSelection, HandoffSelection};
    let f = Fixture::new();
    f.configure("w", SERVER, Some("alice"), PROJECT);
    let (alice, _) = f.bind("w", "org", "alice");
    f.cards("w", |cards| cards.push(card("shared", "Alice private")));
    let selection = HandoffSelection {
        scope: Some(alice.scope.key()),
        goal: false,
        cards: vec![CardSelection {
            id: "shared".into(),
            revision: 1,
        }],
        transcript: None,
    };
    f.configure("w", SERVER, Some("bob"), PROJECT);
    let (bob, _) = f.bind("w", "org", "bob");
    f.cards("w", |cards| cards.push(card("shared", "Bob private")));
    assert!(
        selected_handoff(&f.root, "w", selection, None).is_err(),
        "a stale selection must not export matching ids from a different account"
    );
    let current = HandoffSelection {
        scope: Some(bob.scope.key()),
        goal: false,
        cards: vec![CardSelection {
            id: "shared".into(),
            revision: 1,
        }],
        transcript: None,
    };
    assert!(selected_handoff(&f.root, "w", current, None)
        .unwrap()
        .text
        .contains("Bob private"));
}

#[test]
fn switching_verified_identity_never_requeues_previous_private_cards() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("alice-token"), PROJECT);
    let (alice, _) = f.bind("w", "org-a", "alice");
    f.op(
        "w",
        Operation::Apply {
            session: alice.clone(),
            items: vec![item("private", "Alice private fixture", 1, false)],
            cursor: 1,
        },
    );
    assert_eq!(
        super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards
            .len(),
        1
    );
    f.configure("w", SERVER, Some("bob-token"), PROJECT);
    assert!(
        super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards
            .is_empty(),
        "changed credential must hide the old identity before authentication"
    );
    let (bob, _) = f.bind("w", "org-b", "bob");
    assert!(
        f.op("w", Operation::Prepare(bob))
            .changes
            .unwrap()
            .is_empty(),
        "new identity must never upload another account's card"
    );
    f.configure("w", SERVER, Some("alice-refreshed"), PROJECT);
    let (alice, _) = f.bind("w", "org-a", "alice");
    assert_eq!(
        super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards[0]
            .title,
        "Alice private fixture"
    );
    assert!(f
        .op("w", Operation::Prepare(alice))
        .changes
        .unwrap()
        .is_empty());
}

#[test]
fn body_isolation_covers_realm_server_project_logout_and_other_workspaces() {
    let f = Fixture::new();
    f.configure("w", SERVER, Some("token"), PROJECT);
    let (original, _) = f.bind("w", "org-a", "alice");
    f.op(
        "w",
        Operation::Apply {
            session: original.clone(),
            items: vec![item("private", "Original secret", 1, false)],
            cursor: 1,
        },
    );
    f.configure("other-workspace", SERVER, None, PROJECT);
    let (other_workspace, _) = f.bind("other-workspace", "org-a", "alice");
    f.op(
        "other-workspace",
        Operation::Apply {
            session: other_workspace,
            items: vec![item("other-private", "Other workspace secret", 2, false)],
            cursor: 2,
        },
    );
    for (server, realm, project) in [
        (SERVER, "org-b", PROJECT.to_string()),
        ("https://elsewhere.example", "org-a", PROJECT.to_string()),
        (SERVER, "org-a", "b".repeat(64)),
    ] {
        f.configure("w", server, Some("changed-token"), &project);
        let (session, _) = f.bind("w", realm, "alice");
        assert!(super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards
            .is_empty());
        assert!(f
            .op("w", Operation::Prepare(session))
            .changes
            .unwrap()
            .is_empty());
        assert!(
            super::super::dev_memory::read(&f.root, "other-workspace")
                .unwrap()
                .library
                .cards
                .is_empty(),
            "global credential changes invalidate other workspace views too"
        );
    }
    f.configure("w", SERVER, Some("restored"), PROJECT);
    let (_, restored) = f.bind("w", "org-a", "alice");
    assert_eq!(restored.cursor, 1);
    f.op(
        "w",
        Operation::Page(Request::Configure {
            enabled: false,
            server: SERVER.into(),
            token: Some(String::new()),
            project_id: PROJECT.into(),
        }),
    );
    assert!(super::super::dev_memory::read(&f.root, "w")
        .unwrap()
        .library
        .cards
        .is_empty());
    f.cards("w", |cards| {
        cards.push(card("offline", "Written after logout"))
    });
    f.configure("w", SERVER, Some("restored-again"), PROJECT);
    let (session, view) = f.bind("w", "org-a", "alice");
    let memory = super::super::dev_memory::read(&f.root, "w").unwrap();
    assert_eq!(memory.library.cards.len(), 1);
    assert_eq!(memory.library.cards[0].title, "Original secret");
    assert_eq!(view.local_cards.len(), 1);
    assert_eq!(view.local_cards[0].title, "Written after logout");
    assert!(f
        .op("w", Operation::Prepare(session))
        .changes
        .unwrap()
        .is_empty());
    let serialized = serde_json::to_string(&memory).unwrap();
    let projected: serde_json::Value = serde_json::from_str(&serialized).unwrap();
    assert_eq!(projected["cardScope"], original.scope.key());
    assert!(!serialized.contains("Other workspace secret"));
    assert!(!serialized.contains("Written after logout"));
    assert!(!serialized.contains("card_vault"));
}

#[test]
fn explicit_local_import_is_revision_checked_scoped_idempotent_and_preserves_provenance() {
    use super::super::dev_memory::CardSelection;
    let f = Fixture::new();
    f.cards("w", |cards| cards.push(card("local", "Offline selected")));
    f.configure("w", SERVER, Some("alice"), PROJECT);
    let (alice, view) = f.bind("w", "org-a", "alice");
    assert_eq!(view.local_cards.len(), 1);
    assert_eq!(view.pending, 0);
    assert!(handle(
        &f.root,
        "w",
        Operation::Page(Request::ImportLocal {
            scope: alice.scope.key(),
            cards: vec![CardSelection {
                id: "local".into(),
                revision: 0
            }]
        })
    )
    .is_err());
    let request = || {
        Operation::Page(Request::ImportLocal {
            scope: alice.scope.key(),
            cards: vec![CardSelection {
                id: "local".into(),
                revision: 1,
            }],
        })
    };
    f.op("w", request());
    f.op("w", request());
    assert_eq!(
        super::super::dev_memory::read(&f.root, "w")
            .unwrap()
            .library
            .cards
            .len(),
        1
    );
    let changes = f
        .op("w", Operation::Prepare(alice.clone()))
        .changes
        .unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].base_seq, 0);
    let vault: serde_json::Value =
        serde_json::from_slice(&fs::read(f.dir("w").join("card-vault-v2.json")).unwrap()).unwrap();
    assert_eq!(vault["local"][0]["title"], "Offline selected");
    assert_eq!(
        vault["scopes"][alice.scope.key()]["imports"]["local"]["source"],
        "local-explicit-selection"
    );
    assert_eq!(
        vault["scopes"][alice.scope.key()]["imports"]["local"]["source_revision"],
        1
    );
    f.configure("w", SERVER, Some("bob"), PROJECT);
    let (bob, _) = f.bind("w", "org-a", "bob");
    assert!(
        handle(&f.root, "w", request()).is_err(),
        "a stale import approval cannot cross accounts"
    );
    assert!(f
        .op("w", Operation::Prepare(bob))
        .changes
        .unwrap()
        .is_empty());
}

#[test]
fn legacy_library_and_baselines_are_preserved_but_never_adopted_by_first_authenticated_account() {
    let f = Fixture::new();
    fs::create_dir_all(f.dir("w").join("history")).unwrap();
    write_json(&f.dir("w").join("library.json"), &serde_json::json!({"cards": [card("legacy", "Unowned old account")], "aliases": {"test":"preserved"}})).unwrap();
    let old = serde_json::json!({"cursor":55,"hlc_ms":0,"hlc_counter":0,"synced":{"legacy":{"seq":55,"hash":"old","deleted":false}},"conflicts":[]});
    write_json(&f.dir("w").join("sync.json"), &old).unwrap();
    let scope = Scope {
        server: SERVER.into(),
        identity: Identity {
            realm: "realm".into(),
            user_id: "new-account".into(),
        },
        project: PROJECT.into(),
    };
    fs::create_dir_all(f.dir("w").join("sync-states")).unwrap();
    let old_state_path = f
        .dir("w")
        .join("sync-states")
        .join(format!("{}.json", scope.key()));
    write_json(
        &old_state_path,
        &serde_json::json!({"scope":scope,"state":old}),
    )
    .unwrap();
    let old_state = fs::read(&old_state_path).unwrap();
    f.configure("w", SERVER, Some("new-token"), PROJECT);
    let (session, view) = f.bind("w", "realm", "new-account");
    assert_eq!(view.cursor, 0);
    assert_eq!(view.local_cards[0].title, "Unowned old account");
    assert!(
        f.op("w", Operation::Prepare(session))
            .changes
            .unwrap()
            .is_empty(),
        "untrusted old baseline cannot create uploads or deletions"
    );
    let memory = super::super::dev_memory::read(&f.root, "w").unwrap();
    assert!(memory.library.cards.is_empty());
    assert_eq!(memory.library.aliases["test"], "preserved");
    assert_eq!(fs::read(&old_state_path).unwrap(), old_state);
    let legacy: serde_json::Value =
        serde_json::from_slice(&fs::read(f.dir("w").join("library.json")).unwrap()).unwrap();
    assert_eq!(legacy["cards"], serde_json::json!([]));
    let vault: serde_json::Value =
        serde_json::from_slice(&fs::read(f.dir("w").join("card-vault-v2.json")).unwrap()).unwrap();
    assert_eq!(vault["local"][0]["title"], "Unowned old account");
}
