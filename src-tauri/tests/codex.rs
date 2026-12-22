use helm_lib::acp::{codex, AcpConfigChoice, AcpManager, AcpStartArgs};
use helm_lib::harness::AcpLaunch;
use helm_lib::protocol::SessionEvent;
use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

fn launch(bin: PathBuf) -> AcpLaunch {
    AcpLaunch {
        bin,
        args: vec!["app-server".into(), "--stdio".into()],
        env: std::env::vars().filter(|(key, _)| key == "PATH").collect(),
    }
}
fn args() -> AcpStartArgs {
    AcpStartArgs {
        tab_id: "main".into(),
        cwd: std::env::temp_dir(),
        resume_session_id: None,
        resume_without_replay: false,
        dangerously_skip_permissions: false,
        initial_config: vec![],
    }
}
fn client() -> (AcpManager, UnboundedReceiver<SessionEvent>) {
    let (tx, rx) = unbounded_channel();
    (
        AcpManager::new(Arc::new(move |_, e| {
            let _ = tx.send(e);
        })),
        rx,
    )
}
async fn event(rx: &mut UnboundedReceiver<SessionEvent>) -> SessionEvent {
    let e = tokio::time::timeout(Duration::from_secs(20), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        !matches!(e, SessionEvent::Exit { .. } | SessionEvent::AcpError { .. }),
        "{e:?}"
    );
    e
}
async fn through_turn_end(rx: &mut UnboundedReceiver<SessionEvent>) -> Vec<SessionEvent> {
    let mut events = vec![];
    loop {
        let next = event(rx).await;
        let end = matches!(next, SessionEvent::AcpTurnEnd { .. });
        events.push(next);
        if end {
            return events;
        }
    }
}

async fn through_resolved_and_end(rx: &mut UnboundedReceiver<SessionEvent>) -> Vec<SessionEvent> {
    let mut events = through_turn_end(rx).await;
    while !events.iter().any(|event| matches!(
        event,
        SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "codex_question_resolved"
    )) {
        events.push(event(rx).await);
    }
    events
}
async fn next_question(rx: &mut UnboundedReceiver<SessionEvent>) -> serde_json::Value {
    loop {
        if let SessionEvent::AcpUpdate { update } = event(rx).await {
            if update["sessionUpdate"] == "codex_question" {
                return update;
            }
        }
    }
}
fn question_answers(ids: &[String]) -> HashMap<String, String> {
    HashMap::from([
        (ids[0].clone(), "B".to_string()),
        (ids[1].clone(), "自由答案".to_string()),
    ])
}
async fn start_ultra(manager: &AcpManager, rx: &mut UnboundedReceiver<SessionEvent>) {
    manager.start(args(), &mock()).await.unwrap();
    assert!(matches!(
        event(rx).await,
        SessionEvent::AcpReady { .. }
    ));
    manager
        .set_config("main", "thought_level", "ultra")
        .await
        .unwrap();
    assert!(matches!(
        event(rx).await,
        SessionEvent::AcpConfig { .. }
    ));
}

