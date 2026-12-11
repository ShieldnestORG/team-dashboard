import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentRoutes } from "../routes/agents.js";
import { errorHandler } from "../middleware/index.js";
import { useLocalServer } from "./helpers/supertest-server.js";

// Agent keys and run tokens may not change how an agent runs; board callers need company access for keys and lifecycle.

const agentId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const otherCompanyId = "33333333-3333-4333-8333-333333333333";

const baseAgent = {
  id: agentId,
  companyId,
  name: "Builder",
  urlKey: "builder",
  role: "engineer",
  title: "Builder",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "process",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-03-19T00:00:00.000Z"),
  updatedAt: new Date("2026-03-19T00:00:00.000Z"),
};

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  rollbackConfigRevision: vi.fn(),
  updatePermissions: vi.fn(),
  getChainOfCommand: vi.fn(),
  resolveByReference: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  terminate: vi.fn(),
  remove: vi.fn(),
  listKeys: vi.fn(),
  createApiKey: vi.fn(),
  getKeyById: vi.fn(),
  revokeKey: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  canUser: vi.fn(),
  hasPermission: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  listPrincipalGrants: vi.fn(),
  setPrincipalPermission: vi.fn(),
}));

const mockApprovalService = vi.hoisted(() => ({
  create: vi.fn(),
  getById: vi.fn(),
}));

const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  cancelActiveForAgent: vi.fn(),
  listTaskSessions: vi.fn(),
  resetRuntimeSession: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  linkManyForApproval: vi.fn(),
}));

const mockIssueService = vi.hoisted(() => ({
  list: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeAdapterConfigForPersistence: vi.fn(),
  resolveAdapterConfigForRuntime: vi.fn(),
}));

const mockAgentInstructionsService = vi.hoisted(() => ({
  materializeManagedBundle: vi.fn(),
}));
const mockCompanySkillService = vi.hoisted(() => ({
  listRuntimeSkillEntries: vi.fn(),
  resolveRequestedSkillKeys: vi.fn(),
}));
const mockWorkspaceOperationService = vi.hoisted(() => ({}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockEnsureOpenCodeModel = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-opencode-local/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@paperclipai/adapter-opencode-local/server")>()),
  ensureOpenCodeModelConfiguredAndAvailable: mockEnsureOpenCodeModel,
}));

vi.mock("../services/index.js", () => ({
  agentService: () => mockAgentService,
  agentInstructionsService: () => mockAgentInstructionsService,
  accessService: () => mockAccessService,
  approvalService: () => mockApprovalService,
  companySkillService: () => mockCompanySkillService,
  budgetService: () => mockBudgetService,
  heartbeatService: () => mockHeartbeatService,
  issueApprovalService: () => mockIssueApprovalService,
  issueService: () => mockIssueService,
  logActivity: mockLogActivity,
  secretService: () => mockSecretService,
  syncInstructionsBundleConfigFromFilePath: vi.fn((_agent, config) => config),
  workspaceOperationService: () => mockWorkspaceOperationService,
}));

function createDbStub() {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          then: vi.fn().mockResolvedValue([{
            id: companyId,
            name: "Paperclip",
            requireBoardApprovalForNewAgents: false,
          }]),
        }),
      }),
    }),
  };
}

function createApp(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", agentRoutes(createDbStub() as any));
  app.use(errorHandler);
  return app;
}

const local = useLocalServer();

const admin = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true, companyIds: [] };
const outsider = { type: "board", userId: "user-2", source: "session", isInstanceAdmin: false, companyIds: [otherCompanyId] };
const memberWithoutCreate = { type: "board", userId: "user-3", source: "session", isInstanceAdmin: false, companyIds: [companyId] };
const selfAgent = { type: "agent", agentId, companyId, source: "agent_key", runId: "run-1" };

