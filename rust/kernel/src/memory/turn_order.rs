use super::*;

/// A departure can strand a child. An arrival can displace its parent or
/// give a previously parentless Turn a predecessor. Later heads never count.
pub(super) fn move_head(
    state: &mut KernelState,
    id: &str,
    head: &str,
    updated_at: EpochMs,
) -> KernelResult<()> {
    let turn = state
        .turns
        .get(id)
        .ok_or_else(|| missing("turn_not_found", "run turn does not exist"))?;
    if updated_at < state.turn_updated_at[id] {
        return Err(KernelError::new(
            "turn_updated_at_regressed",
            "turn update time regressed",
            None,
        ));
    }
    if turn.head_turn_node_hash != head {
        let mut latest_on_branch = None;
        for child_id in &state.turn_order {
            if child_id == id {
                latest_on_branch = Some(id);
                continue;
            }
            let child = &state.turns[child_id];
            if latest_on_branch.is_none() || child.thread_id != turn.thread_id {
                continue;
            }
            let displaced = child.start_turn_node_hash == head
                && (child.parent_turn_id.is_none()
                    || (turn.branch_id == child.branch_id
                        && child.parent_turn_id.as_deref() != latest_on_branch));
            if child.parent_turn_id.as_deref() == Some(id) || displaced {
                return Err(KernelError::new(
                    "kernel_runtime_turn_head_has_dependent_turns",
                    "turn head change would invalidate a later turn's parent",
                    None,
                ));
            }
            if child.branch_id == turn.branch_id && child.head_turn_node_hash == head {
                latest_on_branch = Some(child_id.as_str());
            }
        }
    }
    state
        .turns
        .get_mut(id)
        .expect("validated turn")
        .head_turn_node_hash = head.to_owned();
    state.turn_updated_at.insert(id.to_owned(), updated_at);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicI64, Ordering};

    fn setup(clock: &Arc<AtomicI64>, thread: &str) -> (InMemoryKernel, String) {
        let now = Arc::clone(clock);
        let kernel = InMemoryKernel::with_options(InMemoryKernelOptions {
            now: Some(Arc::new(move || now.load(Ordering::Relaxed))),
        });
        kernel
            .schema_register(TurnTreeSchema {
                schema_id: "schema".into(),
                paths: vec![],
                incorporation_rules: vec![],
            })
            .unwrap();
        let root = kernel
            .thread_create(thread, "schema", "main")
            .unwrap()
            .root_turn_node_hash;
        (kernel, root)
    }

    fn start(kernel: &InMemoryKernel, turn: &TurnRecord) {
        kernel
            .run_create(
                &turn.turn_id,
                &turn.turn_id,
                &turn.branch_id,
                "schema",
                &turn.head_turn_node_hash,
                vec![StepDeclaration {
                    id: "step".into(),
                    metadata: None,
                    deterministic: false,
                    side_effects: false,
                }],
            )
            .unwrap();
    }

    #[test]
    fn ordered_histories() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../spec/conformance/kernel/fixtures/lineage/turn-order.json"
        ))
        .unwrap();
        let input = &fixture["input"];
        let thread = input["threadId"].as_str().unwrap();
        let mut count = 0;
        for (name, variants) in input["matrix"].as_object().unwrap() {
            for variant in variants.as_array().unwrap() {
                let variant_name = variant.as_str().unwrap();
                let variant = &input["variants"][variant_name];
                let ids = variant["ids"].as_array().unwrap();
                let id = |slot: &Value| {
                    ids[usize::try_from(slot.as_u64().unwrap()).unwrap()]
                        .as_str()
                        .unwrap()
                };
                let clock = Arc::new(AtomicI64::new(0));
                let (kernel, root) = setup(&clock, thread);
                let mut nodes = HashMap::from([("R", root)]);
                let mut expected: Vec<TurnRecord> = vec![];
                let mut times = HashMap::new();
                for action in input["histories"][name].as_array().unwrap() {
                    let now = if variant["tied"] == true {
                        &input["tieMs"]
                    } else {
                        &action["atMs"]
                    }
                    .as_i64()
                    .unwrap();
                    clock.store(now, Ordering::Relaxed);
                    let label = action["node"].as_str().unwrap();
                    let result = match action["action"].as_str().unwrap() {
                        "create" => {
                            let turn_id = id(&action["slot"]);
                            let parent = (!action["parent"].is_null())
                                .then(|| id(&action["parent"]).to_owned());
                            let branch = action["branch"].as_str().unwrap();
                            let node = &nodes[label];
                            if name == "archived"
                                && variant_name == "descending"
                                && action["slot"] == 2
                            {
                                let ranked = expected
                                    .iter()
                                    .max_by_key(|t| (times[&t.turn_id], &t.turn_id))
                                    .unwrap();
                                assert_ne!(Some(&ranked.turn_id), parent.as_ref());
                                let error = kernel
                                    .turn_create(
                                        turn_id,
                                        thread,
                                        branch,
                                        Some(ranked.turn_id.clone()),
                                        node,
                                    )
                                    .unwrap_err();
                                assert_eq!(
                                    error.payload.code,
                                    "kernel_runtime_turn_parent_not_immediate_predecessor"
                                );
                                assert!(kernel.turn_get(turn_id).unwrap().is_none());
                            }
                            kernel
                                .turn_create(turn_id, thread, branch, parent.clone(), node)
                                .map(|_| {
                                    expected.push(TurnRecord {
                                        turn_id: turn_id.into(),
                                        thread_id: thread.into(),
                                        branch_id: branch.into(),
                                        parent_turn_id: parent,
                                        start_turn_node_hash: node.clone(),
                                        head_turn_node_hash: node.clone(),
                                    });
                                    times.insert(turn_id.to_owned(), now);
                                })
                        }
                        "fork" => kernel
                            .branch_create("fork", thread, &nodes[label])
                            .map(|_| ()),
                        "checkpoint" => {
                            let turn = &mut expected
                                [usize::try_from(action["slot"].as_u64().unwrap()).unwrap()];
                            start(&kernel, turn);
                            let (_, hash) = kernel
                                .run_complete_step(&turn.turn_id, "step", None, vec![], None)
                                .unwrap();
                            turn.head_turn_node_hash = hash.unwrap();
                            nodes.insert(label, turn.head_turn_node_hash.clone());
                            times.insert(turn.turn_id.clone(), now);
                            kernel
                                .run_complete(&turn.turn_id, RunCompletionStatus::Completed, None)
                                .map(|_| ())
                        }
                        "updateHead" => kernel.turn_update_head(id(&action["slot"]), &nodes[label]),
                        _ => panic!("unexpected action {action}"),
                    };
                    assert_eq!(
                        result.err().map(|e| e.payload.code),
                        action["error"].as_str().map(str::to_owned),
                        "{name} {variant_name} {action}"
                    );
                    for value in ids {
                        let key = value.as_str().unwrap();
                        assert_eq!(
                            kernel.turn_get(key).unwrap().as_ref(),
                            expected.iter().find(|t| t.turn_id == key)
                        );
                    }
                    let state = kernel.lock_state().unwrap();
                    assert_eq!(
                        state.turn_order,
                        expected
                            .iter()
                            .map(|t| t.turn_id.as_str())
                            .collect::<Vec<_>>()
                    );
                    assert_eq!(*state.turn_updated_at, times);
                }
                let committed: Vec<_> = fixture["expected"]["committedSlots"][name]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(id)
                    .collect();
                assert_eq!(kernel.lock_state().unwrap().turn_order, committed);
                count += 1;
            }
        }
        assert_eq!(count, 25);
    }

    #[test]
    fn rollback_restores_order_and_sweep_releases_reused_ids() {
        let clock = Arc::new(AtomicI64::new(10));
        let (kernel, root) = setup(&clock, "thread");
        let first = kernel
            .turn_create("first", "thread", "main", None, &root)
            .unwrap();
        let second = kernel
            .turn_create("second", "thread", "main", Some("first".into()), &root)
            .unwrap();
        let keep = HashSet::from(["first".into()]);
        let sweep_and_replace = |k: &InMemoryKernel| {
            sweep_turns(&mut k.lock_state().unwrap(), &keep);
            k.turn_create("third", "thread", "main", Some("first".into()), &root)?;
            k.turn_create("second", "thread", "main", Some("third".into()), &root)
        };
        kernel
            .transaction(None, None, |k| {
                sweep_and_replace(k)?;
                k.turn_create("first", "thread", "main", None, &root)
            })
            .unwrap_err();
        assert_eq!(kernel.lock_state().unwrap().turn_order, ["first", "second"]);
        assert_eq!(kernel.turn_get("second").unwrap(), Some(second));
        assert!(kernel.turn_get("third").unwrap().is_none());
        kernel.transaction(None, None, sweep_and_replace).unwrap();
        assert_eq!(
            kernel.lock_state().unwrap().turn_order,
            ["first", "third", "second"]
        );
        start(&kernel, &first);
        let before = kernel.run_get("first").unwrap();
        let error = kernel
            .run_complete_step("first", "step", None, vec![], None)
            .unwrap_err();
        assert_eq!(
            error.payload.code,
            "kernel_runtime_turn_head_has_dependent_turns"
        );
        assert_eq!(kernel.run_get("first").unwrap(), before);
        assert_eq!(
            kernel
                .branch_get("main")
                .unwrap()
                .unwrap()
                .head_turn_node_hash,
            root
        );
        assert_eq!(kernel.turn_get("first").unwrap(), Some(first));
        assert_eq!(kernel.lock_state().unwrap().turn_nodes.len(), 1);
        clock.store(9, Ordering::Relaxed);
        assert_eq!(
            kernel
                .turn_update_head("second", &root)
                .unwrap_err()
                .payload
                .code,
            "turn_updated_at_regressed"
        );
        assert_eq!(kernel.lock_state().unwrap().turn_updated_at["second"], 10);
    }

    #[test]
    fn active_run_roots_its_distinct_turn_head_until_checkpoint() {
        let clock = Arc::new(AtomicI64::new(10));
        let (kernel, root) = setup(&clock, "thread");
        let first = kernel
            .turn_create("first", "thread", "main", None, &root)
            .unwrap();
        start(&kernel, &first);
        let (_, node) = kernel
            .run_complete_step("first", "step", None, vec![], None)
            .unwrap();
        let archived = node.unwrap();
        kernel
            .run_complete("first", RunCompletionStatus::Completed, None)
            .unwrap();
        kernel.branch_set_head("main", &root).unwrap();
        clock.store(20, Ordering::Relaxed);
        let subject = kernel
            .turn_create("subject", "thread", "main", None, &root)
            .unwrap();
        kernel.turn_update_head("subject", &archived).unwrap();
        start(&kernel, &subject);
        kernel.maintenance_reclaim().unwrap();
        assert_eq!(
            kernel
                .turn_get("subject")
                .unwrap()
                .unwrap()
                .head_turn_node_hash,
            archived
        );
        assert!(kernel.node_get(&archived).unwrap().is_some());

        // Both sources now match on a fork. A child may choose the older
        // source, and only an update of the named source must fail.
        kernel.branch_create("fork", "thread", &archived).unwrap();
        kernel
            .turn_create("child", "thread", "fork", Some("first".into()), &archived)
            .unwrap();
        assert_eq!(
            kernel
                .turn_update_head("first", &root)
                .unwrap_err()
                .payload
                .code,
            "kernel_runtime_turn_head_has_dependent_turns"
        );
        let event = kernel.store_put(vec![1], None).unwrap();
        let (_, next) = kernel
            .run_complete_step("subject", "step", Some(event), vec![], None)
            .unwrap();
        assert_ne!(next.as_ref(), Some(&archived));
        assert_eq!(
            kernel
                .turn_get("subject")
                .unwrap()
                .unwrap()
                .head_turn_node_hash,
            next.unwrap()
        );
        kernel
            .turn_create("next", "thread", "fork", Some("child".into()), &archived)
            .unwrap();
    }

    #[test]
    fn preemption_uses_worker_time_after_expiry_check_and_rolls_back_regression() {
        let clock = Arc::new(AtomicI64::new(10));
        let (kernel, root) = setup(&clock, "thread");
        kernel
            .turn_create("turn", "thread", "main", None, &root)
            .unwrap();
        let run = kernel
            .run_liveness_create_leased_run(LeasedRunCreateInput {
                branch_id: "main".into(),
                execution_owner_id: "owner".into(),
                lease_expires_at_ms: 100,
                run_id: "run".into(),
                schema_id: "schema".into(),
                start_turn_node_hash: root.clone(),
                steps: vec![StepDeclaration {
                    id: "step".into(),
                    metadata: None,
                    deterministic: false,
                    side_effects: false,
                }],
                turn_id: "turn".into(),
            })
            .unwrap();
        let preempt = || kernel.run_liveness_preempt_expired("run", "other", 100, "expired");
        let objects = kernel.lock_state().unwrap().objects.len();
        clock.store(30, Ordering::Relaxed);
        kernel.turn_update_head("turn", &root).unwrap();
        clock.store(20, Ordering::Relaxed);
        assert_eq!(
            preempt().unwrap_err().payload.code,
            "turn_updated_at_regressed"
        );
        assert_eq!(kernel.run_get("run").unwrap().unwrap(), run);
        assert_eq!(kernel.lock_state().unwrap().objects.len(), objects);
        assert_eq!(kernel.lock_state().unwrap().turn_nodes.len(), 1);
        assert_eq!(
            kernel
                .branch_get("main")
                .unwrap()
                .unwrap()
                .head_turn_node_hash,
            root
        );
        clock.store(40, Ordering::Relaxed);
        let recovered = preempt().unwrap();
        let state = kernel.lock_state().unwrap();
        let node = &state.turn_nodes[&recovered.last_turn_node_hash];
        assert_eq!(node.created_at_ms, 40);
        assert_eq!(
            state.objects[node.event_hash.as_ref().unwrap()].created_at_ms,
            40
        );
        assert_eq!(state.turn_updated_at["turn"], 40);
        assert_eq!(state.runs["run"].updated_at_ms, 40);
    }
}
