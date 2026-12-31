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
                label: None,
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
async fn reports_only_retryable_errors_for_the_active_thread_without_diagnostics() {
    let (manager, mut rx) = client();
    start_ultra(&manager, &mut rx).await;
    manager.prompt("main", "reconnect", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    let retries: Vec<_> = events.iter().filter_map(|event| match event {
        SessionEvent::AcpUpdate { update } if update["sessionUpdate"] == "api_retry" => Some(update),
        _ => None,
    }).collect();
    assert_eq!(retries, [&serde_json::json!({
        "sessionUpdate": "api_retry", "attempt": 2, "maxAttempts": 5, "error": "connection"
    })]);
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "Recovered")));
    manager.stop("main");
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
    let image = helm_lib::protocol::ImageInput { media_type: "image/png".into(), data: "YQ==".into(), label: None };
    manager.steer("main", "focus on tests", &[image]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "Steered")));
    assert!(manager.steer("main", "too late", &[]).await.is_err());
    manager.stop("main");
}

#[tokio::test]
async fn steers_the_active_ephemeral_side_chat_turn() {
    let (manager, mut rx) = client();
    let cli = mock();
    let mut side = args();
    side.tab_id = "btw:main:side".into();
    side.resume_session_id = Some("saved".into());
    side.initial_config.push(AcpConfigChoice { config_id: "thought_level".into(), value: "ultra".into() });
    manager.start(side, &cli).await.unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { session_id, .. } if session_id == "side"));
    assert!(manager.steer("btw:main:side", "too early", &[]).await.is_err());
    manager.prompt("btw:main:side", "steerable", &[]).await.unwrap();
    loop {
        if matches!(event(&mut rx).await, SessionEvent::AcpUpdate { update }
            if update["content"]["text"] == "Ready to steer") {
            break;
        }
    }
    let image = helm_lib::protocol::ImageInput { media_type: "image/png".into(), data: "YQ==".into(), label: None };
    manager.steer("btw:main:side", "focus on tests", &[image]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|event| matches!(event, SessionEvent::AcpUpdate { update }
        if update["content"]["text"] == "Steered")));
    assert!(manager.steer("btw:main:side", "too late", &[]).await.is_err());
    manager.stop("btw:main:side");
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
async fn side_permissions_update_the_existing_ephemeral_thread() {
    let (manager, mut rx) = client();
    let mut cli = mock();
    cli.env.insert("MOCK_CODEX_SIDE_PERMISSIONS".into(), "ok".into());
    let mut side = args();
    side.tab_id = "btw:main:side".into();
    side.resume_session_id = Some("saved".into());
    manager.start(side, &cli).await.unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { session_id, .. } if session_id == "side"));
    for mode in ["full", "ask", "review", "custom"] {
        manager.set_config("btw:main:side", "mode", mode).await.unwrap();
        assert!(matches!(event(&mut rx).await, SessionEvent::AcpConfig { config_options }
            if config_options.as_array().unwrap().iter().any(|option| option["id"] == "mode" && option["currentValue"] == mode)));
        manager.prompt("btw:main:side", &format!("check-permission-{mode}"), &[]).await.unwrap();
        through_turn_end(&mut rx).await;
    }
    manager.stop_all();
}

#[tokio::test]
async fn failed_side_permission_updates_do_not_report_the_new_mode() {
    for case in ["invalid", "unsupported"] {
        let (manager, mut rx) = client();
        let mut cli = mock();
        cli.env.insert("MOCK_CODEX_SIDE_PERMISSIONS".into(), case.into());
        let mut side = args();
        side.tab_id = "btw:main:side".into();
        side.resume_session_id = Some("saved".into());
        manager.start(side, &cli).await.unwrap();
        assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { .. }));
        assert!(manager.set_config("btw:main:side", "mode", "ask").await.is_err());
        assert!(tokio::time::timeout(Duration::from_millis(100), rx.recv()).await.is_err());
        manager.stop_all();
    }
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

struct CommitMockFixture {
    dir: PathBuf,
    script: PathBuf,
    log: PathBuf,
    pid_file: PathBuf,
    ready_file: PathBuf,
}

