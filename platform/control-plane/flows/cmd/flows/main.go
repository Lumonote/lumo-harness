// Command flows 是第五类制品（用户自定义流程）服务（§11 后半：制品层——生命周期/
// FlowReview/定向分发/版本回滚；执行由 FlowEngine 提供最小 DAG 运行面。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/lumo-harness/platform/flows/internal/bot"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/lineage"
	"github.com/lumo-harness/platform/flows/internal/schedule"
	"github.com/lumo-harness/platform/flows/internal/server"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/flows/internal/trigger"
	"github.com/lumo-harness/platform/heartbeat"
	"github.com/lumo-harness/platform/observability"
)

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func main() {
	var (
		pgDSN  = flag.String("pg", envOr("LUMO_PG_DSN", "postgres://lumo:lumo@localhost:55432/lumo"), "PostgreSQL DSN")
		listen = flag.String("listen", envOr("LUMO_LISTEN", ":8087"), "HTTP 监听地址")
	)
	flag.Parse()

	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if _, err := observability.ConfigureOTelFromEnv(ctx, "lumo-flows"); err != nil {
		log.Error("invalid OpenTelemetry configuration", "err", err)
		os.Exit(2)
	}

	var botChannels []bot.Channel
	if path := os.Getenv("LUMO_BOT_CHANNELS_FILE"); path != "" {
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			log.Error("cannot read bot channel configuration")
			os.Exit(2)
		}
		var configErr error
		botChannels, configErr = bot.ParseConfig(data, os.Getenv)
		if configErr != nil {
			log.Error("invalid bot configuration", "err", configErr)
			os.Exit(2)
		}
	}

	pool, err := pgxpool.New(ctx, *pgDSN)
	if err != nil {
		log.Error("PG 连接失败", "err", err)
		os.Exit(1)
	}
	defer pool.Close()

	st := store.New(pool)
	if err := st.Init(ctx); err != nil {
		log.Error("初始化失败", "err", err)
		os.Exit(1)
	}

	agentTriggerTimeout, err := time.ParseDuration(envOr("LUMO_AGENT_TRIGGER_TIMEOUT", "10m"))
	if err != nil || agentTriggerTimeout <= 0 || agentTriggerTimeout > 30*time.Minute {
		log.Error("LUMO_AGENT_TRIGGER_TIMEOUT must be positive and at most 30m")
		os.Exit(2)
	}
	bus := trigger.New()
	capacity, err := observability.NewCapacityPolicy(os.Getenv("LUMO_LLM_CAPACITY_MODE"), os.Getenv("LUMO_LLM_CAPACITY_SECRET"), os.Getenv("LUMO_CONTROL_PLANE_TOKEN"))
	if err != nil {
		log.Error("invalid scheduled answer policy", "err", err)
		os.Exit(2)
	}
	flowEngine := engine.New(engine.RuntimeConfig{
		Capacity:            capacity,
		AgentTeamsURL:       os.Getenv("LUMO_AGENT_TEAMS_URL"),
		AgentTriggerTimeout: agentTriggerTimeout,
		RemoteComputerUse:   os.Getenv("LUMO_REMOTE_COMPUTER_USE") == "true",
		LLMURL:              os.Getenv("LUMO_LLM_GATEWAY_URL"), ConnectorURL: os.Getenv("LUMO_CONNECTOR_GATEWAY_URL"),
		KnowledgeURL: os.Getenv("LUMO_KNOWLEDGE_SEAM_URL"),
		// 决策固化算子（§24.4 第 5 条）的上游。未配置即该算子 unavailable，用它的流程
		// 连发布都过不去（ValidateDefinition 拒绝）——默认关闭落在配置上，不落在默认频率上。
		ProjectsURL:    os.Getenv("LUMO_PROJECTS_URL"),
		GovernanceURL:  os.Getenv("LUMO_GOVERNANCE_URL"),
		ControlToken:   os.Getenv("LUMO_CONTROL_PLANE_TOKEN"),
		IdentitySecret: envOr("LUMO_IDENTITY_ASSERTION_SECRET", os.Getenv("LUMO_CONTROL_PLANE_TOKEN")),
	})
	bus.Subscribe("*", func(runCtx context.Context, event trigger.Event) error {
		bindings, err := st.PrepareTriggerBindings(runCtx, event.ID, event.Realm)
		if err != nil {
			return err
		}
		for _, binding := range bindings {
			// Run the binding snapshot selected at delivery time. In particular, a
			// replay must never drift to a current rollback target or automation edit.
			definition, _, err := st.GetVersion(runCtx, binding.FlowID, binding.FlowVersion)
			if err != nil {
				return err
			}
			var def domain.Definition
			if err := json.Unmarshal(definition, &def); err != nil {
				return err
			}
			shouldRun, err := st.StartTriggerRun(runCtx, event.ID, binding.AutomationID, binding.FlowID, binding.FlowVersion)
			if err != nil {
				return err
			}
			if !shouldRun {
				continue
			}
			run, err := st.TriggerRun(runCtx, event.ID, binding.AutomationID)
			if err != nil {
				return err
			}
			identity, identityErr := st.AutomationIdentity(runCtx, event.Realm, binding.FlowID)
			executionCtx, cancel := context.WithTimeout(runCtx, store.RunTimeout)
			executionCtx, scopeErr := engine.WithBotScope(executionCtx, event.BotScope, binding.FlowID, binding.FlowVersion)
			if identityErr != nil {
				err = identityErr
			} else {
				err = scopeErr
			}
			var finished store.ManualRun
			if err == nil {
				finished, err = flowEngine.RunDurable(engine.WithWakeTrace(engine.WithIdentity(executionCtx, identity), domain.WakeTrace(event.ID)), st, run, &def, event.Payload)
			} else {
				finalCtx, finalCancel := context.WithTimeout(context.WithoutCancel(runCtx), 10*time.Second)
				finished, err = st.FinishRun(finalCtx, run.ID, run.Generation, "failed", err)
				finalCancel()
			}
			cancel()
			if err != nil {
				return err
			}
			// Waiting is durable. Acknowledge the trigger and release the worker;
			// explicit resume uses the same frozen version and node ledger.
			log.Info("flow trigger recorded", "trigger_id", event.ID, "run_id", run.ID, "flow_id", binding.FlowID, "status", finished.Status)

		}
		return nil
	})
	worker := trigger.NewWorker(st, bus, envOr("LUMO_FLOW_WORKER_ID", "flows-worker"))
	worker.SetErrorHandler(func(err error) { log.Error("flow trigger worker error", "err", err) })
	go worker.Run(ctx)
	if capacity.Mode == "auto" {
		go flowEngine.RecoverAnswerWaits(ctx, st, log)
	}

	// cron 调度生产者：把 project_automations 里到期的 cron 自动化变成持久触发。
	// 多个副本同时跑是安全的——推进游标用的是 CAS，抢先的赢、后到的什么都不做，
	// 所以不需要选主，也不需要额外的 claim 列。
	cronLocation, cronErr := time.LoadLocation(envOr("LUMO_FLOW_CRON_TZ", "UTC"))
	if cronErr != nil {
		log.Error("LUMO_FLOW_CRON_TZ 不是合法时区", "err", cronErr)
		os.Exit(2)
	}
	producer := schedule.NewProducer(st, cronLocation)
	producer.SetErrorHandler(func(err error) { log.Error("flow cron producer error", "err", err) })
	log.Info("flows cron 调度启动", "default_tz", cronLocation.String())
	go producer.Run(ctx)

	// 血缘投影（缺口 C7）：Nebula 仅作呈现层，未配置时整体关闭——不写 outbox、不起投影器、
	// 启动日志与 /metrics 都说清楚，绝不伪造成功。
	nebulaURL := os.Getenv("LUMO_FLOW_NEBULA_URL")
	if nebulaURL == "" {
		st.SetLineageEnabled(false)
		observability.SetGaugeWithLabels("lumo_flow_lineage_projector_enabled", 0,
			map[string]string{"reason": "nebula_not_configured"})
		log.Warn("flow lineage projector disabled: LUMO_FLOW_NEBULA_URL 未配置；血缘捕获与图投影均未启用",
			"note", "血缘只读查询面将返回明确的「不可用」原因，不会以空列表冒充无血缘")
	} else {
		st.SetLineageEnabled(true)
		observability.SetGaugeWithLabels("lumo_flow_lineage_projector_enabled", 1, nil)
		adapter := lineage.NewHTTPAdapter(nebulaURL, os.Getenv("LUMO_FLOW_NEBULA_API_KEY"))
		projector := lineage.NewProjector(st, adapter, log)
		projector.SetErrorHandler(func(err error) { log.Error("flow lineage projector error", "err", err) })
		go projector.Run(ctx)
		log.Info("flow lineage projector 启动", "nebula", nebulaURL)
	}

	mux := http.NewServeMux()
	server.New(st, log, flowEngine).Register(mux)

	// 心跳上报：集群就绪态由心跳新鲜度与自报依赖派生（E4/D6），不再只看
	// LUMO_CLUSTER_STATUS 这个静态声明。放在初始化之后，避免服务尚不可用就报 ready。
	heartbeat.StartPg(ctx, pool, heartbeat.Options{Service: "flows", Logger: log, Depends: heartbeat.PgDependency(pool)})

	log.Info("flows 启动", "addr", *listen)
	httpSrv := &http.Server{Addr: *listen, Handler: observability.Middleware(bot.WithIngress(observability.RequireControlPlaneToken(os.Getenv("LUMO_CONTROL_PLANE_TOKEN"))(mux), st, botChannels, log)), ReadHeaderTimeout: 10 * time.Second}
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := httpSrv.Shutdown(shutdownCtx); err != nil {
			log.Warn("flows HTTP shutdown timed out", "err", err)
			_ = httpSrv.Close()
		}
	}()
	if err := observability.Serve(httpSrv); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("退出", "err", err)
		os.Exit(1)
	}
	<-shutdownDone
}