#[tokio::test]
#[ignore = "Uses locally installed Codex with an isolated empty home. No model prompt."]
async fn isolated_local_codex() {
    let mut cli = launch("codex".into());
    let temp = std::env::temp_dir().join(format!("helm-test-codex-{}", std::process::id()));
    std::fs::create_dir(&temp).unwrap();
    for name in ["HOME", "CODEX_HOME"] {
        cli.env.insert(name.into(), temp.display().to_string());
    }
    let history = codex::history(&cli, None, None, None, true).await.unwrap();
    assert_eq!(history["data"].as_array().unwrap().len(), 0);
    assert!(!codex::models(&cli).await.unwrap().is_empty());
    let (manager, mut rx) = client();
    manager
        .start(
            AcpStartArgs {
                cwd: temp.clone(),
                ..args()
            },
            &cli,
        )
        .await
        .unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpReady { .. }
    ));
    assert!(manager.stop_and_wait("main", Duration::from_secs(4)).await);
    std::fs::remove_dir_all(temp).unwrap();
}
fn mock() -> AcpLaunch {
    launch(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/mock-codex.mjs"))
}

#[tokio::test]
async fn automatic_titles_use_only_luna_and_leave_the_main_turn_alone() {
    for case in ["preferred", "missing", "retry", "substituted", "failed", "renamed", "none"] {
        let (manager, mut rx) = client();
        let mut cli = mock();
        cli.env.insert("MOCK_CODEX_TITLE".into(), case.into());
        manager.start(args(), &cli).await.unwrap();
        assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { .. }));
        manager.set_config("main", "thought_level", "ultra").await.unwrap();
        assert!(matches!(event(&mut rx).await, SessionEvent::AcpConfig { .. }));
        for text in ["Check login", "Follow up"] {
            manager.prompt("main", text, &[]).await.unwrap();
            let mut titles = 0;
            for e in through_turn_end(&mut rx).await {
                match e {
                    SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "session_info_update" => {
                        assert_eq!(update["sessionId"], "fresh");
                        assert_eq!(update["title"], "Login review");
                        titles += 1;
                    }
                    SessionEvent::AcpUpdate { update } => {
                        assert_eq!(update["sessionUpdate"], "codex_turn");
                        assert_eq!(update["turnId"], text);
                    }
                    SessionEvent::AcpTurnEnd { .. } => {}
                    other => panic!("unexpected event in {case}: {other:?}"),
                }
            }
            let generated = text == "Check login" && !matches!(case, "failed" | "renamed" | "none");
            assert_eq!(titles, usize::from(generated), "{case}");
        }
        manager.stop_all();
    }
}

#[tokio::test]
async fn chat_approval_image_usage_and_cancel() {
    let (manager, mut rx) = client();
    assert!(manager.query_codex_usage().await.is_none());
    manager.start(args(), &mock()).await.unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpReady {
            supports_images: true,
            ..
        }
    ));
    let quota = manager.query_codex_usage().await.expect("a running session answers");
    assert!((quota.groups[0].buckets[0].remaining_fraction - 0.66).abs() < 1e-9);
    manager
        .set_config("main", "thought_level", "ultra")
        .await
        .unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpConfig { .. }
    ));
    manager
        .prompt(
            "main",
            "go",
            &[helm_lib::protocol::ImageInput {
                media_type: "image/png".into(),
                data: "YQ==".into(),
            }],
        )
        .await
        .unwrap();
    let mut seen = vec![];
    loop {
        match event(&mut rx).await {
            SessionEvent::AcpPermission { request_id, .. } => manager
                .respond_permission("main", &request_id, Some("accept"))
                .await
                .unwrap(),
            SessionEvent::AcpUpdate { update } => seen.push(update),
            SessionEvent::AcpTurnEnd { usage, .. } => {
                assert_eq!(usage.unwrap()["outputTokens"], 5);
                break;
            }
            _ => panic!(),
        }
    }
    assert_eq!(seen.len(), 6);
    assert_eq!(seen[0]["content"]["text"], "你好");
    assert_eq!(seen[1]["sessionUpdate"], "agent_message_done");
    assert_eq!(seen[3]["rawOutput"], "/tmp");
    assert_eq!(seen[5]["sessionUpdate"], "codex_turn");
    manager.prompt("main", "stop", &[]).await.unwrap();
    manager.cancel("main").await.unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpUpdate { update } if update["turnId"] == "stop"));
    assert!(
        matches!(event(&mut rx).await,SessionEvent::AcpTurnEnd{stop_reason,..} if stop_reason=="cancelled")
    );
    manager.stop_all();
}

#[tokio::test]
async fn manual_compaction_uses_native_request_and_waits_for_completion() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;
    manager.prompt("main", "/compact", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["sessionUpdate"] == "context_compacted")));
    manager.stop_all();
}

#[tokio::test]
async fn reports_each_file_in_a_completed_codex_patch() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;
    manager.prompt("main", "multi-file-edit", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    let changes = events.iter().find_map(|event| match event {
        SessionEvent::AcpUpdate { update } if update["toolCallId"] == "patch" && update["status"] == "completed" => {
            update["rawInput"]["fileChanges"].as_array()
        }
        _ => None,
    }).expect("completed edit carries per-file patches");
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0]["path"], "/tmp/edited.ts");
    assert!(changes[0]["diff"].as_str().unwrap().contains("+after"));
    assert_eq!(changes[1]["kind"]["type"], "add");
    assert_eq!(changes[1]["diff"], "new file\n");
    manager.stop("main");
}