impl CommitMockFixture {
    fn new(name: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("helm-codex-commit-{name}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("mock-codex-commit.mjs");
        let log = dir.join("events.jsonl");
        let pid_file = dir.join("standalone.pid");
        let ready_file = dir.join("turn.ready");
        let source = r#"#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const logFile = process.env.MOCK_LOG_FILE;
const record = entry => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\n"); };
const mode = process.env.MOCK_COMMIT_MODE || "ok";
const writePid = process.env.MOCK_PID_FILE;
if (writePid) writeFileSync(writePid, String(process.pid));
const readyFile = process.env.MOCK_TURN_READY_FILE;

let mainThreadId = "main-thread";
let mainTurnId = null;
let commitCounter = 0;
const commitThreads = new Set();
const commitTurns = new Map();
let ready = false;
const notify = (method, params) => send({ method, params });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, result } = JSON.parse(line);
  const reply = res => send({ id, result: res });
  if (method) record({ method, threadId: p?.threadId ?? p?.thread?.id ?? null, model: p?.model ?? null });

  if (method === "initialize") {
    reply({});
  } else if (method === "initialized") {
    ready = true;
  } else if (method === "config/read") {
    assert(ready);
    record({ event: "config_read_cwd", cwd: p.cwd });
    reply({ config: { mcp_servers: { unrelated: { enabled: true } }, plugins: { extra: { enabled: true } } } });
  } else if (method === "model/list") {
    reply({ data: [
      { model: "demo", displayName: "Demo", isDefault: true, inputModalities: ["text"],
        defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
      { model: "alt", displayName: "Alt", isDefault: false, inputModalities: ["text"],
        defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
    ]});
  } else if (method === "skills/list") {
    send({ id, error: { code: -32601, message: "Method not found" } });
  } else if (method === "thread/start") {
    if (p.threadSource === "commit_message") {
      assert.equal(p.ephemeral, true);
      assert.equal(p.approvalPolicy, "never");
      assert.equal(p.sandbox, "workspace-write");
      assert.equal(p.permissions, undefined);
      assert.equal(p.environments, undefined);
      assert.equal(p.allowProviderModelFallback, false);
      assert.equal(p.config.web_search, "disabled");
      assert.equal(p.config.mcp_servers.unrelated.enabled, false);
      assert.equal(p.config.plugins.extra.enabled, false);
      assert.equal(p.config.features.shell_tool, true);
      assert.equal(p.config.features.apps, false);
      assert.equal(p.config.features.plugins, false);
      assert.equal(p.config.features.hooks, false);
      assert.equal(p.config.features.memories, false);
      assert.equal(p.config.features.multi_agent, false);
      assert.equal(p.config.features.browser_use, false);
      assert.equal(p.config.features.skip_host_skill_discovery, true);
      record({ event: "commit_thread_start", cwd: p.cwd, model: p.model });

      commitCounter += 1;
      let tid = mode === "same_as_parent" ? mainThreadId : `commit-thread-${commitCounter}`;
      commitThreads.add(tid);
      let resp = {
        thread: { id: tid, ephemeral: true },
        model: p.model ?? "demo",
        approvalPolicy: "never",
        sandbox: { type: "workspaceWrite", networkAccess: false },
      };
      if (mode === "insecure_ephemeral") resp.thread.ephemeral = false;
      if (mode === "insecure_approval") resp.approvalPolicy = "on-request";
      if (mode === "insecure_sandbox") resp.sandbox.type = "dangerFullAccess";
      if (mode === "insecure_network") resp.sandbox.networkAccess = true;
      reply(resp);
    } else {
      mainThreadId = "main-thread";
      reply({ thread: { id: mainThreadId, historyMode: "paginated", name: "Existing" }, model: "demo", reasoningEffort: "medium" });
    }
  } else if (method === "turn/start") {
    if (commitThreads.has(p.threadId)) {
      assert.equal(p.permissions, undefined);
      notify("item/completed", { threadId: p.threadId, item: { type: "commandExecution", command: "git log", aggregatedOutput: "tool output" } });
      record({ event: "commit_turn_start", threadId: p.threadId, model: p.model, effort: p.effort, text: p.input[0].text });
      const turnId = `commit-turn-${p.threadId}`;
      commitTurns.set(p.threadId, turnId);
      reply({ turn: { id: turnId } });

      if (mode === "hang") {
        if (readyFile) writeFileSync(readyFile, p.threadId);
        continue;
      }

      if (mode === "delta_only") {
        send({ method: "item/tool/call", id: 901, params: { threadId: p.threadId, turnId, tool: "shell", arguments: {} } });
        notify("item/agentMessage/delta", { threadId: p.threadId, turnId, itemId: "d1", delta: "fix(git): handle detached HEAD\n\n" });
        notify("item/agentMessage/delta", { threadId: p.threadId, turnId, itemId: "d1", delta: "Keep standalone commit generation isolated." });
        notify("turn/completed", { threadId: p.threadId, turnId, turn: { id: turnId, status: "completed" } });
        continue;
      }

      // Live reuse scenario: emit reasoning, forbidden server requests, subagent noise, then delta + completed.
      notify("thread/started", { thread: { id: "sub-noise", parentThreadId: p.threadId, status: { type: "active" } } });
      send({ method: "item/commandExecution/requestApproval", id: 801, params: { threadId: p.threadId, turnId, itemId: "c1", command: "id" } });
      send({ method: "item/tool/requestUserInput", id: 802, params: { threadId: p.threadId, turnId, itemId: "q1", questions: [{ id: "k", question: "q?" }] } });
      notify("item/completed", { threadId: p.threadId, turnId, item: { type: "reasoning", id: "r1", text: "secret thinking" } });
      notify("item/agentMessage/delta", { threadId: p.threadId, turnId, itemId: "m1", delta: "partial draft" });
      notify("item/completed", { threadId: p.threadId, turnId, item: { type: "agentMessage", id: "m1", text: "feat(codex): add commit message generation\n\nReuse live Codex sessions via ephemeral threads." } });
      notify("turn/completed", { threadId: p.threadId, turnId, turn: { id: turnId, status: "completed" } });
    } else {
      mainTurnId = p.input[0].text;
      reply({ turn: { id: mainTurnId } });
      notify("item/agentMessage/delta", { threadId: mainThreadId, turnId: mainTurnId, itemId: "main-msg", delta: "main-ok" });
      if (mainTurnId !== "hold-main") {
        notify("turn/completed", { threadId: mainThreadId, turnId: mainTurnId, turn: { id: mainTurnId, status: "completed" } });
      }
    }
  } else if (method === "turn/interrupt") {
    record({ event: "turn_interrupt", threadId: p.threadId, turnId: p.turnId });
    reply({});
    if (commitThreads.has(p.threadId)) {
      notify("turn/completed", { threadId: p.threadId, turnId: p.turnId, turn: { id: p.turnId, status: "interrupted" } });
    } else {
      notify("turn/completed", { threadId: p.threadId, turnId: p.turnId, turn: { id: p.turnId, status: "interrupted" } });
    }
  } else if (method === "thread/unsubscribe") {
    record({ event: "thread_unsubscribe", threadId: p.threadId });
    reply({});
  } else if (!method) {
    record({ event: "client_reply", id, result });
  } else {
    send({ id, error: { code: -32601, message: "Method not found: " + method } });
  }
}
"#;
        std::fs::write(&script, source).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Self { dir, script, log, pid_file, ready_file }
    }

    fn launch(&self, mode: &str, record_pid: bool) -> AcpLaunch {
        let mut cli = launch(self.script.clone());
        cli.env.insert("MOCK_COMMIT_MODE".into(), mode.into());
        cli.env.insert("MOCK_LOG_FILE".into(), self.log.to_string_lossy().into_owned());
        cli.env.insert("MOCK_TURN_READY_FILE".into(), self.ready_file.to_string_lossy().into_owned());
        if record_pid {
            cli.env.insert("MOCK_PID_FILE".into(), self.pid_file.to_string_lossy().into_owned());
        }
        cli
    }

    fn entries(&self) -> Vec<serde_json::Value> {
        let Ok(content) = std::fs::read_to_string(&self.log) else {
            return Vec::new();
        };
        content
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }
}

impl Drop for CommitMockFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn wait_for_file(path: &std::path::Path) -> String {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(content) = std::fs::read_to_string(path) {
            if !content.trim().is_empty() {
                return content;
            }
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for {}", path.display());
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn process_exists(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

async fn wait_for_pid_exit(pid: u32) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if !process_exists(pid) {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "standalone process {pid} did not exit");
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn commit_message_reuses_live_codex_without_polluting_main_chat() {
    let fixture = CommitMockFixture::new("live");
    let (manager, mut rx) = client();
    let cli = fixture.launch("ok", false);
    manager
        .start(AcpStartArgs { cwd: fixture.dir.clone(), ..args() }, &cli)
        .await
        .unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { .. }));