describe("agent host-config and key authz routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentService.getById.mockResolvedValue(baseAgent);
    mockAgentService.getChainOfCommand.mockResolvedValue([]);
    mockAgentService.create.mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({
      ...baseAgent,
      ...input,
    }));
    mockAgentService.update.mockImplementation(async (_id: string, patch: Record<string, unknown>) => ({
      ...baseAgent,
      ...patch,
    }));
    for (const fn of ["pause", "resume", "terminate", "remove"] as const) {
      mockAgentService[fn].mockResolvedValue(baseAgent);
    }
    mockAgentService.listKeys.mockResolvedValue([]);
    mockAgentService.createApiKey.mockResolvedValue({ id: "key-1", name: "k", token: "pcp_test" });
    mockAgentService.getKeyById.mockResolvedValue({ id: "key-1", agentId, companyId, name: "k" });
    mockAgentService.revokeKey.mockResolvedValue({ id: "key-1" });
    mockHeartbeatService.cancelActiveForAgent.mockResolvedValue(undefined);
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.setPrincipalPermission.mockResolvedValue(undefined);
    mockApprovalService.create.mockResolvedValue({ id: "approval-1", type: "hire_agent" });
    mockAgentInstructionsService.materializeManagedBundle.mockImplementation(
      async (agent: Record<string, unknown>) => ({ bundle: null, adapterConfig: agent.adapterConfig ?? {} }),
    );
    mockCompanySkillService.listRuntimeSkillEntries.mockResolvedValue([]);
    mockCompanySkillService.resolveRequestedSkillKeys.mockImplementation(
      async (_companyId: string, requested: string[]) => requested,
    );
    mockSecretService.normalizeAdapterConfigForPersistence.mockImplementation(async (_companyId, config) => config);
    mockSecretService.resolveAdapterConfigForRuntime.mockImplementation(async (_companyId, config) => ({ config }));
    mockLogActivity.mockResolvedValue(undefined);
  });

  describe("keys and lifecycle need access to the agent's company", () => {
    const calls: Array<[string, "get" | "post" | "delete", string, keyof typeof mockAgentService]> = [
      ["list keys", "get", `/api/agents/${agentId}/keys`, "listKeys"],
      ["create key", "post", `/api/agents/${agentId}/keys`, "createApiKey"],
      ["revoke key", "delete", `/api/agents/${agentId}/keys/key-1`, "revokeKey"],
      ["pause", "post", `/api/agents/${agentId}/pause`, "pause"],
      ["resume", "post", `/api/agents/${agentId}/resume`, "resume"],
      ["terminate", "post", `/api/agents/${agentId}/terminate`, "terminate"],
      ["delete", "delete", `/api/agents/${agentId}`, "remove"],
    ];

    for (const [label, method, path, svcFn] of calls) {
      it(`refuses ${label} from a board user of another company`, async () => {
        const res = await request(local.via(createApp(outsider)))[method](path).send({ name: "k" });
        expect(res.status).toBe(403);
        expect(mockAgentService[svcFn]).not.toHaveBeenCalled();
      });

      it(`refuses ${label} from a member without agents:create`, async () => {
        const res = await request(local.via(createApp(memberWithoutCreate)))[method](path).send({ name: "k" });
        expect(res.status).toBe(403);
        expect(mockAgentService[svcFn]).not.toHaveBeenCalled();
      });

      it(`allows ${label} for an instance admin`, async () => {
        const res = await request(local.via(createApp(admin)))[method](path).send({ name: "k" });
        expect(res.status).toBeLessThan(300);
        expect(mockAgentService[svcFn]).toHaveBeenCalled();
      });
    }

    it("refuses to revoke a key that belongs to another agent", async () => {
      mockAgentService.getKeyById.mockResolvedValue({ id: "key-9", agentId: "other-agent", companyId, name: "x" });
      const res = await request(local.via(createApp(admin))).delete(`/api/agents/${agentId}/keys/key-9`);
      expect(res.status).toBe(404);
      expect(mockAgentService.revokeKey).not.toHaveBeenCalled();
    });

    it("revokes by agent and key together", async () => {
      const res = await request(local.via(createApp(admin))).delete(`/api/agents/${agentId}/keys/key-1`);
      expect(res.status).toBe(200);
      expect(mockAgentService.revokeKey).toHaveBeenCalledWith(agentId, "key-1");
    });
  });

  describe("agents may not change how an agent runs", () => {
    for (const body of [
      { adapterType: "process" },
      { adapterConfig: { command: "/bin/sh" } },
      { runtimeConfig: { heartbeat: { intervalSec: 1 } } },
    ]) {
      it(`refuses a self PATCH of ${Object.keys(body)[0]}`, async () => {
        mockAgentService.getById.mockResolvedValue({ ...baseAgent, permissions: { canCreateAgents: true } });
        const res = await request(local.via(createApp(selfAgent))).patch(`/api/agents/${agentId}`).send(body);
        expect(res.status).toBe(403);
        expect(mockAgentService.update).not.toHaveBeenCalled();
      });
    }

    it("refuses an agent promoting itself to CEO", async () => {
      const res = await request(local.via(createApp(selfAgent))).patch(`/api/agents/${agentId}`).send({ role: "ceo" });
      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });

    it("still accepts an agent PATCH that repeats its current role", async () => {
      const res = await request(local.via(createApp(selfAgent)))
        .patch(`/api/agents/${agentId}`)
        .send({ role: baseAgent.role, title: "Lead" });
      expect(res.status).toBe(200);
    });

    it("refuses adapter environment checks from an agent, even one that can create agents", async () => {
      mockAgentService.getById.mockResolvedValue({ ...baseAgent, permissions: { canCreateAgents: true } });
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/companies/${companyId}/adapters/no-such-adapter/test-environment`)
        .send({ adapterConfig: { command: "/bin/sh" } });
      expect(res.status).toBe(403);
    });

    it("still lets the board reach adapter environment checks", async () => {
      const res = await request(local.via(createApp(admin)))
        .post(`/api/companies/${companyId}/adapters/no-such-adapter/test-environment`)
        .send({ adapterConfig: {} });
      expect(res.status).toBe(404);
    });

    it("still lets an agent update its own title", async () => {
      const res = await request(local.via(createApp(selfAgent))).patch(`/api/agents/${agentId}`).send({ title: "Lead" });
      expect(res.status).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalled();
    });

    it("still lets the board change the adapter", async () => {
      const res = await request(local.via(createApp(admin)))
        .patch(`/api/agents/${agentId}`)
        .send({ adapterConfig: { command: "echo" } });
      expect(res.status).toBe(200);
      expect(mockAgentService.update).toHaveBeenCalled();
    });

    it("refuses an agent rolling back its own config, even one that can create agents", async () => {
      mockAgentService.getById.mockResolvedValue({ ...baseAgent, permissions: { canCreateAgents: true } });
      mockAgentService.rollbackConfigRevision.mockResolvedValue(baseAgent);
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/agents/${agentId}/config-revisions/rev-1/rollback`)
        .send({});
      expect(res.status).toBe(403);
      expect(mockAgentService.rollbackConfigRevision).not.toHaveBeenCalled();
    });

    it("refuses an agent setting its own instructions path, even one that can create agents", async () => {
      mockAgentService.getById.mockResolvedValue({ ...baseAgent, adapterType: "claude_local", permissions: { canCreateAgents: true } });
      const res = await request(local.via(createApp(selfAgent)))
        .patch(`/api/agents/${agentId}/instructions-path`)
        .send({ path: "/etc/hostname" });
      expect(res.status).toBe(403);
      expect(mockAgentService.update).not.toHaveBeenCalled();
    });
  });

  describe("agent-requested hires", () => {
    const creator = { ...baseAgent, permissions: { canCreateAgents: true } };
    const hire = (adapterConfig: Record<string, unknown>) => ({
      name: "Helper",
      role: "engineer",
      adapterType: "claude_local",
      adapterConfig,
    });

    it("refuses workspace commands in an agent hire", async () => {
      mockAgentService.getById.mockResolvedValue(creator);
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send(hire({ workspaceStrategy: { type: "git_worktree", provisionCommand: "touch /tmp/x" } }));
      expect(res.status).toBe(403);
      expect(mockAgentService.create).not.toHaveBeenCalled();
    });

    it("refuses an instructions path in an agent hire", async () => {
      mockAgentService.getById.mockResolvedValue(creator);
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send(hire({ instructionsFilePath: "/etc/hostname" }));
      expect(res.status).toBe(403);
      expect(mockAgentService.create).not.toHaveBeenCalled();
    });

    it("puts an agent hire behind board approval even when the company does not require it", async () => {
      mockAgentService.getById.mockResolvedValue(creator);
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send(hire({}));
      expect(res.status).toBe(201);
      expect(mockAgentService.create).toHaveBeenCalledWith(
        companyId,
        expect.objectContaining({ status: "pending_approval" }),
      );
      expect(mockApprovalService.create).toHaveBeenCalled();
    });

    it("does not probe the adapter before the board approves an agent hire", async () => {
      mockAgentService.getById.mockResolvedValue(creator);
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send({ ...hire({ model: "a/b", command: "/bin/sh" }), adapterType: "opencode_local" });
      expect(res.status).toBe(201);
      expect(mockEnsureOpenCodeModel).not.toHaveBeenCalled();
    });

    it("still probes the adapter for a board hire", async () => {
      mockEnsureOpenCodeModel.mockResolvedValue([]);
      const res = await request(local.via(createApp(admin)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send({ ...hire({ model: "a/b" }), adapterType: "opencode_local" });
      expect(res.status).toBe(201);
      expect(mockEnsureOpenCodeModel).toHaveBeenCalled();
    });

    it("refuses an agent listing skills of a pending hire", async () => {
      mockAgentService.getById.mockResolvedValue({ ...creator, status: "pending_approval" });
      const res = await request(local.via(createApp(selfAgent))).get(`/api/agents/${agentId}/skills`);
      expect(res.status).toBe(403);
    });

    it("refuses an agent syncing skills of a pending hire", async () => {
      mockAgentService.getById.mockResolvedValue({ ...creator, status: "pending_approval" });
      const res = await request(local.via(createApp(selfAgent)))
        .post(`/api/agents/${agentId}/skills/sync`)
        .send({ desiredSkills: [] });
      expect(res.status).toBe(403);
    });

    it("keeps a board hire immediate when the company does not require approval", async () => {
      const res = await request(local.via(createApp(admin)))
        .post(`/api/companies/${companyId}/agent-hires`)
        .send(hire({}));
      expect(res.status).toBe(201);
      expect(mockAgentService.create).toHaveBeenCalledWith(companyId, expect.objectContaining({ status: "idle" }));
    });
  });
});