#[tokio::test]
async fn steers_the_active_codex_turn_with_text_and_image() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;
    assert!(manager.steer("main", "too early", &[]).await.is_err());
    manager.prompt("main", "steerable", &[]).await.unwrap();
    loop {
        if matches!(event(&mut rx).await, SessionEvent::AcpUpdate { update }
            if update["content"]["text"] == "Ready to steer") {
            break;
        }
    }
    let image = helm_lib::protocol::ImageInput { media_type: "image/png".into(), data: "YQ==".into() };
    manager.steer("main", "focus on tests", &[image]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "Steered")));
    assert!(manager.steer("main", "too late", &[]).await.is_err());
    manager.stop("main");
}

#[tokio::test]
async fn resume_and_model_list_can_complete_out_of_order() {
    let mut cli = mock();
    cli.env.insert("MOCK_RESUME_BARRIER".into(), "1".into());
    let (manager, mut rx) = client();
    let mut resume = args();
    resume.resume_session_id = Some("saved".into());
    resume.resume_without_replay = true;
    resume.initial_config.push(AcpConfigChoice { config_id: "mode".into(), value: "ask".into() });
    manager.start(resume, &cli).await.unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { session_id, .. } if session_id == "saved"));
    manager.stop_all();
}

#[tokio::test]
async fn history_paging_fork_and_ephemeral_side_chat() {
    let cli = mock();
    let page = codex::history(&cli, None, None, None, true).await.unwrap();
    assert_eq!(page["data"][0]["modifiedAtMs"], 123000);
    assert!(!page.to_string().contains("private"));
    let quota = codex::usage(&cli).await.unwrap();
    assert!((quota.groups[0].buckets[0].remaining_fraction - 0.66).abs() < 0.001);
    let id = codex::fork(&cli, &std::env::temp_dir(), "saved", None)
        .await
        .unwrap();
    assert_eq!(id, "fork");
    let middle = codex::fork(&cli, &std::env::temp_dir(), "saved", Some("history-turn")).await.unwrap();
    assert_eq!(middle, "middle");
    let (manager, mut rx) = client();
    manager
        .start(
            AcpStartArgs {
                resume_session_id: Some(id.clone()),
                initial_config: vec![AcpConfigChoice {
                    config_id: "mode".into(),
                    value: "ask".into(),
                }],
                ..args()
            },
            &cli,
        )
        .await
        .unwrap();
    for (kind, text, inline) in [
        ("user_message_chunk", "历史输入", false),
        ("agent_message_chunk", "历史回复", false),
        (
            "user_message_chunk",
            "问：接入范围？\n答：侧边聊天\n\n问：导入方式？\n答：选中导入\n保留原记录",
            true,
        ),
    ] {
        assert!(matches!(event(&mut rx).await, SessionEvent::AcpUpdate { update }
            if update["sessionUpdate"] == kind && update["content"]["text"] == text
                && update["inlineReply"].as_bool().unwrap_or(false) == inline));
    }
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpUpdate { update }
        if update["turnId"] == "history-turn" && update["canRevert"] == true));
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpReady { loaded: true, .. }
    ));
    assert!(manager.revert_codex("main", "wrong", "history-turn").await.is_err());
    manager.revert_codex("main", &id, "history-turn").await.unwrap();
    manager
        .start(
            AcpStartArgs {
                tab_id: "btw:main:side".into(),
                resume_session_id: Some(id),
                ..args()
            },
            &cli,
        )
        .await
        .unwrap();
    assert!(
        matches!(event(&mut rx).await,SessionEvent::AcpReady{session_id,loaded:false,..} if session_id=="side")
    );
    manager.stop_all();
}