    // Start an active main turn so we verify commit generation runs concurrently without cross-talk.
    manager.prompt("main", "hold-main", &[]).await.unwrap();
    assert!(matches!(
        event(&mut rx).await,
        SessionEvent::AcpUpdate { update }
            if update["sessionUpdate"] == "agent_message_chunk" && update["content"]["text"] == "main-ok"
    ));

    let msg = manager
        .commit_job("req-live-1".into()).unwrap().generate_codex(
            Some("main".into()),
            fixture.dir.to_string_lossy().into_owned(),
            "Write a conventional commit message".into(),
            Some("demo".into()),
            Some("medium".into()),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        msg,
        "feat(codex): add commit message generation\n\nReuse live Codex sessions via ephemeral threads."
    );

    // Cancel the held main turn and confirm NO commit-thread events, permissions, questions, or subagents leaked.
    manager.cancel("main").await.unwrap();
    for e in through_turn_end(&mut rx).await {
        match e {
            SessionEvent::AcpUpdate { update } => {
                assert_eq!(update["sessionUpdate"], "codex_turn", "unexpected update: {update}");
                assert_eq!(update["turnId"], "hold-main");
            }
            SessionEvent::AcpTurnEnd { stop_reason, .. } => assert_eq!(stop_reason, "cancelled"),
            other => panic!("unexpected event leaked to main chat: {other:?}"),
        }
    }

