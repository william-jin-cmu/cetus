//! OpenCode forwards ACP approvals for the registered session only. Its local
//! server also exposes pending requests from task-tool children.
use super::AcpPermissionAnswer;
use anyhow::Result;
use futures_util::stream::{self, BoxStream, StreamExt};
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;

#[derive(Clone)]
pub(super) struct OpenCodePermissions {
    client: Client,
    origin: String,
    password: String,
    directory: String,
}

impl OpenCodePermissions {
    pub fn configure(command: &mut Command, cwd: &Path) -> Result<Self> {
        let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let password = uuid::Uuid::new_v4().to_string();
        command
            .args(["--hostname", "127.0.0.1", "--port", &port.to_string()])
            .env("OPENCODE_SERVER_USERNAME", "opencode")
            .env("OPENCODE_SERVER_PASSWORD", &password);
        Ok(Self {
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(3))
                .build()?,
            origin: format!("http://127.0.0.1:{port}"),
            password,
            directory: cwd.to_string_lossy().into_owned(),
        })
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.origin))
            .basic_auth("opencode", Some(&self.password))
            .query(&[("directory", &self.directory)])
    }

    // This stream is polled alongside ACP stdout so a slow HTTP request
    // cannot stall streaming or cancellation. Dropping the turn cancels it.
    pub fn watch(&self, root: String, bypass: bool) -> BoxStream<'static, Result<Vec<Value>>> {
        let server = self.clone();
        stream::unfold(
            (server, root, HashMap::new()),
            move |(server, root, mut parents)| async move {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let result = server.pending(&root, &mut parents, bypass).await;
                Some((result, (server, root, parents)))
            },
        )
        .boxed()
    }

    async fn pending(
        &self,
        root: &str,
        parents: &mut HashMap<String, Option<String>>,
        bypass: bool,
    ) -> Result<Vec<Value>> {
        let requests: Vec<Value> = self
            .request(Method::GET, "/permission")
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let mut children = Vec::new();
        for request in requests {
            let Some(owner) = request["sessionID"].as_str() else {
                continue;
            };
            // The root already uses ACP.
            if owner == root {
                continue;
            }
            match self.belongs_to(owner, root, parents).await {
                Ok(true) if !bypass => children.push(request),
                Ok(true) => {
                    if let Some(id) = request["id"].as_str() {
                        if let Err(error) = self.reply(id, AcpPermissionAnswer::AllowOnce).await {
                            tracing::warn!("OpenCode child permission reply failed: {error}");
                        }
                    }
                }
                Ok(false) => {}
                Err(error) => tracing::debug!("OpenCode session lookup failed: {error}"),
            }
        }
        Ok(children)
    }

    async fn belongs_to(
        &self,
        owner: &str,
        root: &str,
        parents: &mut HashMap<String, Option<String>>,
    ) -> Result<bool> {
        let mut session = owner.to_owned();
        let mut seen = HashSet::new();
        while seen.insert(session.clone()) {
            if !parents.contains_key(&session) {
                let info: Value = self
                    .request(Method::GET, &format!("/session/{session}"))
                    .send()
                    .await?
                    .error_for_status()?
                    .json()
                    .await?;
                parents.insert(
                    session.clone(),
                    info["parentID"].as_str().map(str::to_owned),
                );
            }
            let Some(parent) = &parents[&session] else {
                return Ok(false);
            };
            if parent == root {
                return Ok(true);
            }
            session = parent.clone();
        }
        Ok(false)
    }

    pub async fn reply(&self, id: &str, answer: AcpPermissionAnswer) -> Result<()> {
        let reply = match answer {
            AcpPermissionAnswer::AllowOnce => "once",
            AcpPermissionAnswer::AllowAlways => "always",
            AcpPermissionAnswer::Reject => "reject",
        };
        self.request(Method::POST, &format!("/permission/{id}/reply"))
            .json(&json!({ "reply": reply }))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
}

pub(super) fn approval_card(id: &str, request: &Value) -> Value {
    json!({
        "type": "cli_control_request", "source": "acp",
        "requestId": format!("opencode-child:{id}"),
        "toolName": request["permission"], "toolUseId": request.pointer("/tool/callID"),
        "input": {"rawInput": {"patterns": request["patterns"], "metadata": request["metadata"]}},
        "suggestions": [{"kind": "allow_always"}]
    })
}