#[tokio::test]
async fn collaboration_mode_and_blocking_questions() {
    let (manager, mut rx) = client();
    manager.start(args(), &mock()).await.unwrap();
    let SessionEvent::AcpReady { config_options, .. } = event(&mut rx).await else {
        panic!()
    };
    assert_eq!(config_options[3]["id"], "collaboration");
    assert_eq!(config_options[3]["currentValue"], "default");
    manager
        .set_config("main", "collaboration", "plan")
        .await
        .unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpConfig { .. }
    ));
    manager
        .set_config("main", "thought_level", "ultra")
        .await
        .unwrap();
    let SessionEvent::AcpConfig { config_options } = event(&mut rx).await else {
        panic!()
    };
    assert_eq!(config_options[1]["currentValue"], "demo");
    assert_eq!(config_options[2]["currentValue"], "ultra");
    assert_eq!(config_options[3]["currentValue"], "plan");

    manager.prompt("main", "questions", &[]).await.unwrap();
    let question = next_question(&mut rx).await;
    assert_eq!(question["blocking"], true);
    assert_eq!(question["asyncMessage"], false);
    assert_eq!(question["questions"][0]["id"], "choice");
    assert_eq!(question["questions"][1]["id"], "secret");
    assert_eq!(question["questions"][0]["question"], "同样的问题？");
    assert_eq!(question["questions"][1]["question"], "同样的问题？");
    assert_eq!(question["questions"][0]["options"][0]["label"], "A");
    assert_eq!(question["questions"][1]["options"].as_array().unwrap().len(), 0);
    let request_id = question["requestId"].as_str().unwrap().to_string();
    for invalid in [
        HashMap::from([("choice".to_string(), "A".to_string())]),
        HashMap::from([
            ("choice".to_string(), "A".to_string()),
            ("secret".to_string(), "  ".to_string()),
        ]),
        HashMap::from([
            ("choice".to_string(), "A".to_string()),
            ("unknown".to_string(), "x".to_string()),
        ]),
    ] {
        assert!(matches!(
            manager
                .answer_codex("main", &request_id, Some(invalid), false)
                .await,
            Err(helm_lib::session::SessionError::Refused(_))
        ));
    }
    manager
        .answer_codex(
            "main",
            &request_id,
            Some(HashMap::from([
                ("choice".to_string(), "A".to_string()),
                ("secret".to_string(), "sensitive-value".to_string()),
            ])),
            false,
        )
        .await
        .unwrap();
    let events = through_resolved_and_end(&mut rx).await;
    let resolved: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "codex_question_resolved" =>
            {
                Some(update)
            }
            _ => None,
        })
        .collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0]["requestId"], request_id);
    assert_eq!(resolved[0]["followUp"], false);
    assert_eq!(
        resolved[0]["text"],
        "问：同样的问题？\n答：A\n\n问：同样的问题？\n答：已隐藏"
    );
    assert!(!serde_json::to_string(&events).unwrap().contains("sensitive-value"));
    assert!(!events.iter().any(|event| matches!(
        event,
        SessionEvent::PermissionCancelled { request_id: cancelled } if *cancelled == request_id
    )));

    manager
        .set_config("main", "collaboration", "default")
        .await
        .unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpConfig { .. }
    ));
    manager.prompt("main", "after-plan", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(matches!(
        events.last(),
        Some(SessionEvent::AcpTurnEnd { .. })
    ));
    manager.stop_all();
}

#[tokio::test]
async fn question_skip_server_resolution_and_cancel() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;

    manager.prompt("main", "skipquestions", &[]).await.unwrap();
    let question = next_question(&mut rx).await;
    assert_eq!(question["blocking"], false);
    assert_eq!(question["asyncMessage"], false);
    let request_id = question["requestId"].as_str().unwrap().to_string();
    manager
        .answer_codex("main", &request_id, None, false)
        .await
        .unwrap();
    let events = through_resolved_and_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(
        event,
        SessionEvent::AcpUpdate { update }
            if update["sessionUpdate"] == "codex_question_resolved"
                && update["requestId"] == request_id
                && update["text"].is_null()
                && update["followUp"] == false
    )));

    manager
        .prompt("main", "resolvequestions", &[])
        .await
        .unwrap();
    let events = through_turn_end(&mut rx).await;
    let resolved_request = events
        .iter()
        .find_map(|event| match event {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "codex_question" =>
            {
                Some(update["requestId"].as_str().unwrap().to_string())
            }
            _ => None,
        })
        .unwrap();
    assert!(events.iter().any(|event| matches!(
        event,
        SessionEvent::PermissionCancelled { request_id } if *request_id == resolved_request
    )));
    assert!(matches!(
        manager
            .answer_codex(
                "main",
                &resolved_request,
                Some(HashMap::from([("resolved-choice".to_string(), "晚答案".to_string())])),
                false,
            )
            .await,
        Err(helm_lib::session::SessionError::UnknownRequest(_))
    ));

    manager
        .prompt("main", "cancelquestions", &[])
        .await
        .unwrap();
    let question = next_question(&mut rx).await;
    let cancelled_request = question["requestId"].as_str().unwrap().to_string();
    manager.cancel("main").await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(
        event,
        SessionEvent::PermissionCancelled { request_id } if *request_id == cancelled_request
    )));
    assert!(matches!(
        events.last(),
        Some(SessionEvent::AcpTurnEnd { stop_reason, .. }) if stop_reason == "cancelled"
    ));
    assert!(matches!(
        manager
            .answer_codex(
                "main",
                &cancelled_request,
                Some(HashMap::from([("cancel-choice".to_string(), "晚答案".to_string())])),
                false,
            )
            .await,
        Err(helm_lib::session::SessionError::UnknownRequest(_))
    ));
    manager.stop_all();
}