    let entries = fixture.entries();
    assert!(entries.iter().any(|e| e["event"] == "commit_turn_start" && e["effort"] == "medium" && e["model"] == "demo"));
    assert!(entries.iter().any(|e| e["event"] == "thread_unsubscribe" && e["threadId"] == "commit-thread-1"));
    assert!(entries.iter().any(|e| e["event"] == "client_reply" && e["id"] == 801 && e["result"]["decision"] == "decline"));
    assert!(entries.iter().any(|e| e["event"] == "client_reply" && e["id"] == 802 && e["result"]["answers"] == serde_json::json!({})));
    manager.stop_all();
}

#[tokio::test]
async fn commit_message_spawns_and_cleans_up_standalone_process_with_model_fallback() {
    let fixture = CommitMockFixture::new("standalone");
    let (manager, _rx) = client();
    let cli = fixture.launch("delta_only", true);

    let msg = manager
        .commit_job("req-standalone-1".into()).unwrap().generate_codex(
            Some("no-live-tab".into()),
            fixture.dir.to_string_lossy().into_owned(),
            "Summarize diff".into(),
            Some("unavailable-model".into()),
            None,
            Some(&cli),
        )
        .await
        .unwrap();
    assert_eq!(
        msg,
        "fix(git): handle detached HEAD\n\nKeep standalone commit generation isolated."
    );

    let pid: u32 = wait_for_file(&fixture.pid_file).await.trim().parse().unwrap();
    wait_for_pid_exit(pid).await;

    let entries = fixture.entries();
    assert!(entries.iter().any(|e| e["event"] == "commit_thread_start" && e["model"] == "demo"));
    assert!(entries.iter().any(|e| e["event"] == "thread_unsubscribe" && e["threadId"] == "commit-thread-1"));
    assert!(entries.iter().any(|e| e["event"] == "client_reply" && e["id"] == 901 && e["result"]["success"] == false));
}

#[tokio::test]
async fn commit_message_cancel_cleans_up_live_and_standalone_jobs() {
    // 1. Live cancel
    let live_fixture = CommitMockFixture::new("cancel-live");
    let (manager, mut rx) = client();
    let live_cli = live_fixture.launch("hang", false);
    manager
        .start(AcpStartArgs { cwd: live_fixture.dir.clone(), ..args() }, &live_cli)
        .await
        .unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { .. }));