#[tokio::test]
async fn async_questions_steer_idle_followup_and_skip() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;

    manager.prompt("main", "asyncq", &[]).await.unwrap();
    let mut question_events = vec![];
    let question = loop {
        let next = event(&mut rx).await;
        if let SessionEvent::AcpUpdate { update } = &next {
            if update["sessionUpdate"] == "codex_question" {
                break update.clone();
            }
        }
        question_events.push(next);
    };
    assert_eq!(question["blocking"], false);
    assert_eq!(question["asyncMessage"], true);
    let ids: Vec<String> = question["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|question| question["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        ids,
        vec![
            serde_json::json!(["request_user_input_async", "call_async", 0]).to_string(),
            serde_json::json!(["request_user_input_async", "call_async", 1]).to_string(),
        ]
    );
    assert_eq!(question["questions"][0]["options"][0]["label"], "A");
    assert_eq!(question["questions"][1]["options"].as_array().unwrap().len(), 0);
    let request_id = question["requestId"].as_str().unwrap().to_string();
    manager
        .answer_codex("main", &request_id, Some(question_answers(&ids)), false)
        .await
        .unwrap();
    assert!(matches!(
        manager
            .answer_codex("main", &request_id, Some(question_answers(&ids)), false)
            .await,
        Err(helm_lib::session::SessionError::UnknownRequest(_))
    ));
    let mut events = question_events;
    events.extend(through_resolved_and_end(&mut rx).await);
    let resolved: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "codex_question_resolved" =>
            {
                Some(update)
            }
            _ => None,
        })
        .collect();
    assert_eq!(resolved.len(), 1);
    assert!(!events.iter().any(|event| matches!(
        event,
        SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "codex_question"
    )));
    assert_eq!(resolved[0]["followUp"], false);
    assert_eq!(
        events.iter().filter(|event| matches!(
            event,
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "agent_message_chunk"
                    && update["content"]["text"] == "选择？\n- A\n- B\n\n补充？"
        )).count(),
        1
    );
    assert_eq!(
        resolved[0]["text"],
        "问：选择？\n答：B\n\n问：补充？\n答：自由答案"
    );

    manager.prompt("main", "idleasync", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    let idle_question = events
        .iter()
        .find_map(|event| match event {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "codex_question" =>
            {
                Some(update.clone())
            }
            _ => None,
        })
        .unwrap();
    let idle_ids: Vec<String> = idle_question["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|question| question["id"].as_str().unwrap().to_string())
        .collect();
    assert!(idle_ids[0].contains("call_idle"));
    let idle_request = idle_question["requestId"].as_str().unwrap().to_string();

    manager.prompt("main", "questionsdefault", &[]).await.unwrap();
    let blocking = next_question(&mut rx).await;
    let blocking_ids: Vec<String> = blocking["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|question| question["id"].as_str().unwrap().to_string())
        .collect();
    let error = manager
        .answer_codex(
            "main",
            &idle_request,
            Some(question_answers(&idle_ids)),
            true,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        helm_lib::session::SessionError::Refused(message)
            if message == "上一轮的问题，请等当前任务结束后再提交"
    ));
    manager
        .answer_codex(
            "main",
            blocking["requestId"].as_str().unwrap(),
            Some(HashMap::from([
                (blocking_ids[0].clone(), "A".to_string()),
                (blocking_ids[1].clone(), "sensitive-value".to_string()),
            ])),
            false,
        )
        .await
        .unwrap();
    let _ = through_resolved_and_end(&mut rx).await;

    manager
        .answer_codex(
            "main",
            &idle_request,
            Some(question_answers(&idle_ids)),
            true,
        )
        .await
        .unwrap();
    let events = through_resolved_and_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(
        event,
        SessionEvent::AcpUpdate { update }
            if update["sessionUpdate"] == "codex_question_resolved"
                && update["requestId"] == idle_request
                && update["followUp"] == true
    )));

    manager.prompt("main", "idleasync", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    let skipped = events
        .iter()
        .find_map(|event| match event {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "codex_question" =>
            {
                Some(update["requestId"].as_str().unwrap().to_string())
            }
            _ => None,
        })
        .unwrap();
    manager
        .answer_codex("main", &skipped, None, false)
        .await
        .unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpUpdate { update }
            if update["sessionUpdate"] == "codex_question_resolved"
                && update["requestId"] == skipped
                && update["text"].is_null()
                && update["followUp"] == false
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(150), rx.recv())
            .await
            .is_err()
    );
    manager.stop_all();
}

// Explicit opt-in only. One user prompt; replay, lookup and quota perform no inference.
#[tokio::test]
#[ignore = "Requires explicit authorization. Uses the logged-in Codex account and one real prompt."]
async fn real_codex_one_turn() {
    let mut cli = launch("codex".into());
    cli.env = std::env::vars()
        .filter(|(key, _)| {
            matches!(
                key.as_str(),
                "PATH"
                    | "HOME"
                    | "USER"
                    | "SHELL"
                    | "TMPDIR"
                    | "LANG"
                    | "HTTPS_PROXY"
                    | "HTTP_PROXY"
                    | "NO_PROXY"
            )
        })
        .collect();
    let temp = std::env::temp_dir().join(format!("helm-codex-turn-{}", std::process::id()));
    std::fs::create_dir(&temp).unwrap();
    let (manager, mut rx) = client();
    manager
        .start(
            AcpStartArgs {
                cwd: temp.clone(),
                ..args()
            },
            &cli,
        )
        .await
        .unwrap();
    let SessionEvent::AcpReady { session_id, .. } = event(&mut rx).await else {
        panic!()
    };
    manager
        .prompt(
            "main",
            "Helm integration test. Do not use tools. Reply with only HELM_OK.",
            &[],
        )
        .await
        .unwrap();
    let mut answer = String::new();
    loop {
        let next = tokio::time::timeout(Duration::from_secs(100), rx.recv())
            .await
            .unwrap()
            .unwrap();
        match next {
            SessionEvent::AcpUpdate { update }
                if update["sessionUpdate"] == "agent_message_chunk" =>
            {
                answer.push_str(update["content"]["text"].as_str().unwrap())
            }
            SessionEvent::AcpTurnEnd { stop_reason, .. } => {
                assert_eq!(stop_reason, "end_turn");
                break;
            }
            SessionEvent::AcpError { message, .. } => panic!("{message}"),
            SessionEvent::Exit { .. } | SessionEvent::AcpPermission { .. } => {
                panic!("Unexpected exit or tool request")
            }
            _ => (),
        }
    }
    assert_eq!(answer.trim(), "HELM_OK");
    println!("Stream returned HELM_OK");
    assert!(manager.stop_and_wait("main", Duration::from_secs(4)).await);
    let page = codex::history(&cli, Some(vec![session_id.clone()]), None, None, false)
        .await
        .unwrap();
    assert_eq!(page["data"][0]["id"], session_id);
    manager
        .start(
            AcpStartArgs {
                cwd: temp.clone(),
                resume_session_id: Some(session_id),
                ..args()
            },
            &cli,
        )
        .await
        .unwrap();
    let mut replayed = false;
    loop {
        match event(&mut rx).await {
            SessionEvent::AcpReady { loaded: true, .. } => break,
            SessionEvent::AcpUpdate { update } if update["content"]["text"] == "HELM_OK" => {
                replayed = true
            }
            _ => (),
        }
    }
    assert!(replayed);
    println!("History and resume passed");
    assert!(manager.stop_and_wait("main", Duration::from_secs(4)).await);
    std::fs::remove_dir(temp).ok();
    assert!(!codex::usage(&cli).await.unwrap().groups.is_empty());
}