    let mgr_arc = Arc::new(manager);
    let task_mgr = mgr_arc.clone();
    let cwd = live_fixture.dir.to_string_lossy().into_owned();
    let live_task = tokio::spawn(async move {
        task_mgr
            .commit_job("req-cancel-live".into()).unwrap()
            .generate_codex(Some("main".into()), cwd, "Hang".into(), Some("alt".into()), None, None)
            .await
    });
    let thread_id = wait_for_file(&live_fixture.ready_file).await;
    mgr_arc.cancel_commit_message("req-cancel-live").await;
    let err = live_task.await.unwrap().unwrap_err();
    assert!(err.is_cancelled(), "expected cancelled error, got {err:?}");

    let live_entries = live_fixture.entries();
    assert!(live_entries.iter().any(|e| e["event"] == "turn_interrupt" && e["threadId"] == thread_id));
    assert!(live_entries.iter().any(|e| e["event"] == "thread_unsubscribe" && e["threadId"] == thread_id));
    // Main tab remains alive and usable.
    mgr_arc.prompt("main", "still-alive", &[]).await.unwrap();
    let events = through_turn_end(&mut rx).await;
    assert!(events.iter().any(|e| matches!(e, SessionEvent::AcpUpdate { update } if update["content"]["text"] == "main-ok")));
    mgr_arc.stop_all();

    // 2. Standalone cancel
    let solo_fixture = CommitMockFixture::new("cancel-standalone");
    let (solo_mgr, _rx) = client();
    let solo_mgr = Arc::new(solo_mgr);
    let solo_cli = solo_fixture.launch("hang", true);
    let solo_task_mgr = solo_mgr.clone();
    let solo_cwd = solo_fixture.dir.to_string_lossy().into_owned();
    let solo_task = tokio::spawn(async move {
        solo_task_mgr
            .commit_job("req-cancel-solo".into()).unwrap()
            .generate_codex(None, solo_cwd, "Hang".into(), None, None, Some(&solo_cli))
            .await
    });
    let solo_thread_id = wait_for_file(&solo_fixture.ready_file).await;
    let solo_pid: u32 = wait_for_file(&solo_fixture.pid_file).await.trim().parse().unwrap();
    solo_mgr.cancel_commit_message("req-cancel-solo").await;
    let solo_err = solo_task.await.unwrap().unwrap_err();
    assert!(solo_err.is_cancelled(), "expected cancelled error, got {solo_err:?}");
    wait_for_pid_exit(solo_pid).await;

    let solo_entries = solo_fixture.entries();
    assert!(solo_entries.iter().any(|e| e["event"] == "turn_interrupt" && e["threadId"] == solo_thread_id));
    assert!(solo_entries.iter().any(|e| e["event"] == "thread_unsubscribe" && e["threadId"] == solo_thread_id));
}

#[tokio::test]
async fn commit_message_rejects_insecure_thread_start_without_sending_prompt() {
    for mode in ["insecure_ephemeral", "insecure_approval", "insecure_sandbox", "insecure_network"] {
        let fixture = CommitMockFixture::new(mode);
        let (manager, _rx) = client();
        let cli = fixture.launch(mode, true);
        let err = manager
            .commit_job(format!("req-{mode}")).unwrap().generate_codex(
                None,
                fixture.dir.to_string_lossy().into_owned(),
                "Never send this prompt".into(),
                None,
                None,
                Some(&cli),
            )
            .await
            .unwrap_err();
        assert!(!err.is_cancelled(), "{mode} should fail with security error");

        let pid: u32 = wait_for_file(&fixture.pid_file).await.trim().parse().unwrap();
        wait_for_pid_exit(pid).await;

        let entries = fixture.entries();
        assert!(!entries.iter().any(|e| e["event"] == "commit_turn_start"), "{mode} must not send turn/start");
        assert!(entries.iter().any(|e| e["event"] == "thread_unsubscribe" && e["threadId"] == "commit-thread-1"), "{mode} must unsubscribe");
    }

    // Live case where server returns the main thread ID must reject without sending prompt or unsubscribing main.
    let fixture = CommitMockFixture::new("same-as-parent");
    let (manager, mut rx) = client();
    let cli = fixture.launch("same_as_parent", false);
    manager
        .start(AcpStartArgs { cwd: fixture.dir.clone(), ..args() }, &cli)
        .await
        .unwrap();
    assert!(matches!(event(&mut rx).await, SessionEvent::AcpReady { .. }));
    let err = manager
        .commit_job("req-same-parent".into()).unwrap().generate_codex(
            Some("main".into()),
            fixture.dir.to_string_lossy().into_owned(),
            "Never send".into(),
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
    assert!(!err.is_cancelled());
    let entries = fixture.entries();
    assert!(!entries.iter().any(|e| e["event"] == "commit_turn_start"));
    assert!(!entries.iter().any(|e| e["event"] == "thread_unsubscribe"));
    manager.stop_all();
}

#[tokio::test]
async fn delete_sessions_permanently_deletes_threads_and_handles_missing_and_attached_side_chats() {
    let cli = mock();
    assert_eq!(codex::delete_sessions(&cli, &[]).await.unwrap(), 0);
    assert!(codex::delete_sessions(&cli, &["../bad".into()]).await.is_err());

    let ids = vec![
        "019b7a2c-4f10-7b31-8000-000000000001".to_string(),
        "019b7a2c-4f10-7b31-8000-000000000002".to_string(),
        "019b7a2c-4f10-7b31-8000-000000000003".to_string(),
    ];
    assert_eq!(codex::delete_sessions(&cli, &ids).await.unwrap(), 3);

    let err = codex::delete_sessions(&cli, &["019b7a2c-4f10-7b31-8000-000000000009".into()])
        .await
        .unwrap_err();
    assert!(err.to_string().contains("database is locked"), "{err}");

    let mut unsupported = mock();
    unsupported.env.insert("MOCK_CODEX_DELETE".into(), "unsupported".into());
    let err = codex::delete_sessions(&unsupported, &["019b7a2c-4f10-7b31-8000-000000000001".into()])
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "当前 Codex CLI 版本不支持永久删除会话，请先更新 Codex CLI");
}

#[tokio::test]
async fn fast_mode_exposes_service_tier_only_for_supported_models_and_sends_it_per_turn() {
    let mut cli = mock();
    cli.env.insert("MOCK_CODEX_FAST".into(), "1".into());

    let listed = codex::models(&cli).await.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed[0].supports_fast);
    assert!(!listed[1].supports_fast);

    let (manager, mut rx) = client();
    let mut start = args();
    start.initial_config = vec![AcpConfigChoice {
        config_id: "service_tier".into(),
        value: "fast".into(),
    }];
    manager.start(start, &cli).await.unwrap();
    let SessionEvent::AcpReady { config_options, .. } = event(&mut rx).await else {
        panic!("expected AcpReady");
    };
    let tier = config_options
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "service_tier")
        .expect("service_tier option exposed for fast-capable model");
    assert_eq!(tier["currentValue"], "fast");

    async fn wait_turn_end(rx: &mut UnboundedReceiver<SessionEvent>) {
        loop {
            match event(rx).await {
                SessionEvent::AcpTurnEnd { .. } => return,
                SessionEvent::AcpError { message, .. } => panic!("unexpected AcpError: {message}"),
                _ => {}
            }
        }
    }

    manager.prompt("main", "check-tier-fast", &[]).await.unwrap();
    wait_turn_end(&mut rx).await;

    manager.set_config("main", "service_tier", "default").await.unwrap();
    let SessionEvent::AcpConfig { config_options } = event(&mut rx).await else {
        panic!("expected AcpConfig");
    };
    let tier = config_options.as_array().unwrap().iter().find(|o| o["id"] == "service_tier").unwrap();
    assert_eq!(tier["currentValue"], "default");

    manager.prompt("main", "check-tier-default", &[]).await.unwrap();
    wait_turn_end(&mut rx).await;

    // Switching to a model without fast support hides service_tier and omits serviceTier on turn/start.
    manager.set_config("main", "model", "plain").await.unwrap();
    let SessionEvent::AcpConfig { config_options } = event(&mut rx).await else {
        panic!("expected AcpConfig");
    };
    assert!(!config_options.as_array().unwrap().iter().any(|o| o["id"] == "service_tier"));

    manager.prompt("main", "check-tier-none", &[]).await.unwrap();
    wait_turn_end(&mut rx).await;
    manager.stop_all();
}
